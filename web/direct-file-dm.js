// Protected browser-DM control transport. File bytes never enter this adapter.
// The ordinary encrypted outbox runs in a separate scope with no chat/history UI.
import { createDmOutbox } from './dm-outbox.js';
import { dmEnvelopeFingerprint } from './dm-receipts.js';
import { directJournalKey } from './direct-file-journal.js';
import { directFilePrincipal, sameFilePrincipal, directFileScope, directFileConversation,
    decodeDirectFileControl, encodeDirectFileControl } from './direct-file-protocol.js';

const publicKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const localSelfPrincipal = (value, self) => self && value?.localWebId && value.localWebId !== self.webId
    ? directFilePrincipal({ webId: value.localWebId, deviceId: self.deviceId }) : null;
const selfPrincipals = ctx => ctx.localSelf ? [ctx.self, ctx.localSelf] : [ctx.self];
const matchesSelf = (principal, ctx) => sameFilePrincipal(principal, ctx.self)
    || (!!ctx.localSelf && sameFilePrincipal(principal, ctx.localSelf));
export function createDirectFileDmTransport({ getContext, store, e2e, dropDm, resolvePeer,
    isPeerAllowed = () => true, now = Date.now, onError = () => {},
    // True when controls travel by pod drop, which carries the post-quantum handshake.
    pqHandshake = () => false }) {
    let generation = 0, draining = null, drainAgain = false;
    const active = new Map(), subscribers = new Set(), maintenance = new Map();
    function context(callerCurrent = () => true) {
        const value = getContext(), self = directFilePrincipal(value?.self), localSelf = localSelfPrincipal(value, self), epoch = value?.epoch, pub = value?.pub, version = generation;
        if (!value?.ready || !self || !publicKey(pub) || !['number', 'string'].includes(typeof epoch)) return null;
        const scope = JSON.stringify(['proxion-direct-file-controls-v1', self.webId, self.deviceId]);
        return { self, localSelf, scope, pub, epoch, current: () => {
            const live = getContext(), liveLocal = localSelfPrincipal(live, self);
            return version === generation && callerCurrent() && !!live?.ready && epoch === live.epoch
                && pub === live.pub && sameFilePrincipal(self, live.self)
                && (localSelf ? sameFilePrincipal(localSelf, liveLocal) : !liveLocal);
        } };
    }
    function validJob(job) {
        const control = decodeDirectFileControl(job?.record?.content, { now: now(), allowExpired: true });
        return !!control && job.directControl === 1 && job.id === control.eventId && job.actor === control.from.webId
            && job.device === control.from.deviceId && job.peer === control.to.webId && job.mode === 'single'
            && job.entries?.length === 1 && job.entries[0].primary === true && job.entries[0].peerId === job.peer
            && job.entries[0].account === job.peer && publicKey(job.entries[0].pub)
            && job.route?.cmd === 'local_dm' && job.route.target_webid === job.peer
            && job.route.x25519_pub === job.pub && job.record.message_id === job.id && job.record.from_webid === job.actor
            && job.controlScope === directFileScope(control.from, control.to);
    }
    const outbox = createDmOutbox({ e2e, pqHandshake, getScope: () => context()?.scope || '', getGeneration: () => JSON.stringify([generation, getContext()?.epoch, getContext()?.pub]),
        isActive: () => !!context(), persistMessage: async (_record, current) => current(), clearDelivery: async () => true,
        onError, planStatus: job => {
            const ctx = context();
            return !ctx || !matchesSelf({ webId: job.actor, deviceId: job.device }, ctx) || ctx.pub !== job.pub ? 'account'
                : !validJob(job) || !isPeerAllowed(job.peer) ? 'changed' : 'ready';
        },
        canSend: job => !!active.get(job.id)?.current() && validJob(job) && isPeerAllowed(job.peer),
        send: async (frame, job) => {
            const attempt = active.get(job.id);
            if (!attempt?.current() || !validJob(job)) return;
            if (await dropDm(frame, { requireSigned: true, current: attempt.current, job }) === true && attempt.current()) attempt.accepted = true;
        },
        canRelease: async (job, current) => {
            if (!validJob(job)) return false;
            const row = await store.control(job.controlScope, job.id, current);
            return current() && row?.state === 'submitted' && row.text === job.record.content;
        },
    });
    const sending = new Map();
    function sendProtected(request) {
        const ctx = context(request?.current), control = decodeDirectFileControl(request?.text, { now: now() });
        const refused = () => ({ accepted: false, id: request?.id });
        if (!ctx || !control || request.id !== control.eventId || request.transferId !== control.transferId
            || !matchesSelf(control.from, ctx) || !matchesSelf(request.self, ctx)
            || !sameFilePrincipal(control.to, request.peer) || !isPeerAllowed(control.to.webId) || maintenance.has(control.to.webId)
            || encodeDirectFileControl(control, { now: now() }) !== request.text) return Promise.resolve(refused());
        const key = JSON.stringify([ctx.scope, ctx.epoch, ctx.pub, generation, request.id]), prior = sending.get(key);
        if (prior) return prior.text === request.text ? prior.promise : Promise.resolve(refused());
        if (sending.size >= 64) return Promise.resolve(refused());
        const text = request.text;
        const promise = (async () => {
            const scope = directFileScope(control.from, control.to), current = () => ctx.current() && isPeerAllowed(control.to.webId);
            try {
                if (control.conversationId !== await directFileConversation(control.from, control.to) || !current()) return refused();
                const row = await store.control(scope, control.eventId, current);
                if (!current() || row?.text !== text) return refused();
                if (row.state === 'submitted') return { accepted: true, id: control.eventId };
                const peer = await resolvePeer(control.to.webId);
                if (!current() || peer?.version !== 1 || control.v === 2 && peer.resumeVersion !== 1 || control.v === 3 && peer.recoveryVersion !== 1
                    || control.v === 4 && peer.streamVersion !== 1
                    || control.kind === 'lease' && peer.availabilityVersion !== 1 || !publicKey(peer.pub)
                    || !sameFilePrincipal(control.to, peer.principal)) return refused();
                let job = await outbox.find(control.eventId);
                if (!current()) return refused();
                if (job && (!validJob(job) || job.record.content !== text || job.entries[0].pub !== peer.pub || job.pub !== ctx.pub)) return refused();
                if (!job) job = await outbox.queue({ id: control.eventId, actor: control.from.webId, device: ctx.self.deviceId, peer: control.to.webId,
                    pub: ctx.pub, directControl: 1, controlScope: scope, mode: 'single',
                    entries: [{ peerId: control.to.webId, account: control.to.webId, primary: true, pub: peer.pub }],
                    route: { cmd: 'local_dm', target_webid: control.to.webId, x25519_pub: ctx.pub },
                    record: { message_id: control.eventId, thread_id: control.to.webId, from_webid: control.from.webId,
                        from_display_name: '', content: text, timestamp: new Date(control.createdAt).toISOString() } });
                if (!current()) return refused();
                if (job.peerConfirmed) return { accepted: true, id: control.eventId };
                const attempt = { current, accepted: false }; active.set(control.eventId, attempt);
                try {
                    await outbox.send(control.eventId);
                    if (!current() || !attempt.accepted) return refused();
                    const confirmed = await outbox.confirm(control.eventId, { kind: 'pod', from: control.from.webId });
                    return { accepted: confirmed === true && current(), id: control.eventId };
                } finally { if (active.get(control.eventId) === attempt) active.delete(control.eventId); }
            } catch (error) { try { onError(error); } catch { /* Preserve retry. */ } return refused(); }
        })().finally(() => { if (sending.get(key)?.promise === promise) sending.delete(key); });
        sending.set(key, { text, promise, peer: control.to.webId }); return promise;
    }
    async function compact(peerWebId, { current: callerCurrent = () => true } = {}) {
        const ctx = context(callerCurrent);
        if (!ctx || !isPeerAllowed(peerWebId)) return { ok: false, reason: 'context_changed' };
        if (maintenance.has(peerWebId) || [...sending.values()].some(row => row.peer === peerWebId)) return { ok: false, reason: 'journal_busy' };
        if (!e2e.hasPendingDmSend || !store.journal) return { ok: false, reason: 'unavailable' };
        const lease = {}; maintenance.set(peerWebId, lease);
        const current = () => ctx.current() && maintenance.get(peerWebId) === lease && isPeerAllowed(peerWebId);
        try {
            // This can release already confirmed jobs only after the typed
            // submission committed. It never sends without an active owner.
            await outbox.restore();
            if (!current()) return { ok: false, reason: 'context_changed' };
            const protectedTransfers = new Set(), jobs = await e2e.listDmSendJobs();
            for (const job of jobs.filter(row => row.scope === ctx.scope && row.peer === peerWebId)) {
                if (!validJob(job) || !matchesSelf({ webId: job.actor, deviceId: job.device }, ctx)) throw Error('Invalid direct file recovery job');
                const control = decodeDirectFileControl(job.record.content, { now: now(), allowExpired: true });
                protectedTransfers.add(directJournalKey(job.controlScope, control.transferId));
            }
            // A preparation may survive a crash before its frozen-frame write.
            // Its send ID uses the encrypted outbox's account/device scope.
            const selves = selfPrincipals(ctx);
            for (const self of selves) {
                for (const row of await store.outgoingTo(self, peerWebId, current)) {
                    const sendId = await dmEnvelopeFingerprint({ scope: ctx.scope, message_id: row.id });
                    if (await e2e.hasPendingDmSend(peerWebId, sendId)) protectedTransfers.add(directJournalKey(row.scope, row.transferId));
                    if (!current()) return { ok: false, reason: 'context_changed' };
                }
            }
            const results = [];
            for (const self of selves) results.push(await store.journal.compact(self, peerWebId, { protectedTransfers, now: now(), current }));
            if (results.length === 1) return { ok: current(), ...results[0] };
            return { ok: current(), transfers: results.flatMap(r => r.transfers || []), archived: results.reduce((n, r) => n + (r.archived || 0), 0), deleted: results.reduce((n, r) => n + (r.deleted || 0), 0) };
        } catch (error) { return { ok: false, reason: current() ? error.code === 'archive_full' ? 'archive_full' : 'storage_failed' : 'context_changed' }; }
        finally { if (maintenance.get(peerWebId) === lease) maintenance.delete(peerWebId); }
    }
    async function persist(packet) {
        const ctx = context(packet?.current), control = decodeDirectFileControl(packet?.text, { now: now(), allowExpired: true });
        if (!ctx || !control || packet.messageId !== control.eventId || !matchesSelf(control.to, ctx)
            || !sameFilePrincipal(control.from, packet.authenticatedFrom) || !isPeerAllowed(control.from.webId)) return false;
        const current = () => ctx.current() && isPeerAllowed(control.from.webId);
        try {
            if (control.conversationId !== await directFileConversation(control.from, control.to) || !current()
                || encodeDirectFileControl(control, { now: now(), allowExpired: true }) !== packet.text) return false;
            await store.receiveControl(packet.text, { self: control.to, authenticatedFrom: packet.authenticatedFrom, receiveId: packet.receiveId, current, allowExpired: true });
            return current();
        } catch { return false; }
    }
    async function ready(packet) {
        const ctx = context(packet?.current), peer = directFilePrincipal(packet?.authenticatedFrom);
        if (!ctx || !peer || !isPeerAllowed(peer.webId)) return false;
        try {
            let scope = null, row = null;
            for (const self of selfPrincipals(ctx)) {
                const candidateScope = directFileScope(self, peer);
                const found = await store.incomingControl(candidateScope, packet.messageId, ctx.current);
                if (!ctx.current()) return false;
                if (found) { scope = candidateScope; row = found; break; }
            }
            if (!row) return true; // An ordinary recovered DM, not a file control.
            if (packet.text ? row.text !== packet.text : row.state === 'pending' && row.receiveId !== packet.receiveId) return false;
            const control = decodeDirectFileControl(row.text, { now: now(), allowExpired: true });
            if (!control) return false;
            await store.ready(scope, row.id, ctx.current);
            if (!ctx.current()) return false;
            if (control.expiresAt <= now()) { await store.applied(scope, row.id, ctx.current); return ctx.current(); }
            for (const listener of subscribers) { try { Promise.resolve(listener()).catch(() => {}); } catch { /* Durable inbox owns retry. */ } }
            return true;
        } catch { return false; }
    }
    async function pending() {
        const ctx = context(); if (!ctx) return [];
        const rows = (await Promise.all(selfPrincipals(ctx).map(self => store.incoming(self, ctx.current)))).flat();
        if (!ctx.current()) return [];
        // A ready control already crossed the durable receive/ratchet boundary.
        // Consume aged metadata without asking a new session to apply old SDP.
        for (const row of rows.filter(item => item.state === 'ready')) {
            const control = decodeDirectFileControl(row.text, { now: now(), allowExpired: true });
            if (control && control.expiresAt <= now()) { await store.applied(row.scope, row.id, ctx.current); row.state = 'applied'; }
        }
        if (!ctx.current()) return [];
        return rows.filter(row => row.state === 'ready').flatMap(row => {
            const control = decodeDirectFileControl(row.text, { now: now() });
            return control && matchesSelf(control.to, ctx) && isPeerAllowed(control.from.webId) ? [{ ...row, control }] : [];
        }).sort((a, b) => (a.kind === 'offer' ? 0 : 1) - (b.kind === 'offer' ? 0 : 1) || a.control.createdAt - b.control.createdAt || a.id.localeCompare(b.id));
    }
    function drain(handler) {
        if (draining) { drainAgain = true; return draining; }
        const ctx = context(); if (!ctx) return Promise.resolve(false);
        const run = (async () => {
            do {
                drainAgain = false;
                for (const row of await pending()) {
                    if (!ctx.current()) return false;
                    try {
                        if (await handler(row.control, row.control.from, ctx.current) === true && ctx.current()) await store.applied(row.scope, row.id, ctx.current);
                    } catch { /* Keep pending controls for their next owner attempt. */ }
                }
            } while (drainAgain && ctx.current());
            return ctx.current();
        })();
        draining = run; run.finally(() => { if (draining === run) draining = null; }).catch(() => {}); return run;
    }
    return { sendProtected, persist, ready, compact,
        recovered: packet => directFilePrincipal(packet?.authenticatedFrom) ? ready(packet) : Promise.resolve(true),
        pending, drain,
        subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); },
        start: () => outbox.start(), sweep: () => outbox.restore(),
        stop() { generation++; active.clear(); sending.clear(); maintenance.clear(); subscribers.clear(); outbox.stop(); draining = null; drainAgain = false; } };
}
