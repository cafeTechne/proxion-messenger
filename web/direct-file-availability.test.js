import { describe, expect, it, vi } from 'vitest';
import { createDirectFileAvailability } from './direct-file-availability.js';
import { encodeDirectFileControl, directFileScope } from './direct-file-protocol.js';
import { alice, bob, now, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';
import { DIRECT_SOURCE_REPORT_LIMIT } from './direct-file-db.js';

async function fixture(self = alice) {
    const value = await offer(), sent = [], source = new Blob(['direct bytes stay local']);
    let clock = now, active = true, allowed = true, bytes = source, id = 100;
    const publish = vi.fn(async (report, options) => { expect(options.current()).toBe(true); sent.push(report); return { ok: true }; });
    const loadSource = vi.fn(async () => bytes), onChange = vi.fn();
    const resolvePeer = vi.fn(async () => ({ version: 1, availabilityVersion: 1, principal: self === alice ? bob : alice }));
    const settings = { offer: value, self, publish, loadSource, resolvePeer, onChange, current: () => active, canPublish: () => allowed, now: () => clock, uuid: () => uuid(id++) };
    return { value, source, sent, publish, loadSource, resolvePeer, onChange, settings, service: createDirectFileAvailability(settings),
        advance: ms => { clock += ms; }, active: value => { active = value; }, allow: value => { allowed = value; }, sourceCopy: value => { bytes = value; } };
}
const lease = (value, overrides = {}) => control(value, 'lease', { available: true, leaseUntil: now + 60000, ...overrides });
function row(report, self, state = 'submitted') {
    return { scope: directFileScope(self, self === alice ? bob : alice), id: report.eventId, kind: report.kind, text: encodeDirectFileControl(report, { now, allowExpired: true }), state };
}
describe('explicit original-sender availability observations', () => {
    it('requires fresh exact-device availability capability before verifying bytes or creating a report', async () => {
        for (const peer of [{ version: 1, principal: bob }, { version: 1, availabilityVersion: 2, principal: bob },
            { version: 1, availabilityVersion: 1, principal: { ...bob, deviceId: alice.deviceId } }, null]) {
            const h = await fixture(); h.resolvePeer.mockResolvedValue(peer);
            expect(await h.service.update()).toMatchObject({ reason: 'availability_unsupported' });
            expect(h.loadSource).not.toHaveBeenCalled(); expect(h.publish).not.toHaveBeenCalled();
            expect(h.service.snapshot().availabilityPending).toBe(false);
        }
    });
    it('bounds original-sender reports across reload without consuming another control or changing the file', async () => {
        const h = await fixture(), reports = Array.from({ length: DIRECT_SOURCE_REPORT_LIMIT }, (_, index) => row(lease(h.value, { eventId: uuid(1000 + index) }), alice));
        h.service.restore({ outgoing: reports }); h.advance(60000);
        expect(h.service.snapshot().availabilityLimited).toBe(true);
        expect(await h.service.update()).toMatchObject({ reason: 'availability_limit' }); expect(h.publish).not.toHaveBeenCalled();
        expect(await h.source.text()).toBe('direct bytes stay local');
    });
    it('verifies exact bytes before issuing a bounded original-offer lease without any byte payload', async () => {
        const h = await fixture(); expect(await h.service.update()).toEqual({ ok: true });
        expect(h.loadSource).toHaveBeenCalledOnce(); expect(h.sent[0]).toMatchObject({ kind: 'lease', available: true, offerEventId: h.value.eventId,
            transferId: h.value.transferId, from: alice, to: bob, createdAt: now, expiresAt: now + 60000, leaseUntil: now + 60000 });
        expect(JSON.stringify(h.sent)).not.toContain('direct bytes stay local');
        expect(h.service.snapshot()).toMatchObject({ sourceStatus: 'available', sourceReportKnown: true, availabilityPending: false });
        expect(h.service.authorizes(h.sent[0])).toBe(true); expect(await h.service.verifySource(h.sent[0])).toBe(true);
        h.sourceCopy(new Blob(['changed source'])); expect(await h.service.verifySource(h.sent[0])).toBe(false);
    });
    it('reports inability to verify a missing or changed copy without cancelling the file or allocating a session', async () => {
        for (const bytes of [null, new Blob(['changed source'])]) {
            const h = await fixture(); h.sourceCopy(bytes); expect(await h.service.update()).toEqual({ ok: true });
            expect(h.sent[0]).toMatchObject({ kind: 'lease', available: false, leaseUntil: now });
            expect(h.service.snapshot().sourceStatus).toBe('unavailable');
        }
    });
    it('coalesces unchanged fresh reports but orders opposite reports monotonically even within one clock tick', async () => {
        const h = await fixture(); await h.service.update(); await h.service.update(); expect(h.publish).toHaveBeenCalledOnce();
        h.sourceCopy(null); await h.service.update(); expect(h.sent).toHaveLength(2); expect(h.sent[1].createdAt).toBe(now + 1);
        expect(h.service.snapshot().sourceStatus).toBe('unavailable');
        const recipient = await fixture(bob); recipient.service.receive(h.sent[1], alice); recipient.service.receive(h.sent[0], alice);
        expect(recipient.service.snapshot().sourceStatus).toBe('unavailable');
    });
    it('turns both positive and negative reports into unknown on expiry and emits no periodic publications', async () => {
        for (const available of [true, false]) {
            const h = await fixture(); if (!available) h.sourceCopy(null);
            await h.service.update(); const before = h.onChange.mock.calls.length; h.advance(60000); h.service.tick();
            expect(h.service.snapshot()).toMatchObject({ sourceStatus: 'unknown', sourceReportKnown: true, sourceReportUntil: 0 });
            expect(h.onChange.mock.calls.length).toBe(before + 1); h.service.tick(); expect(h.onChange.mock.calls.length).toBe(before + 1);
            expect(h.publish).toHaveBeenCalledOnce();
        }
    });
    it('restores only authenticated incoming reports and consumes stale replay without regressing a newer observation', async () => {
        const h = await fixture(bob), positive = lease(h.value), negative = lease(h.value, { available: false, leaseUntil: now + 1, eventId: uuid(9), createdAt: now + 1 });
        h.service.restore({ incoming: [row(positive, bob, 'pending'), row(negative, bob, 'applied')] });
        expect(h.service.snapshot().sourceStatus).toBe('unavailable'); expect(h.service.receive(positive, alice)).toBe(true);
        expect(h.service.snapshot().sourceStatus).toBe('unavailable');
        h.advance(60000); h.service.tick(); expect(h.service.snapshot().sourceStatus).toBe('unknown');
    });
    it('refuses a different sender/device, recipient, offer, transfer, conversation or expiry binding', async () => {
        const h = await fixture(bob), report = lease(h.value);
        for (const changes of [{ from: bob, to: alice }, { from: { ...alice, deviceId: bob.deviceId } }, { to: { ...bob, deviceId: alice.deviceId } },
            { offerEventId: uuid(6) }, { transferId: uuid(7) }, { conversationId: 'a'.repeat(64) }]) expect(h.service.receive({ ...report, ...changes }, alice)).toBe(false);
        expect(h.service.receive(report, bob)).toBe(false); expect(h.service.snapshot().sourceStatus).toBe('unknown');
        const shorter = await fixture(bob); const module = createDirectFileAvailability({ ...shorter.settings, offer: { ...shorter.value, expiresAt: now + 30000 } });
        expect(module.receive(report, alice)).toBe(false);
    });
    it('never lets recipient custody silently authorize serving or publication', async () => {
        const h = await fixture(bob);
        expect(await h.service.update()).toMatchObject({ ok: false, reason: 'unavailable' }); expect(h.publish).not.toHaveBeenCalled();
        expect(h.service.authorizes(lease(h.value))).toBe(false);
        expect(await h.service.verifySource(lease(h.value))).toBe(false);
        const foreign = await fixture({ ...bob, webId: 'https://pod.example/carol/profile/card#me' });
        expect(foreign.service.receive(lease(foreign.value), alice)).toBe(false);
        expect(await foreign.service.update()).toMatchObject({ ok: false, reason: 'unavailable' });
        expect(foreign.service.snapshot().sourceReportKnown).toBe(false);
    });
    it('keeps pending publication identity through refusal, restore and exact retry', async () => {
        const h = await fixture(); h.publish.mockImplementationOnce(async report => { h.sent.push(report); return { ok: false, reason: 'unconfirmed' }; });
        expect(await h.service.update()).toMatchObject({ reason: 'metadata_unconfirmed' });
        const original = h.sent[0]; expect(h.service.snapshot().availabilityPending).toBe(true);
        const restored = createDirectFileAvailability(h.settings); restored.restore({ outgoing: [row(original, alice, 'pending')] });
        expect(restored.authorizes(original)).toBe(true); expect(await restored.update({ retry: true })).toEqual({ ok: true });
        expect(h.sent[1]).toEqual(original); expect(restored.snapshot().availabilityPending).toBe(false);
    });
    it('keeps expired pending controls untouched and uses a fresh identity for a new explicit report', async () => {
        const h = await fixture(); h.publish.mockImplementationOnce(async report => { h.sent.push(report); return { ok: false }; });
        await h.service.update(); const original = h.sent[0]; h.advance(60000);
        expect(h.service.snapshot().availabilityPending).toBe(false);
        expect(await h.service.update({ retry: true })).toMatchObject({ reason: 'availability_expired' }); expect(h.sent).toHaveLength(1);
        expect(await h.service.update()).toEqual({ ok: true }); expect(h.sent[1].eventId).not.toBe(original.eventId);
        expect(h.sent[0]).toEqual(original);
    });
    it('fences account and view replacement during hashing and during protected publication', async () => {
        const h = await fixture(); let release, active = true;
        h.loadSource.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const checking = h.service.update({ current: () => active }); await vi.waitFor(() => expect(release).toBeTypeOf('function')); active = false; release(h.source);
        expect(await checking).toMatchObject({ reason: 'context_changed' }); expect(h.publish).not.toHaveBeenCalled();
        const other = await fixture(); other.publish.mockImplementationOnce(async () => { other.active(false); return { ok: true }; });
        expect(await other.service.update()).toMatchObject({ reason: 'context_changed' }); expect(other.service.snapshot().sourceStatus).toBe('unknown');
    });
    it('preserves bounded capacity errors and does not claim availability when verification storage fails', async () => {
        const h = await fixture(); h.loadSource.mockRejectedValueOnce(Error('storage unavailable'));
        expect(await h.service.update()).toMatchObject({ reason: 'storage_failed' }); expect(h.publish).not.toHaveBeenCalled();
        h.publish.mockResolvedValueOnce({ ok: false, reason: 'control_full' });
        expect(await h.service.update()).toMatchObject({ reason: 'control_full' }); expect(h.service.snapshot()).toMatchObject({ sourceStatus: 'unknown', availabilityPending: true });
    });
    it('bounds the report to the original expiry and fences disposal without starting another owner', async () => {
        const h = await fixture(); const module = createDirectFileAvailability({ ...h.settings, offer: { ...h.value, expiresAt: now + 1000 } });
        expect(await module.update()).toEqual({ ok: true }); expect(h.sent[0].expiresAt).toBe(now + 1000);
        module.dispose(); expect(module.authorizes(h.sent[0])).toBe(false); expect(await module.update()).toMatchObject({ ok: false });
        expect(module.snapshot()).toMatchObject({ sourceStatus: 'unknown', sourceReportKnown: false });
    });
});
