// Drop-in room voice discovery and mesh signaling over Solid. Only an explicit
// join publishes presence; reloading never captures media or silently rejoins.
import { ROOM_VOICE_LIMIT, ROOM_VOICE_TTL } from './room-voice-io.js';
import { sha256Hex } from './podio.js';
import { peerPodRootFromWebId } from './webdm.js';

const OPS = new Set(['voice_invite', 'voice_answer', 'ice_candidate', 'voice_hangup']);
export function createRoomVoice({ io, getRoom, getSelfWebId, getSessionId, sendDrop,
    onState = () => {}, onPeerPresent = () => {}, onPeerLeft = () => {}, connectPeer,
    answerPeer, icePeer, onEnded = () => {}, isBlocked = () => false,
    now = Date.now, interval = 5000 }) {
    let active = null, observed = null, epoch = 0, joining = false, joinDeadline = null, polling = null, stopped = false;
    const seen = new Map(), waiting = new Map();
    const scope = () => JSON.stringify([getSelfWebId(), getSessionId()]);
    const current = a => !stopped && active === a && a.scope === scope();
    const rank = peers => peers.sort((a, b) => a.started - b.started || (a.webid < b.webid ? -1 : a.webid > b.webid ? 1 : 0));
    function announce(room, peers) { onState(room.roomId, peers.map(p => ({ webid: p.webid }))); }
    const presence = (a, online = true) => ({ v: 1, kind: 'presence', roomId: a.room.roomId,
        owner: a.room.owner, webid: a.self, session: a.session, started: a.started, updated: now(), active: online });
    async function snapshot(room) {
        const captured = scope(), roster = await io.readRoster(room);
        if (captured !== scope()) return { ok: false, reason: 'account_changed' };
        if (!roster.ok) return { ...roster, reason: roster.status === 404 ? 'owner_setup' : 'unavailable' };
        if (roster.roster.closed || !roster.roster.members.includes(getSelfWebId())) return { ok: false, reason: 'removed', status: 403 };
        const result = await io.readPeers(room, roster.roster);
        if (captured !== scope()) return { ok: false, reason: 'account_changed' };
        return result.ok ? { ...result, roster: roster.roster, peers: rank(result.peers.filter(p => !isBlocked(p.webid))) } : { ...result, reason: 'unavailable' };
    }
    async function join(roomId) {
        if (stopped || active || joining) return { ok: false, reason: 'busy' };
        const room = getRoom(roomId), captured = scope(), stamp = ++epoch;
        if (!room) return { ok: false, reason: 'unavailable' };
        joining = stamp;
        const deadline = setTimeout(() => {
            if (joining !== stamp) return;
            const hadActive = !!active;
            end('unavailable').catch(() => {});
            if (!hadActive) onEnded('unavailable');
        }, ROOM_VOICE_TTL);
        joinDeadline = deadline;
        try {
            const found = await snapshot(room);
            if (stamp !== epoch || captured !== scope() || stopped) return { ok: false, reason: 'account_changed' };
            if (!found.ok) return found;
            if (found.peers.filter(p => p.webid !== getSelfWebId()).length >= ROOM_VOICE_LIMIT) return { ok: false, reason: 'full' };
            const a = { room, scope: captured, self: getSelfWebId(), session: crypto.randomUUID(), started: now(),
                peers: new Map(), roster: found.roster, confirmed: now(), ready: false };
            active = a;
            if (!await io.writePresence(room, presence(a))) { if (current(a)) active = null; return { ok: false, reason: 'unavailable' }; }
            if (!current(a) || stamp !== epoch) return { ok: false, reason: 'account_changed' };
            return { ok: true };
        } catch { if (stamp === epoch) active = null; return { ok: false, reason: 'unavailable' }; }
        finally {
            clearTimeout(deadline);
            if (joinDeadline === deadline) joinDeadline = null;
            if (joining === stamp) joining = false;
        }
    }
    function ready() {
        if (active) { active.ready = true; poll().catch(() => {}); }
    }
    async function end(reason = null) {
        ++epoch;
        joining = false;
        clearTimeout(joinDeadline); joinDeadline = null;
        const a = active; active = null;
        waiting.clear(); seen.clear();
        if (!a) return;
        // Invalidate callbacks before network cleanup. The media owner releases
        // capture synchronously; an unavailable pod must never delay leaving.
        for (const webid of a.peers.keys()) onPeerLeft(webid);
        onState(a.room.roomId, []);
        if (reason) onEnded(reason);
        if (a.scope === scope() && !stopped && reason !== 'replaced') await io.writePresence(a.room, presence(a, false)).catch(() => false);
    }
    async function pairId(a, peer) {
        const sessions = [[a.self, a.session], [peer.webid, peer.session]].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
        return sha256Hex(JSON.stringify([a.room.owner, a.room.roomId, sessions]));
    }
    async function reconcile(a, found) {
        const admitted = rank(found.peers).slice(0, ROOM_VOICE_LIMIT);
        const own = admitted.find(p => p.webid === a.self);
        if (!own || own.session !== a.session) { await end(own ? 'replaced' : 'full'); return; }
        a.roster = found.roster; a.confirmed = now();
        announce(a.room, admitted);
        const live = new Map(admitted.filter(p => p.webid !== a.self).map(p => [p.webid, p]));
        for (const [webid, old] of a.peers) {
            if (live.get(webid)?.session === old.session) continue;
            a.peers.delete(webid); onPeerLeft(webid);
        }
        for (const [webid, doc] of live) {
            if (a.peers.has(webid)) continue;
            const pair = await pairId(a, doc); if (!current(a)) return;
            const peer = { ...doc, pair, pendingIce: [], remoteReady: false, round: 0, handledOffer: false };
            a.peers.set(webid, peer); onPeerPresent(webid);
            // A stable order makes exactly one offerer per pair, including
            // simultaneous joins and recovery. Fresh beacons create fresh pairs.
            if (a.self < webid) {
                Promise.resolve(connectPeer(webid, pair, true)).catch(() => {});
            }
        }
    }
    async function poll() {
        if (polling?.epoch === epoch || stopped || joining) return;
        // A previous session may still have an awaited request. Serialize only
        // within this lifecycle; its finally must not unlock a newer poll.
        const ticket = { epoch };
        polling = ticket;
        const a = active;
        try {
            if (a) {
                if (!current(a)) { await end('account_changed'); return; }
                if (!a.ready) return;
                const found = await snapshot(a.room);
                if (!current(a)) return;
                if (!found.ok) {
                    if ([401, 403].includes(found.status) || now() - a.confirmed >= ROOM_VOICE_TTL) await end(found.reason || 'unavailable');
                    return;
                }
                const prior = found.peers.find(p => p.webid === a.self);
                if (prior && prior.session !== a.session && prior.started >= a.started) { await end('replaced'); return; }
                if (!await io.writePresence(a.room, presence(a))) {
                    if (current(a) && now() - a.confirmed >= ROOM_VOICE_TTL) await end('unavailable');
                    return;
                }
                if (!current(a)) return;
                // Include our confirmed fresh write, even if the read raced a
                // previous heartbeat or the previous device's final beacon.
                found.peers = found.peers.filter(p => p.webid !== a.self).concat(presence(a));
                await reconcile(a, found);
                for (const [id, doc] of waiting) {
                    if (!current(a)) break;
                    if (doc.created < now() - ROOM_VOICE_TTL || a.peers.get(doc.from_webid)?.session === doc.from_session) {
                        waiting.delete(id);
                        if (doc.created >= now() - ROOM_VOICE_TTL) await receive(doc);
                    }
                }
            } else if (observed) {
                const room = getRoom(observed), stamp = epoch, captured = scope();
                if (!room) return;
                const result = await snapshot(room);
                if (!active && stamp === epoch && captured === scope() && observed === room.roomId) announce(room, result.ok ? result.peers.slice(0, ROOM_VOICE_LIMIT) : []);
            }
        } catch {
            if (a && current(a) && now() - a.confirmed >= ROOM_VOICE_TTL) await end('unavailable');
        } finally { if (polling === ticket) polling = null; }
    }
    async function sendSignal(cmd) {
        const a = active, peer = a?.peers.get(cmd?.target_webid);
        if (!a || !current(a) || !peer || !OPS.has(cmd.cmd)
            || cmd.channel_id && cmd.channel_id !== a.room.roomId
            || cmd.session_id && cmd.session_id !== peer.pair) return false;
        const payload = {};
        for (const key of ['sdp_offer', 'sdp_answer', 'candidate', 'sdp_mid', 'sdp_mline_index', 'fp_sig', 'fp_signer', 'fp_cert']) {
            if (cmd[key] !== undefined) payload[key] = cmd[key];
        }
        payload.room_round = Number.isSafeInteger(cmd.room_round) && cmd.room_round > 0 ? cmd.room_round : 1;
        if (cmd.cmd === 'voice_invite') { peer.round = payload.room_round; peer.remoteReady = false; }
        const doc = await io.signSignal({ v: 1, type: 'room_voice', kind: 'signal', roomId: a.room.roomId, owner: a.room.owner,
            from_webid: a.self, to_webid: peer.webid, from_session: a.session, to_session: peer.session,
            session_id: peer.pair, id: crypto.randomUUID(), created: now(), op: cmd.cmd, payload });
        if (!current(a) || a.peers.get(peer.webid) !== peer || !doc) return false;
        return sendDrop(peerPodRootFromWebId(peer.webid), doc);
    }
    async function receive(doc) {
        const a = active;
        if (!a || !current(a) || doc?.v !== 1 || doc.type !== 'room_voice' || doc.kind !== 'signal'
            || doc.owner !== a.room.owner || doc.roomId !== a.room.roomId || doc.to_webid !== a.self
            || doc.to_session !== a.session || !OPS.has(doc.op) || !doc.payload || typeof doc.payload !== 'object'
            || typeof doc.id !== 'string' || doc.id.length > 128 || seen.has(doc.id)
            || !Number.isSafeInteger(doc.created) || doc.created < now() - ROOM_VOICE_TTL || doc.created > now() + 5000
            || !a.roster.members.includes(doc.from_webid) || isBlocked(doc.from_webid)) return false;
        if (!await io.verifySignal(doc) || !current(a)) return false;
        if (!a.ready) { if (waiting.size < 100) waiting.set(doc.id, doc); return true; }
        const cached = a.peers.get(doc.from_webid);
        // Presence can change between polls when somebody rejoins. Refresh a
        // changed session as well as a missing peer before routing its offer.
        if (!cached || cached.session !== doc.from_session) await poll();
        const peer = a.peers.get(doc.from_webid);
        if (!current(a)) return false;
        if (!peer) { if (waiting.size < 100) waiting.set(doc.id, doc); return true; }
        if (doc.from_session !== peer.session) {
            // A current poll may already be pending. Keep the signed packet
            // until its matching presence is visible; never dispatch it using
            // the cached old session or repeatedly drain it in this poll.
            if (waiting.size < 100) waiting.set(doc.id, doc);
            return false;
        }
        if (doc.session_id !== peer.pair) return false;
        const round = doc.payload.room_round;
        if (!Number.isSafeInteger(round) || round < 1 || round < peer.round) return false;
        seen.set(doc.id, now());
        for (const [id, time] of seen) if (time < now() - ROOM_VOICE_TTL || seen.size > 1000) seen.delete(id);
        const event = { ...doc.payload, from_webid: doc.from_webid, caller_webid: doc.from_webid, session_id: peer.pair };
        if (doc.op === 'voice_invite') {
            if (a.self < peer.webid || round === peer.round && peer.handledOffer) return false;
            peer.round = round; peer.remoteReady = false; peer.handledOffer = true;
            await connectPeer(peer.webid, peer.pair, false, event.sdp_offer, event);
            if (!current(a) || a.peers.get(peer.webid) !== peer || peer.round !== round) return false;
            peer.remoteReady = true;
        } else if (doc.op === 'voice_answer') {
            if (a.self >= peer.webid || round !== peer.round || peer.remoteReady) return false;
            await answerPeer(event);
            if (!current(a) || a.peers.get(peer.webid) !== peer || peer.round !== round) return false;
            peer.remoteReady = true;
        } else if (doc.op === 'ice_candidate') {
            if (round !== peer.round || !peer.remoteReady) { if (peer.pendingIce.length < 100) peer.pendingIce.push(event); return true; }
            await icePeer(event);
        } else { a.peers.delete(peer.webid); onPeerLeft(peer.webid); return true; }
        const pending = peer.pendingIce;
        peer.pendingIce = pending.filter(candidate => candidate.room_round > peer.round);
        if (peer.remoteReady) for (const candidate of pending.filter(candidate => candidate.room_round === peer.round)) {
            if (!current(a) || a.peers.get(peer.webid) !== peer) break;
            await icePeer(candidate);
        }
        return true;
    }
    const timer = setInterval(() => { poll().catch(() => {}); }, interval);
    // An awaited request can outlive a heartbeat. Media expiry must remain
    // independent of network completion and the serialized discovery poll.
    const watchdog = setInterval(() => {
        const a = active;
        if (a && (!current(a) || now() - a.confirmed >= ROOM_VOICE_TTL)) end(a.scope === scope() ? 'unavailable' : 'account_changed').catch(() => {});
    }, 1000);
    return {
        join, ready, leave: () => end(), receive, sendSignal, poll,
        observe: roomId => { observed = roomId; poll().catch(() => {}); },
        isActive: () => !!active,
        state: () => active ? { roomId: active.room.roomId, session: active.session, peers: [...active.peers.keys()] } : null,
        stop: () => { stopped = true; clearInterval(timer); clearInterval(watchdog); end('account_changed').catch(() => {}); },
    };
}
