import { describe, it, expect } from 'vitest';
import { recoverDirectFileRecord, directFileHistoryMatches } from './direct-file-records.js';
import { encodeDirectFileControl } from './direct-file-protocol.js';
import { alice, bob, now, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';
const row = (value, state = 'submitted') => ({ id: value.eventId, text: encodeDirectFileControl(value, { now }), state });
async function fixture() {
    const value = await offer(), accept = control(value, 'accept', { sessionId: uuid(8) });
    const receipt = control(value, 'receipt', { eventId: uuid(9), sessionId: uuid(8), digest: value.file.digest, size: value.file.size, status: 'committed' });
    const history = { message_id: value.transferId, thread_id: alice.webId, from_webid: alice.webId, e2e: false,
        file: { filename: value.file.name, mime_type: value.file.mime, size: value.file.size, _directHash: value.file.digest, _directKind: 'file' } };
    return { value, accept, receipt, history };
}
describe('direct-file journal presentation', () => {
    it('does not infer delivery from submitted metadata or an accepted session', async () => {
        const h = await fixture();
        const pending = recoverDirectFileRecord(h.value, alice, { outgoing: [row(h.value)], now });
        expect(pending).toMatchObject({ phase: 'waiting-peer', metadataSubmitted: true, delivered: false, canAnnounce: false });
        expect(recoverDirectFileRecord(h.value, alice, { incoming: [row(h.accept, 'applied')], now })).toMatchObject({ phase: 'interrupted', delivered: false });
        expect(recoverDirectFileRecord(h.value, bob, { outgoing: [row(h.accept)], now })).toMatchObject({ phase: 'interrupted', canAccept: false });
    });
    it('requires an exact accepted recipient receipt and excludes unfinished ratchet observations', async () => {
        const h = await fixture(), incoming = [row(h.accept, 'applied'), row(h.receipt, 'ready')];
        expect(recoverDirectFileRecord(h.value, alice, { incoming, now })).toMatchObject({ phase: 'delivered', delivered: true, historySaved: false });
        for (const change of [{ digest: 'b'.repeat(64) }, { size: 0 }, { sessionId: uuid(99) }, { offerEventId: uuid(98) }, { from: alice, to: bob }])
            expect(recoverDirectFileRecord(h.value, alice, { incoming: [incoming[0], row({ ...h.receipt, ...change }, 'ready')], now }).delivered).toBe(false);
        expect(recoverDirectFileRecord(h.value, alice, { incoming: [incoming[0], row(h.receipt, 'pending')], now }).delivered).toBe(false);
    });
    it('requires exact local history and retained bytes to restore a received file as saved', async () => {
        const h = await fixture(), options = { outgoing: [row(h.accept)], history: h.history, source: true, now };
        expect(recoverDirectFileRecord(h.value, bob, options)).toMatchObject({ phase: 'saved', received: true, receiptPending: true });
        expect(recoverDirectFileRecord(h.value, bob, { ...options, source: false }).received).toBe(false);
        for (const change of [{ thread_id: bob.webId }, { from_webid: bob.webId }, { e2e: true }, { file: { ...h.history.file, _directHash: 'a'.repeat(64) } }, { file: { ...h.history.file, unavailable: true } }])
            expect(directFileHistoryMatches({ ...h.history, ...change }, h.value, bob)).toBe(false);
        expect(recoverDirectFileRecord(h.value, bob, { ...options, outgoing: [row(h.accept), row(h.receipt)] }).receiptPending).toBe(false);
    });
    it('keeps local cancellation final while already saved recipient bytes remain saved', async () => {
        const h = await fixture(), cancel = control(h.value, 'cancel', { eventId: uuid(20), reason: 'cancelled' });
        const incoming = [row(h.accept, 'applied'), row(h.receipt, 'applied')];
        expect(recoverDirectFileRecord(h.value, alice, { outgoing: [row(cancel, 'pending')], incoming, now }))
            .toMatchObject({ phase: 'cancelled', endPending: true, delivered: false, endEventId: cancel.eventId });
        expect(recoverDirectFileRecord(h.value, bob, { outgoing: [row(h.accept)], incoming: [row(cancel, 'applied')], history: h.history, source: true, now }).phase).toBe('saved');
    });
    it('preserves historical completion after control expiry without allowing a new acceptance', async () => {
        const h = await fixture(), later = now + 8 * 86400000;
        expect(recoverDirectFileRecord(h.value, alice, { incoming: [row(h.accept, 'applied'), row(h.receipt, 'applied')], now: later }).delivered).toBe(true);
        expect(recoverDirectFileRecord(h.value, bob, { now: later })).toMatchObject({ phase: 'expired', canAccept: false });
        expect(recoverDirectFileRecord(h.value, { ...bob, deviceId: alice.deviceId }, { now })).toBe(null);
    });
    it('does not silently choose between conflicting accepted sessions', async () => {
        const h = await fixture();
        const incoming = [row(h.accept, 'applied'), row({ ...h.accept, eventId: uuid(44), sessionId: uuid(45) }, 'applied'), row(h.receipt, 'applied')];
        expect(recoverDirectFileRecord(h.value, alice, { incoming, now })).toMatchObject({ phase: 'interrupted', sessionId: null, delivered: false });
    });
});
