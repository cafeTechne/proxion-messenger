import { describe, expect, it, vi } from 'vitest';
import { createDirectFileReconnect } from './direct-file-reconnect.js';
import { createDirectFileSession } from './direct-file-session.js';
import { encodeDirectFileControl } from './direct-file-protocol.js';
import { resumeFixture, inbox } from './scripts/direct-file-resume-fixtures.mjs';
import { alice, bob, now, uuid, control, sdp } from './scripts/direct-file-fixtures.mjs';

let nextId = 10000;
function owner(h, self, over = {}) {
    const recipient = self === bob, store = recipient ? h.recipient : h.source, peer = recipient ? alice : bob;
    let active = true, ended = false, clock = now;
    const sessions = [], phases = [], sent = [], publish = vi.fn(async value => {
        const row = await store.control(recipient ? h.recipientScope : h.sourceScope, value.eventId);
        expect(row.text).toBe(encodeDirectFileControl(value)); sent.push(value); return { ok: true };
    });
    const installSession = vi.fn((resume, current) => {
        const session = { resume, current, startResume: vi.fn(async () => current()), receive: vi.fn(async () => true), dispose: vi.fn() };
        sessions.push(session); return session;
    });
    const service = createDirectFileReconnect({ offer: h.value, self, store, publish,
        current: () => active, canNegotiate: () => !ended, now: () => clock, uuid: () => uuid(nextId++),
        resolvePeer: async () => ({ version: 1, resumeVersion: 1, principal: peer }), loadSource: async () => h.blob,
        stopSession: vi.fn(), installSession, onStatus: phase => phases.push(phase), ...over });
    return { service, publish, sent, sessions, phases, installSession, active: value => { active = value; }, ended: () => { ended = true; }, clock: value => { clock = value; } };
}
async function exchange(h, receiver, sender) {
    expect((await receiver.service.request()).ok).toBe(true); const request = receiver.sent.at(-1);
    await inbox(h.source, alice, request); expect(await sender.service.receive(request, bob)).toBe(true);
    const response = sender.sent.at(-1); await inbox(h.recipient, bob, response); expect(await receiver.service.receive(response, alice)).toBe(true);
    return { request, response };
}
describe('explicit reconnect ownership', () => {
    it('keeps durable negotiation and session startup independent of a failed presentation callback', async () => {
        const h = await resumeFixture(), receiver = owner(h, bob, { onStatus: () => { throw Error('render failed'); } }), sender = owner(h, alice);
        await exchange(h, receiver, sender); expect(receiver.sessions).toHaveLength(1); expect(sender.sessions).toHaveLength(1);
    });
    it('keeps the child session owned long enough to publish cancellation after negotiation becomes terminal', async () => {
        const h = await resumeFixture(); let ended = false, session;
        const cancelled = [];
        class Connection {
            createDataChannel(label, options) { return { label, ...options, maxRetransmits: null, maxPacketLifeTime: null, readyState: 'connecting', close() {} }; }
            async createOffer() { return { type: 'offer', sdp }; }
            async setLocalDescription() {} close() {}
        }
        const sender = owner(h, alice, { canNegotiate: () => !ended, installSession: (resume, current) => {
            session = createDirectFileSession({ offer: h.value, self: alice, authenticatedFrom: alice, resume, current, PC: Connection,
                rtcConfiguration: { iceServers: [] }, now: () => now,
                loadSource: async () => h.blob, publish: async value => { if (value.kind === 'cancel') cancelled.push(value); return { ok: true }; },
                onState: state => { if (state.phase === 'cancelled') ended = true; } }); return session;
        } });
        const request = await h.reserve(); expect(await sender.service.receive(request, bob)).toBe(true);
        expect(await session.cancel()).toBe(true); expect(ended).toBe(true); expect(cancelled).toHaveLength(1);
        expect(cancelled[0]).toMatchObject({ v: 1, offerEventId: h.value.eventId, reason: 'cancelled' }); sender.service.dispose();
    });
    it('starts only after both journaled identities bind the original session and verified prefix', async () => {
        const h = await resumeFixture(), receiver = owner(h, bob), sender = owner(h, alice), pair = await exchange(h, receiver, sender);
        expect(receiver.sessions).toHaveLength(1); expect(sender.sessions).toHaveLength(1);
        expect(receiver.sessions[0].resume).toMatchObject({ request: pair.request, ack: pair.response });
        expect(await receiver.sessions[0].resume.prefix.arrayBuffer()).toEqual(h.bytes.slice(0, pair.request.bytes).buffer);
        expect(pair.request.sessionId).toBe(h.accept.sessionId);
        expect(receiver.service.snapshot()).toMatchObject({ reconnectPending: false, reconnectWaiting: false });
    });
    it('does not reopen either consumed connection after reload and negotiates a fresh pair for the next attempt', async () => {
        const h = await resumeFixture(), firstReceiver = owner(h, bob), firstSender = owner(h, alice), first = await exchange(h, firstReceiver, firstSender);
        firstReceiver.service.dispose(); firstSender.service.dispose();
        const receiver = owner(h, bob), sender = owner(h, alice);
        expect(await sender.service.receive(first.request, bob)).toBe(true); expect(await receiver.service.receive(first.response, alice)).toBe(true);
        expect(sender.sessions).toHaveLength(0); expect(receiver.sessions).toHaveLength(0); expect(sender.sent).toEqual([]);
        const second = await exchange(h, receiver, sender);
        expect(second.request.attempt).toBe(2); expect(second.request.eventId).not.toBe(first.request.eventId); expect(second.response.eventId).not.toBe(first.response.eventId);
        expect(second.request.sessionId).toBe(first.request.sessionId);
    });
    it('retries the exact source acknowledgement after a lost confirmation before starting one connection', async () => {
        const h = await resumeFixture(), receiver = owner(h, bob), sender = owner(h, alice);
        await receiver.service.request(); const request = receiver.sent.at(-1); await inbox(h.source, alice, request);
        sender.publish.mockResolvedValueOnce({ ok: false }); expect(await sender.service.receive(request, bob)).toBe(true);
        const first = sender.publish.mock.calls[0][0]; expect(sender.sessions).toHaveLength(0); expect(sender.service.snapshot().reconnectPending).toBe(true);
        expect((await sender.service.retry()).ok).toBe(true); expect(sender.publish.mock.calls[1][0]).toEqual(first); expect(sender.sessions).toHaveLength(1);
        expect(await sender.service.receive(request, bob)).toBe(true); expect(sender.sessions).toHaveLength(1);
    });
    it('accepts the authenticated acknowledgement even if the recipient lost its request submission confirmation', async () => {
        const h = await resumeFixture(), receiver = owner(h, bob), sender = owner(h, alice);
        receiver.publish.mockResolvedValueOnce({ ok: false }); expect((await receiver.service.request()).ok).toBe(false);
        const request = receiver.publish.mock.calls[0][0]; await inbox(h.source, alice, request); await sender.service.receive(request, bob);
        const ack = sender.sent.at(-1); await inbox(h.recipient, bob, ack); expect(await receiver.service.receive(ack, alice)).toBe(true);
        expect(receiver.service.snapshot()).toMatchObject({ reconnectPending: false, reconnectWaiting: false }); expect(receiver.sessions).toHaveLength(1);
    });
    it('defers early signals and ignores stale request or acknowledgement identities without changing the connection', async () => {
        const h = await resumeFixture(), receiver = owner(h, bob), sender = owner(h, alice);
        await receiver.service.request(); const request = receiver.sent.at(-1); await inbox(h.source, alice, request); await sender.service.receive(request, bob);
        const ack = sender.sent.at(-1), signal = control(h.value, 'resume-signal', { v: 2, sessionId: h.accept.sessionId,
            resumeEventId: request.eventId, ackEventId: ack.eventId, signal: { kind: 'description', type: 'offer', sdp }, expiresAt: now + 120000 });
        expect(await receiver.service.receive(signal, alice)).toBe(false); expect(receiver.sessions).toHaveLength(0);
        await inbox(h.recipient, bob, ack); await receiver.service.receive(ack, alice);
        expect(await receiver.service.receive({ ...signal, ackEventId: uuid(99) }, alice)).toBe(true);
        expect(await receiver.service.receive({ ...signal, resumeEventId: uuid(99) }, alice)).toBe(true);
        expect(receiver.sessions[0].receive).not.toHaveBeenCalled();
        expect(await receiver.service.receive(signal, alice)).toBe(true); expect(receiver.sessions[0].receive).toHaveBeenCalledTimes(1);
    });
    it.each(['source_missing', 'prefix_changed'])('reports %s without a connection, receipt or destruction of the original prefix', async reason => {
        const h = await resumeFixture(), sender = owner(h, alice, reason === 'source_missing' ? { loadSource: async () => null } : {});
        const request = await h.request(1, reason === 'prefix_changed' ? { prefixDigest: 'b'.repeat(64) } : {}); await inbox(h.source, alice, request);
        expect(await sender.service.receive(request, bob)).toBe(true);
        expect(sender.sent.at(-1)).toMatchObject({ kind: 'resume-refuse', reason, resumeEventId: request.eventId, sessionId: h.accept.sessionId });
        expect(sender.sessions).toHaveLength(0); expect(sender.service.snapshot().reconnectIssue).toBe(reason);
        expect((await h.recipient.checkpoints.load(h.base)).bytes).toBe(request.bytes);
    });
    it.each(['account', 'cancel'])('fences source preparation after %s replacement while hashing/loading is held', async reason => {
        const h = await resumeFixture(); let release;
        const sender = owner(h, alice, { loadSource: async () => new Promise(resolve => { release = resolve; }) }), request = await h.reserve();
        const pending = sender.service.receive(request, bob); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (reason === 'account') sender.active(false); else sender.ended(); release(h.blob);
        expect(await pending).toBe(false); expect(sender.sent).toEqual([]); expect(sender.sessions).toHaveLength(0);
        expect((await h.source.reconnects.inspect(h.sourceBase)).rows).toEqual([]);
    });
    it('requires explicit compatible-device advertisement and stops waiting when the request expires', async () => {
        const h = await resumeFixture(), old = owner(h, bob, { resolvePeer: async () => ({ version: 1, principal: alice }) });
        expect((await old.service.request()).reason).toBe('resume_unsupported'); expect((await h.recipient.reconnects.inspect(h.base)).rows).toEqual([]);
        const receiver = owner(h, bob); await receiver.service.request(); receiver.clock(now + 120001); receiver.service.tick();
        expect(receiver.service.snapshot()).toMatchObject({ reconnectWaiting: false, reconnectPending: false, reconnectIssue: 'resume_failed' });
        expect(receiver.phases.at(-1)).toBe('interrupted'); expect(receiver.sessions).toHaveLength(0);
    });
});
