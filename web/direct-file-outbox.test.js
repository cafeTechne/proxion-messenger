import { IDBFactory } from 'fake-indexeddb';
import { describe, it, expect, vi } from 'vitest';
import { createDirectFileStore } from './direct-file-store.js';
import { createDirectFileOutbox } from './direct-file-outbox.js';
import { directFileScope, decodeDirectFileControl } from './direct-file-protocol.js';
import { alice, bob, now, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';

async function fixture({ retain = true } = {}) {
    const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi }), value = await offer();
    const context = { ready: true, peerVersion: 1, epoch: 1, self: { ...alice }, peer: { ...bob } }, scope = directFileScope(alice, bob);
    if (retain) await store.retainSource(scope, value.transferId, value.file, new Blob(['direct bytes stay local']));
    let clock = now;
    const sendProtected = vi.fn(async ({ id }) => ({ accepted: true, id }));
    const options = { getContext: () => context, store, sendProtected, now: () => clock };
    return { store, value, scope, context, sendProtected, options, outbox: createDirectFileOutbox(options), advance: time => { clock = time; } };
}
describe('metadata-only protected control publication', () => {
    it('allows a verified history-only lease without allocating a source slot and still requires exact authorization', async () => {
        const h = await fixture({ retain: false }), report = control(h.value, 'lease', { available: true, leaseUntil: now + 60000 });
        const verifyLeaseSource = vi.fn(async () => true);
        const publisher = createDirectFileOutbox({ ...h.options, authorize: () => true, verifyLeaseSource });
        expect((await publisher.publish(report)).ok).toBe(true); expect(verifyLeaseSource).toHaveBeenCalledOnce();
        expect(await h.store.source(h.scope, h.value.transferId)).toBe(null);
        const refused = createDirectFileOutbox({ ...h.options, verifyLeaseSource });
        expect((await refused.publish({ ...report, eventId: uuid(90) })).reason).toBe('not_authorized');
        expect(verifyLeaseSource).toHaveBeenCalledOnce();
    });
    it('refuses a positive lease when its source verification fails before persistence or transport', async () => {
        const h = await fixture(), report = control(h.value, 'lease', { available: true, leaseUntil: now + 60000 });
        const publisher = createDirectFileOutbox({ ...h.options, authorize: () => true, verifyLeaseSource: async () => false });
        expect((await publisher.publish(report)).reason).toBe('source_unavailable'); expect(h.sendProtected).not.toHaveBeenCalled();
        expect(await h.store.control(h.scope, report.eventId)).toBe(null);
    });
    it('fences a caller view while verifying a source or retaining its typed intent', async () => {
        const h = await fixture(), report = control(h.value, 'lease', { available: true, leaseUntil: now + 60000 }); let active = true;
        const publisher = createDirectFileOutbox({ ...h.options, authorize: () => true,
            verifyLeaseSource: async () => { active = false; return true; } });
        expect((await publisher.publish(report, { current: () => active })).reason).toBe('context_changed');
        expect(h.sendProtected).not.toHaveBeenCalled(); expect(await h.store.control(h.scope, report.eventId)).toBe(null);
    });
    it('requires explicit peer protocol support before any offer publication', async () => {
        const h = await fixture(); h.context.peerVersion = undefined;
        expect((await h.outbox.publish(h.value)).ok).toBe(false); expect(h.sendProtected).not.toHaveBeenCalled();
        expect(await h.store.source(h.scope, h.value.transferId)).not.toBe(null);
    });
    it('retains the source and pending control before submitting only its canonical metadata', async () => {
        const h = await fixture();
        h.sendProtected.mockImplementation(async event => {
            expect((await h.store.control(h.scope, event.id)).state).toBe('pending');
            expect(await (await h.store.source(h.scope, h.value.transferId)).blob.text()).toBe('direct bytes stay local');
            expect(event).not.toHaveProperty('blob'); expect(event.text).not.toContain('direct bytes stay local');
            expect(decodeDirectFileControl(event.text, { now })).toEqual(h.value);
            return { accepted: true, id: event.id };
        });
        expect(await h.outbox.publish(h.value)).toEqual({ ok: true, state: 'submitted' });
        expect(h.sendProtected).toHaveBeenCalledTimes(1);
    });
    it('refuses an offer without retained bytes and never attempts an upload fallback', async () => {
        const h = await fixture({ retain: false });
        expect(await h.outbox.publish(h.value)).toMatchObject({ reason: 'source_unavailable' });
        expect(h.sendProtected).not.toHaveBeenCalled(); expect(await h.store.control(h.scope, h.value.eventId)).toBe(null);
    });
    it('rejects payload-bearing offers before persistence or transport', async () => {
        const h = await fixture();
        for (const payload of [new Blob(['private']), new Uint8Array(12), 'private base64 bytes']) {
            expect(await h.outbox.publish({ ...h.value, file: { ...h.value.file, data: payload } })).toMatchObject({ ok: false });
        }
        expect(h.sendProtected).not.toHaveBeenCalled(); expect(await h.store.control(h.scope, h.value.eventId)).toBe(null);
    });
    it('preserves the exact event across refusal and reload and does not send submitted events twice', async () => {
        const h = await fixture(); h.sendProtected.mockResolvedValueOnce({ accepted: false });
        expect((await h.outbox.publish(h.value)).ok).toBe(false);
        const before = await h.store.control(h.scope, h.value.eventId), restored = createDirectFileOutbox(h.options);
        expect(await restored.retry(h.value.eventId)).toEqual({ ok: true, state: 'submitted' });
        expect(h.sendProtected.mock.calls[1][0].text).toBe(before.text);
        expect(h.sendProtected.mock.calls[1][0].id).toBe(h.sendProtected.mock.calls[0][0].id);
        await restored.retry(h.value.eventId); expect(h.sendProtected).toHaveBeenCalledTimes(2);
    });
    it('coalesces concurrent retries but refuses mutation of a running event', async () => {
        const h = await fixture(); let finish;
        h.sendProtected.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const first = h.outbox.publish(h.value), second = h.outbox.publish(h.value);
        expect(second).toBe(first);
        expect(await h.outbox.publish({ ...h.value, file: { ...h.value.file, name: 'different.txt' } })).toMatchObject({ reason: 'event_conflict' });
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        finish({ accepted: true, id: h.value.eventId }); await first;
        expect(h.sendProtected).toHaveBeenCalledTimes(1);
    });
    it('stops a changed epoch even when the host mutates its context object in place', async () => {
        const h = await fixture(), before = h.store.control;
        const store = { ...h.store, control: async (...args) => { const row = await before(...args); h.context.epoch++; return row; } };
        const outbox = createDirectFileOutbox({ ...h.options, store });
        expect(await outbox.publish(h.value)).toMatchObject({ reason: 'context_changed' });
        expect(h.sendProtected).not.toHaveBeenCalled();
    });
    it('cannot publish another conversation, account or device offer', async () => {
        const h = await fixture();
        for (const changed of [{ conversationId: 'a'.repeat(64) }, { to: { ...bob, deviceId: alice.deviceId } }, { from: bob, to: alice }]) {
            expect((await h.outbox.publish({ ...h.value, ...changed })).ok).toBe(false);
        }
        expect(h.sendProtected).not.toHaveBeenCalled();
    });
    it('does not accept a mismatched transport acknowledgement as metadata submission', async () => {
        const h = await fixture(); h.sendProtected.mockResolvedValueOnce({ accepted: true, id: uuid(99) });
        expect(await h.outbox.publish(h.value)).toMatchObject({ reason: 'unconfirmed' });
        expect((await h.store.control(h.scope, h.value.eventId)).state).toBe('pending');
    });
    it('retains a recoverable control when storing submission status fails after transport acceptance', async () => {
        const h = await fixture(); let fail = true;
        const store = { ...h.store, submitted: (...args) => { if (fail) { fail = false; throw Error('quota'); } return h.store.submitted(...args); } };
        const outbox = createDirectFileOutbox({ ...h.options, store });
        expect((await outbox.publish(h.value)).ok).toBe(false);
        expect(await outbox.retry(h.value.eventId)).toEqual({ ok: true, state: 'submitted' });
        expect(h.sendProtected.mock.calls[0][0].text).toBe(h.sendProtected.mock.calls[1][0].text);
    });
    it('cannot publish without local persistence or an explicitly supplied protected route', async () => {
        const h = await fixture();
        const broken = createDirectFileOutbox({ ...h.options, store: { ...h.store, putControl: async () => { throw Error('quota'); } } });
        expect((await broken.publish(h.value)).ok).toBe(false); expect(h.sendProtected).not.toHaveBeenCalled();
        const unavailable = createDirectFileOutbox({ ...h.options, sendProtected: undefined });
        expect(await unavailable.publish(h.value)).toMatchObject({ reason: 'transport_unavailable' });
        expect((await h.store.control(h.scope, h.value.eventId)).state).toBe('pending');
    });
    it('requires session authorization for non-offer control messages', async () => {
        const h = await fixture();
        const message = control(h.value, 'cancel', { reason: 'cancelled' });
        expect(await h.outbox.publish(message)).toMatchObject({ reason: 'not_authorized' }); expect(h.sendProtected).not.toHaveBeenCalled();
        const authorized = createDirectFileOutbox({ ...h.options, authorize: () => true });
        expect((await authorized.publish(message)).ok).toBe(true);
    });
    it('does not publish a control that expires while local persistence is slow', async () => {
        const h = await fixture(), original = h.store.putControl;
        const store = { ...h.store, putControl: async (...args) => { const row = await original(...args); h.advance(h.value.expiresAt); return row; } };
        const outbox = createDirectFileOutbox({ ...h.options, store });
        expect(await outbox.publish(h.value)).toMatchObject({ reason: 'expired' }); expect(h.sendProtected).not.toHaveBeenCalled();
    });
});
