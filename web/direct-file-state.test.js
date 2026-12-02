import { describe, it, expect } from 'vitest';
import { createDirectFileState, observeDirectFileControl, observeDirectFileLocal } from './direct-file-state.js';
import { encodeDirectFileControl, decodeDirectFileControl } from './direct-file-protocol.js';
import { alice, bob, now, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';

async function fixture(self = alice) {
    const value = await offer();
    const state = createDirectFileState(value, { self, authenticatedFrom: alice, now });
    const accept = control(value, 'accept', { sessionId: uuid(4) });
    const receipt = control(value, 'receipt', { sessionId: uuid(4), digest: value.file.digest, size: value.file.size, status: 'committed', eventId: uuid(5) });
    return { value, state, accept, receipt,
        peer: (current, event, identity = bob) => observeDirectFileControl(current, event, { authenticatedFrom: identity, now }) };
}
describe('direct file ownership and completion model', () => {
    it('requires authenticated initial offers and an actual participating device', async () => {
        const h = await fixture();
        expect(createDirectFileState(h.value, { self: alice, now })).toBe(null);
        expect(createDirectFileState(h.value, { self: alice, authenticatedFrom: bob, now })).toBe(null);
        expect(createDirectFileState(h.value, { self: { ...alice, deviceId: bob.deviceId }, authenticatedFrom: alice, now })).toBe(null);
    });
    it('does not claim delivery for metadata submission, acceptance, channel open, or full progress', async () => {
        const h = await fixture();
        let state = observeDirectFileLocal(h.state, { type: 'metadata-submitted' });
        state = h.peer(state, h.accept);
        state = observeDirectFileLocal(state, { type: 'channel-open', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'progress', sessionId: uuid(4), bytes: h.value.file.size });
        expect(state).toMatchObject({ metadataSubmitted: true, phase: 'transferring', delivered: false, received: false });
    });
    it('requires the exact authenticated recipient, accepted session, offer, digest and size', async () => {
        const h = await fixture(), state = h.peer(h.state, h.accept);
        const substitutions = [{ sessionId: uuid(44) }, { offerEventId: uuid(45) }, { transferId: uuid(46) },
            { conversationId: 'a'.repeat(64) }, { digest: 'b'.repeat(64) }, { size: h.value.file.size + 1 },
            { from: alice, to: bob }, { from: { ...bob, deviceId: alice.deviceId } }];
        for (const changed of substitutions) expect(h.peer(state, { ...h.receipt, ...changed })).toBe(state);
        expect(h.peer(state, h.receipt, alice)).toBe(state);
        expect(h.peer(state, h.receipt)).toMatchObject({ phase: 'delivered', delivered: true });
    });
    it('will not interpret a receipt before recipient acceptance or revive a cancelled transfer', async () => {
        const h = await fixture(); expect(h.peer(h.state, h.receipt)).toBe(h.state);
        let state = h.peer(h.state, h.accept); state = observeDirectFileLocal(state, { type: 'cancel' });
        expect(h.peer(state, h.receipt)).toBe(state); expect(state.delivered).toBe(false);
    });
    it('preserves accepted identity and deduplication across a serialized restart', async () => {
        const h = await fixture(), accepted = h.peer(h.state, h.accept), restored = JSON.parse(JSON.stringify(accepted));
        expect(h.peer(restored, h.accept)).toBe(restored);
        expect(h.peer(restored, { ...h.accept, eventId: uuid(70), sessionId: uuid(71) })).toBe(restored);
        expect(h.peer(restored, h.receipt).delivered).toBe(true);
    });
    it('distinguishes full receive progress, verification, failed storage, and local commit', async () => {
        const h = await fixture(bob); let state = observeDirectFileLocal(h.state, { type: 'accept', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'channel-open', sessionId: uuid(4) });
        const commit = { type: 'receiver-committed', sessionId: uuid(4), digest: h.value.file.digest, size: h.value.file.size };
        expect(observeDirectFileLocal(state, commit)).toBe(state);
        state = observeDirectFileLocal(state, { type: 'progress', sessionId: uuid(4), bytes: h.value.file.size });
        state = observeDirectFileLocal(state, { type: 'verify', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'storage-failed', sessionId: uuid(4) });
        expect(state).toMatchObject({ phase: 'waiting-storage', received: false });
        expect(observeDirectFileLocal(state, commit)).toBe(state);
        state = observeDirectFileLocal(state, { type: 'verify', sessionId: uuid(4) });
        expect(observeDirectFileLocal(state, { ...commit, digest: 'b'.repeat(64) })).toBe(state);
        state = observeDirectFileLocal(state, commit);
        expect(state).toMatchObject({ phase: 'saved', received: true, delivered: false });
    });
    it('rejects a pod control pretending to be a local storage commit', async () => {
        const h = await fixture(bob);
        expect(decodeDirectFileControl(JSON.stringify({ type: 'receiver-committed', size: h.value.file.size }), { now })).toBe(null);
        expect(() => encodeDirectFileControl({ ...h.value, type: 'receiver-committed' }, { now })).toThrow();
    });
    it('refuses wrong-session, decreasing or overflowing progress', async () => {
        const h = await fixture(bob); let state = observeDirectFileLocal(h.state, { type: 'accept', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'channel-open', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'progress', sessionId: uuid(4), bytes: 10 });
        for (const changed of [{ bytes: 9 }, { bytes: h.value.file.size + 1 }, { bytes: 1.5 }, { bytes: 12, sessionId: uuid(99) }])
            expect(observeDirectFileLocal(state, { type: 'progress', sessionId: uuid(4), ...changed })).toBe(state);
    });
    it('uses source availability as a hint and does not interrupt an active transfer', async () => {
        const h = await fixture(bob), lease = control(h.value, 'lease', { available: false, leaseUntil: now });
        let state = h.peer(h.state, lease, alice); expect(state.phase).toBe('waiting-source');
        state = observeDirectFileLocal(state, { type: 'accept', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'channel-open', sessionId: uuid(4) });
        state = h.peer(state, { ...lease, eventId: uuid(88) }, alice);
        expect(state.phase).toBe('transferring'); expect(state.received).toBe(false);
    });
    it('does not apply expired availability or an unsigned relationship hint', async () => {
        const h = await fixture(bob), lease = control(h.value, 'lease', { available: true, leaseUntil: now + 60000 });
        expect(observeDirectFileControl(h.state, lease, { now, authenticatedFrom: bob })).toBe(h.state);
        expect(observeDirectFileControl(h.state, lease, { now: now + 60000, authenticatedFrom: alice })).toBe(h.state);
    });
    it('does not regress sent bytes to connecting when acceptance is retransmitted with a new event id', async () => {
        const h = await fixture(); let state = h.peer(h.state, h.accept);
        state = observeDirectFileLocal(state, { type: 'channel-open', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'progress', sessionId: uuid(4), bytes: h.value.file.size });
        state = observeDirectFileLocal(state, { type: 'sent', sessionId: uuid(4) });
        state = h.peer(state, { ...h.accept, eventId: uuid(91) });
        expect(state).toMatchObject({ phase: 'awaiting-receipt', bytes: h.value.file.size, delivered: false });
        expect(observeDirectFileLocal(state, { type: 'disconnected', sessionId: uuid(4) })).toMatchObject({ phase: 'awaiting-receipt' });
    });
    it('allows an exact late receipt after connection failure while refusing delayed progress or signals', async () => {
        const h = await fixture(); let state = h.peer(h.state, h.accept);
        state = observeDirectFileLocal(state, { type: 'failure', sessionId: uuid(4), reason: 'connection_failed' });
        expect(state).toMatchObject({ phase: 'failed', delivered: false });
        expect(observeDirectFileLocal(state, { type: 'channel-open', sessionId: uuid(4) })).toBe(state);
        expect(h.peer(state, { ...h.accept, eventId: uuid(92) })).toBe(state);
        const delivered = h.peer(state, h.receipt);
        expect(delivered.phase).toBe('delivered'); expect(delivered.reason).toBeUndefined();
        state = observeDirectFileLocal(state, { type: 'cancel' }); expect(h.peer(state, h.receipt)).toBe(state);
    });
    it('keeps recipient verification and storage recovery independent from connection loss', async () => {
        const h = await fixture(bob); let state = observeDirectFileLocal(h.state, { type: 'accept', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'channel-open', sessionId: uuid(4) });
        state = observeDirectFileLocal(state, { type: 'progress', sessionId: uuid(4), bytes: h.value.file.size });
        state = observeDirectFileLocal(state, { type: 'verify', sessionId: uuid(4) });
        expect(observeDirectFileLocal(state, { type: 'disconnected', sessionId: uuid(4) }).phase).toBe('verifying');
        state = observeDirectFileLocal(state, { type: 'storage-failed', sessionId: uuid(4) });
        expect(observeDirectFileLocal(state, { type: 'disconnected', sessionId: uuid(4) }).phase).toBe('waiting-storage');
    });
});
