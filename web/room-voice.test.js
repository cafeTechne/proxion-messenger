import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoomVoice } from './room-voice.js';
import { ROOM_VOICE_TTL } from './room-voice-io.js';

const A = 'https://alice.example/profile/card#me', B = 'https://bob.example/profile/card#me', C = 'https://carol.example/profile/card#me';
const room = { roomId: 'games', owner: A, container: 'https://alice.example/proxion/rooms/games/' };
const engines = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => { for (const e of engines.splice(0)) e.stop(); vi.useRealTimers(); });
function harness(self = A, shared = { peers: new Map(), members: [A, B, C] }) {
    let session = 'account-1', clock = 100000;
    const callbacks = { onState: vi.fn(), onPeerPresent: vi.fn(), onPeerLeft: vi.fn(), onEnded: vi.fn(),
        connectPeer: vi.fn(async () => ({})), answerPeer: vi.fn(async () => {}), icePeer: vi.fn(async () => {}) };
    const drops = [];
    const io = {
        readRoster: vi.fn(async () => ({ ok: true, roster: { members: shared.members, closed: false } })),
        readPeers: vi.fn(async () => ({ ok: true, peers: [...shared.peers.values()].filter(p => p.active && p.updated > clock - ROOM_VOICE_TTL).map(p => ({ ...p })) })),
        writePresence: vi.fn(async (_room, doc) => { shared.peers.set(doc.webid, { ...doc }); return true; }),
        signSignal: vi.fn(async doc => ({ ...doc, proof: 'fixture' })), verifySignal: vi.fn(async () => true),
    };
    const engine = createRoomVoice({ io, getRoom: id => id === room.roomId ? room : null,
        getSelfWebId: () => self, getSessionId: () => session,
        sendDrop: vi.fn(async (_root, doc) => { drops.push(doc); return true; }),
        now: () => clock, interval: 60000, ...callbacks });
    engines.push(engine);
    return { engine, io, callbacks, drops, shared, time: value => { clock = value; }, switchAccount: () => { session = 'account-2'; } };
}
async function joined(h) {
    const reads = h.io.readPeers.mock.calls.length;
    expect(await h.engine.join(room.roomId)).toEqual({ ok: true });
    h.engine.ready(); await vi.waitFor(() => expect(h.io.readPeers).toHaveBeenCalledTimes(reads + 2));
    await h.engine.poll();
}
async function pair() {
    const a = harness(), b = harness(B, a.shared);
    await joined(a); await joined(b); await a.engine.poll(); await b.engine.poll();
    return { a, b };
}

describe('explicit room voice membership', () => {
    it('does not join or publish on observation and reload', async () => {
        const h = harness(); h.engine.observe('games'); await vi.waitFor(() => expect(h.io.readPeers).toHaveBeenCalled());
        expect(h.engine.state()).toBeNull(); expect(h.io.writePresence).not.toHaveBeenCalled();
    });
    it('discovers three room members without requiring contacts and chooses one offerer per pair', async () => {
        const { a, b } = await pair(), c = harness(C, a.shared);
        await joined(c); await a.engine.poll(); await b.engine.poll(); await c.engine.poll();
        expect(a.engine.state().peers.sort()).toEqual([B, C]);
        expect(b.engine.state().peers.sort()).toEqual([A, C]);
        expect(c.engine.state().peers.sort()).toEqual([A, B]);
        expect(a.callbacks.connectPeer).toHaveBeenCalledTimes(2);
        expect(b.callbacks.connectPeer).toHaveBeenCalledTimes(1);
        expect(c.callbacks.connectPeer).not.toHaveBeenCalled();
    });
    it('rejects unknown rooms and absent membership', async () => {
        const h = harness(); expect((await h.engine.join('other')).ok).toBe(false);
        h.shared.members = [B]; expect((await h.engine.join('games')).reason).toBe('removed');
        expect(h.io.writePresence).not.toHaveBeenCalled();
    });
    it('distinguishes old rooms which need owner migration', async () => {
        const h = harness(); h.io.readRoster.mockResolvedValue({ ok: false, status: 404 });
        expect((await h.engine.join('games')).reason).toBe('owner_setup');
    });
    it('does not acknowledge a failed presence write', async () => {
        const h = harness(); h.io.writePresence.mockResolvedValue(false);
        expect((await h.engine.join('games')).ok).toBe(false); expect(h.engine.state()).toBeNull();
    });
    it('declines a full channel before publication', async () => {
        const h = harness(); for (let n = 0; n < 8; n++) h.shared.peers.set('p'+n, { webid: 'p'+n, session: 's'+n, started: 1, updated: 100000, active: true });
        expect((await h.engine.join('games')).reason).toBe('full'); expect(h.io.writePresence).not.toHaveBeenCalled();
    });
    it('publishes a leave and forgets peers, then creates a fresh session on rejoin', async () => {
        const { a, b } = await pair(); const first = a.engine.state().session;
        await a.engine.leave(); expect(a.shared.peers.get(A).active).toBe(false);
        await b.engine.poll(); expect(b.engine.state().peers).toEqual([]);
        expect(b.callbacks.onPeerLeft).toHaveBeenCalledWith(A);
        await joined(a); expect(a.engine.state().session).not.toBe(first);
    });
    it('drops an expired peer without stopping the remaining channel', async () => {
        const { a } = await pair(); a.time(121000); await a.engine.poll();
        expect(a.engine.state().peers).toEqual([]); expect(a.callbacks.onPeerLeft).toHaveBeenCalledWith(B);
    });
    it.each([401, 403])('ends capture ownership when the room returns %s', async status => {
        const h = harness(); await joined(h); h.io.readRoster.mockResolvedValue({ ok: false, status });
        await h.engine.poll(); expect(h.engine.state()).toBeNull(); expect(h.callbacks.onEnded).toHaveBeenCalled();
    });
    it('ends after membership removal or room closure', async () => {
        const h = harness(); await joined(h); h.shared.members = [B]; await h.engine.poll();
        expect(h.engine.state()).toBeNull(); expect(h.callbacks.onEnded).toHaveBeenCalledWith('removed');
    });
    it('has an independent expiry watchdog even while a request never finishes', async () => {
        const h = harness(); await joined(h); h.io.readRoster.mockImplementation(() => new Promise(() => {}));
        void h.engine.poll(); h.time(121000); await vi.advanceTimersByTimeAsync(1000);
        expect(h.engine.state()).toBeNull(); expect(h.callbacks.onEnded).toHaveBeenCalledWith('unavailable');
    });
    it('stops on account replacement without publishing into the new account', async () => {
        const h = harness(); await joined(h); const before = h.io.writePresence.mock.calls.length;
        h.switchAccount(); await h.engine.poll(); expect(h.engine.state()).toBeNull();
        expect(h.io.writePresence).toHaveBeenCalledTimes(before);
    });
    it('does not finish a join after account replacement', async () => {
        const h = harness(); let finish; h.io.readRoster.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = h.engine.join('games'); h.switchAccount(); finish({ ok: true, roster: { members: [A] } });
        expect((await pending).ok).toBe(false); expect(h.io.writePresence).not.toHaveBeenCalled();
    });
    it('a leave invalidates an outstanding join', async () => {
        const h = harness(); let finish; h.io.readRoster.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = h.engine.join('games'); await h.engine.leave(); finish({ ok: true, roster: { members: [A] } });
        expect((await pending).ok).toBe(false); expect(h.engine.state()).toBeNull();
    });
    it('a hanging old poll does not block discovery after leaving and joining again', async () => {
        const h = harness(); await joined(h);
        let finish;
        h.io.readRoster.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const oldPoll = h.engine.poll();
        await h.engine.leave();
        expect(await h.engine.join('games')).toEqual({ ok: true });
        h.engine.ready();
        const reads = h.io.readPeers.mock.calls.length;
        await vi.waitFor(() => expect(h.io.readPeers.mock.calls.length).toBeGreaterThan(reads));
        finish({ ok: true, roster: { members: [A, B] } }); await oldPoll;
        expect(h.engine.state()).not.toBeNull();
    });
    it('a delayed idle-room observation cannot block an explicit voice join', async () => {
        const h = harness(); let finish;
        h.io.readRoster.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        h.engine.observe('games');
        expect(await h.engine.join('games')).toEqual({ ok: true });
        const reads = h.io.readPeers.mock.calls.length; h.engine.ready();
        await vi.waitFor(() => expect(h.io.readPeers.mock.calls.length).toBeGreaterThan(reads));
        finish({ ok: true, roster: { members: [A, B] } });
    });
    it('a late old poll cannot release the lock of a newer pending poll', async () => {
        const h = harness(); await joined(h);
        let finishOld, finishNew;
        h.io.readRoster.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
        const oldPoll = h.engine.poll(); await h.engine.leave();
        expect(await h.engine.join('games')).toEqual({ ok: true });
        h.io.readRoster.mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
        h.engine.ready();
        await vi.waitFor(() => expect(finishNew).toBeTypeOf('function'));
        finishOld({ ok: true, roster: { members: [A, B] } }); await oldPoll;
        const reads = h.io.readRoster.mock.calls.length;
        await h.engine.poll(); expect(h.io.readRoster).toHaveBeenCalledTimes(reads);
        finishNew({ ok: true, roster: { members: [A, B] } });
    });
    it('expires a hanging initial join and allows retry before that old request finishes', async () => {
        const h = harness(); h.io.readRoster.mockImplementationOnce(() => new Promise(() => {}));
        void h.engine.join('games'); await vi.advanceTimersByTimeAsync(20000);
        expect(h.callbacks.onEnded).toHaveBeenCalledWith('unavailable');
        expect(await h.engine.join('games')).toEqual({ ok: true });
    });
    it('a newer device session ends this one without overwriting its beacon', async () => {
        const h = harness(); await joined(h);
        const old = h.shared.peers.get(A);
        h.shared.peers.set(A, { ...old, session: 'new-device', started: old.started + 1, updated: old.updated + 1 });
        await h.engine.poll();
        expect(h.engine.state()).toBeNull(); expect(h.callbacks.onEnded).toHaveBeenCalledWith('replaced');
        expect(h.shared.peers.get(A).session).toBe('new-device'); expect(h.shared.peers.get(A).active).toBe(true);
    });
    it('reconciles concurrent overbooking without keeping a ninth participant active', async () => {
        const h = harness(); await joined(h);
        for (let n = 0; n < 8; n++) h.shared.peers.set('p'+n, { webid: 'p'+n, session: 's'+n, started: 1, updated: 100000, active: true });
        await h.engine.poll(); expect(h.engine.state()).toBeNull(); expect(h.callbacks.onEnded).toHaveBeenCalledWith('full');
    });
});

describe('signed room session routing', () => {
    it('refreshes a cached old peer before handling the returning caller offer', async () => {
        const { a, b } = await pair(), old = a.engine.state().session;
        await a.engine.leave(); await joined(a);
        expect(a.engine.state().session).not.toBe(old);
        await a.engine.sendSignal({ cmd: 'voice_invite', target_webid: B, sdp_offer: 'returning-offer' });
        const offer = a.drops.at(-1);
        expect(await b.engine.receive(offer)).toBe(true);
        expect(b.callbacks.connectPeer).toHaveBeenCalledWith(A, offer.session_id, false, 'returning-offer', expect.any(Object));
    });
    it('retains a returning peer offer while its presence refresh is pending', async () => {
        const { a, b } = await pair(); let finish;
        b.io.readRoster.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const polling = b.engine.poll();
        await a.engine.leave(); await joined(a);
        await a.engine.sendSignal({ cmd: 'voice_invite', target_webid: B, sdp_offer: 'queued-return' });
        await b.engine.receive(a.drops.at(-1)); expect(b.callbacks.connectPeer).not.toHaveBeenCalled();
        finish({ ok: true, roster: { members: [A, B, C] } }); await polling;
        expect(b.callbacks.connectPeer).toHaveBeenCalledWith(A, expect.any(String), false, 'queued-return', expect.any(Object));
    });
    it('retains an offer received after presence publication but before the media owner is ready', async () => {
        const a = harness(), b = harness(B, a.shared);
        await joined(a); expect(await b.engine.join('games')).toEqual({ ok: true });
        await a.engine.poll(); await a.engine.sendSignal({ cmd: 'voice_invite', target_webid: B, sdp_offer: 'early-offer' });
        expect(await b.engine.receive(a.drops[0])).toBe(true); expect(b.callbacks.connectPeer).not.toHaveBeenCalled();
        b.engine.ready(); await vi.waitFor(() => expect(b.callbacks.connectPeer).toHaveBeenCalledWith(A, expect.any(String), false, 'early-offer', expect.any(Object)));
    });
    it('binds offer, answer and ICE to the same pair and buffers candidates before SDP', async () => {
        const { a, b } = await pair();
        expect(await a.engine.sendSignal({ cmd: 'ice_candidate', target_webid: B, candidate: 'candidate' })).toBe(true);
        expect(await b.engine.receive(a.drops.at(-1))).toBe(true); expect(b.callbacks.icePeer).not.toHaveBeenCalled();
        await a.engine.sendSignal({ cmd: 'voice_invite', target_webid: B, sdp_offer: 'offer', fp_sig: 'fingerprint' });
        const offer = a.drops.at(-1); expect(await b.engine.receive(offer)).toBe(true);
        expect(b.callbacks.connectPeer).toHaveBeenCalledWith(A, offer.session_id, false, 'offer', expect.objectContaining({ fp_sig: 'fingerprint' }));
        expect(b.callbacks.icePeer).toHaveBeenCalledWith(expect.objectContaining({ candidate: 'candidate' }));
        await b.engine.sendSignal({ cmd: 'voice_answer', target_webid: A, sdp_answer: 'answer' });
        const answer = b.drops.at(-1); expect(answer.session_id).toBe(offer.session_id);
        expect(await a.engine.receive(answer)).toBe(true); expect(a.callbacks.answerPeer).toHaveBeenCalled();
    });
    it.each(['roomId', 'owner', 'to_webid', 'to_session', 'from_session', 'session_id', 'from_webid'])('rejects a mismatched %s', async field => {
        const { a, b } = await pair(); await a.engine.sendSignal({ cmd: 'voice_invite', target_webid: B, sdp_offer: 'offer' });
        expect(await b.engine.receive({ ...a.drops[0], [field]: 'other' })).toBe(false);
        expect(b.callbacks.connectPeer).not.toHaveBeenCalled();
    });
    it('does not accept unsigned, expired, repeated or unsupported controls', async () => {
        const { a, b } = await pair(); await a.engine.sendSignal({ cmd: 'voice_invite', target_webid: B, sdp_offer: 'offer' });
        const doc = a.drops[0]; b.io.verifySignal.mockResolvedValueOnce(false);
        expect(await b.engine.receive(doc)).toBe(false);
        expect(await b.engine.receive({ ...doc, created: 1 })).toBe(false);
        expect(await b.engine.receive({ ...doc, op: 'remove_room' })).toBe(false);
        expect(await b.engine.receive(doc)).toBe(true); expect(await b.engine.receive(doc)).toBe(false);
    });
    it('old packets cannot attach to a later join', async () => {
        const { a, b } = await pair(); await a.engine.sendSignal({ cmd: 'voice_invite', target_webid: B, sdp_offer: 'offer' });
        const old = a.drops[0]; await b.engine.leave(); await joined(b); await a.engine.poll();
        expect(await b.engine.receive(old)).toBe(false);
    });
    it('buffers new-round ICE and rejects late answers and offers from the old connection', async () => {
        const { a, b } = await pair();
        const send = async (h, target, cmd, room_round, fields = {}) => {
            await h.engine.sendSignal({ cmd, target_webid: target, room_round, ...fields }); return h.drops.at(-1);
        };
        const firstOffer = await send(a, B, 'voice_invite', 1, { sdp_offer: 'first' }); await b.engine.receive(firstOffer);
        const oldAnswer = await send(b, A, 'voice_answer', 1, { sdp_answer: 'first-answer' }); await a.engine.receive(oldAnswer);
        const before = b.callbacks.icePeer.mock.calls.length;
        const early = await send(a, B, 'ice_candidate', 2, { candidate: 'new-round-candidate' });
        expect(await b.engine.receive(early)).toBe(true); expect(b.callbacks.icePeer).toHaveBeenCalledTimes(before);
        const nextOffer = await send(a, B, 'voice_invite', 2, { sdp_offer: 'replacement' });
        expect(await b.engine.receive(nextOffer)).toBe(true);
        expect(b.callbacks.icePeer).toHaveBeenLastCalledWith(expect.objectContaining({ candidate: 'new-round-candidate', room_round: 2 }));
        expect(await a.engine.receive({ ...oldAnswer, id: 'delayed-old-answer' })).toBe(false);
        expect(await b.engine.receive({ ...firstOffer, id: 'delayed-old-offer' })).toBe(false);
        const nextAnswer = await send(b, A, 'voice_answer', 2, { sdp_answer: 'replacement-answer' });
        expect(await a.engine.receive(nextAnswer)).toBe(true);
    });
});
