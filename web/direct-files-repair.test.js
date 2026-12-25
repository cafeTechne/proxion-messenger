import { describe, expect, it, vi, afterEach } from 'vitest';
import { createDirectFiles } from './direct-files.js';
import { decodeDirectFileControl, directFileScope } from './direct-file-protocol.js';
import { repairFixture } from './scripts/direct-file-repair-fixtures.mjs';
import { alice, bob } from './scripts/direct-file-fixtures.mjs';
const live = [];
afterEach(() => live.splice(0).forEach(value => value.stop()));
async function fixture() {
    const h = await repairFixture(), records = new Map(), sent = [], queue = [], sessions = [];
    const history = { get: async id => records.get(id) || null, snapshot: async () => ({ current: true }), current: () => true, restoreFile: vi.fn(async () => true) };
    const transport = { subscribe: () => () => {}, sendProtected: vi.fn(async value => { sent.push(decodeDirectFileControl(value.text)); return { accepted: true, id: value.id }; }),
        drain: async handler => {
            for (const event of queue.splice(0)) {
                if (await handler(event, event.from)) await h.stores[0].applied(directFileScope(alice, bob), event.eventId); else queue.push(event);
            } return true;
        } };
    const service = createDirectFiles({ getContext: () => ({ ready: true, self: alice, pub: 'A'.repeat(43), epoch: 1, historyEnabled: true }),
        store: h.stores[0], history, transport, resolvePeer: async () => ({ version: 1, recoveryVersion: 1, principal: bob }), PC: class {},
        sessionFactory: options => {
            const session = { options, snapshot: () => ({ phase: 'connecting', disposed: false }), dispose: vi.fn(), startResume: vi.fn(async () => true) };
            sessions.push(session); return session;
        } });
    live.push(service); return { ...h, service, records, sent, sessions, queue, history, transport };
}
describe('completed file card recovery composition', () => {
    it('uses a new exchange for a closed original and preserves its archived delivery presentation', async () => {
        const h = await fixture(); await h.stores[0].journal.compact(alice, bob.webId);
        await h.service.restorePeer(bob.webId);
        const original = h.service.list(bob.webId)[0];
        expect(original).toMatchObject({ archived: true, delivered: true, sourceAvailable: false, recoveryEligible: true });
        expect((await h.service.action(h.value.transferId, 'recover')).ok).toBe(true);
        expect(h.sent[0]).toMatchObject({ kind: 'repair-request', originalTransferId: h.value.transferId });
        expect(h.sent[0].transferId).not.toBe(h.value.transferId); expect(h.sessions).toHaveLength(0);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ archived: true, delivered: true, phase: original.phase, sessionId: original.sessionId });
        expect((await h.service.action(h.value.transferId, 'accept')).ok).toBe(false);
        h.service.stop(); expect(h.service.list(bob.webId)).toEqual([]);
    });
    it('routes a new grant back to its original card and preserves the original file identity for local restoration', async () => {
        const h = await fixture(); await h.service.restorePeer(bob.webId); await h.service.action(h.value.transferId, 'recover');
        const request = h.sent[0], grant = h.grant(request);
        await h.retain(0, grant, 'ready'); h.queue.push(grant); await h.service.drain();
        expect(h.queue).toEqual([]); expect(h.sessions).toHaveLength(1);
        const options = h.sessions[0].options;
        expect(options.offer.transferId).toBe(request.eventId); expect(options.offer.from).toEqual(bob);
        const result = await options.commitReceived({ blob: h.blob, current: () => true });
        expect(h.history.restoreFile).toHaveBeenCalledWith(expect.objectContaining({ message_id: h.value.transferId, from_webid: alice.webId }), h.blob,
            expect.objectContaining({ expected: { current: true }, current: expect.any(Function) }));
        expect(result).toMatchObject({ committed: true, transferId: request.eventId, offerEventId: grant.eventId });
        expect(h.service.list(bob.webId)).toHaveLength(1);
        h.service.stop(); expect(h.sessions[0].dispose).toHaveBeenCalled();
    });
    it('refuses journal maintenance while a received grant is consumed, so the single-use grant still opens its connection', async () => {
        const h = await fixture(); await h.service.restorePeer(bob.webId); await h.service.action(h.value.transferId, 'recover');
        const grant = h.grant(h.sent[0]); await h.retain(0, grant, 'ready'); h.queue.push(grant);
        let release, finish, entered;
        const gate = new Promise(resolve => { release = resolve; }), maintenance = new Promise(resolve => { finish = resolve; }), reached = new Promise(resolve => { entered = resolve; });
        const consume = h.stores[0].repairs.consume.bind(h.stores[0].repairs);
        vi.spyOn(h.stores[0].repairs, 'consume').mockImplementation(async options => { const result = await consume(options); entered(); await gate; return result; });
        h.transport.compact = vi.fn(async () => { await maintenance; return { ok: true, transfers: [] }; });
        const draining = h.service.drain(); await reached;
        // The periodic Forget-finished job lands between the durable consume and the session.
        const compaction = h.service.compact(bob.webId);
        release(); await draining; finish();
        expect(h.sessions).toHaveLength(1); expect(h.sessions[0].startResume).toHaveBeenCalled();
        expect(await compaction).toMatchObject({ ok: false, reason: 'journal_busy' }); expect(h.transport.compact).not.toHaveBeenCalled();
        expect(h.service.list(bob.webId)[0].recoveryPhase).toBe('connecting');
    });
    it('restores an older recovery owner even outside the recent-card archive window', async () => {
        const h = await fixture(); await h.stores[0].journal.compact(alice, bob.webId);
        await h.service.restorePeer(bob.webId); await h.service.action(h.value.transferId, 'recover'); h.service.stop();
        vi.spyOn(h.stores[0].journal, 'recent').mockResolvedValue([]);
        expect(await h.service.restorePeer(bob.webId)).toBe(true);
        expect(h.service.list(bob.webId)).toHaveLength(1);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ archived: true, recoveryCheckpointPresent: true, recoveryRequestLive: true });
    });
});
