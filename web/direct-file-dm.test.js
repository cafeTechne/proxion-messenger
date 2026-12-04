import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createDirectFileDmTransport } from './direct-file-dm.js';
import { createDirectFileStore } from './direct-file-store.js';
import { createDirectFileOutbox } from './direct-file-outbox.js';
import { dmEnvelopeFingerprint } from './dm-receipts.js';
import { createDirectFileAvailability } from './direct-file-availability.js';
import { directFileScope, encodeDirectFileControl } from './direct-file-protocol.js';
import { alice, bob, now, uuid, offer, control, sdp } from './scripts/direct-file-fixtures.mjs';
import { repairFixture } from './scripts/direct-file-repair-fixtures.mjs';

const clone = value => structuredClone(value), pub = 'A'.repeat(43), peerPub = 'B'.repeat(43);
async function fixture(self = alice) {
    const value = await offer(), text = encodeDirectFileControl(value, { now }), store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
    const disk = new Map(), preparations = new Map(), frames = [], errors = [];
    let epoch = 1, allowed = true, advances = 0, clock = now;
    const e2e = {
        listDmSendJobs: vi.fn(async () => [...disk.values()].map(clone)),
        saveDmSendJob: vi.fn(async (job, current) => { if (!current()) throw Error('stale'); disk.set(job.id, clone(job)); }),
        removeDmSendJob: vi.fn(async (id, current) => { if (!current()) return false; disk.delete(id); return true; }),
        ratchetEncrypt: vi.fn(async (_peer, _text, opts) => {
            if (!preparations.has(opts.sendId)) preparations.set(opts.sendId, { ciphertext: 'cipher-' + (++advances), nonce: 'nonce', msgNum: advances - 1, ratchetPub: 'ratchet', pn: 0 });
            return clone(preparations.get(opts.sendId));
        }),
        finishDmSend: vi.fn(async (_peer, id, current) => { if (!current()) return false; preparations.delete(id); return true; }),
        hasPendingDmSend: vi.fn(async (_peer, id) => preparations.has(id)),
    };
    const getContext = () => ({ ready: true, self, epoch, pub });
    const resolvePeer = vi.fn(async () => ({ version: 1, availabilityVersion: 1, principal: bob, pub: peerPub }));
    const dropDm = vi.fn(async (frame, options) => { expect(options.requireSigned).toBe(true); expect(options.current()).toBe(true); frames.push(clone(frame)); return true; });
    const options = { getContext, resolvePeer, dropDm, e2e, store, now: () => clock, isPeerAllowed: () => allowed, onError: error => errors.push(error) };
    let transport = createDirectFileDmTransport(options);
    const publisher = () => createDirectFileOutbox({ getContext: () => ({ ready: true, self: alice, peer: bob, epoch, peerVersion: 1 }),
        store, now: () => now, sendProtected: request => transport.sendProtected(request) });
    await store.retainSource(directFileScope(alice, bob), value.transferId, value.file, new Blob(['direct bytes stay local']));
    const packet = { text, messageId: value.eventId, authenticatedFrom: alice, receiveId: 'a'.repeat(64), current: () => true };
    return { value, text, store, disk, e2e, frames, options, dropDm, resolvePeer, errors, publisher, packet,
        get transport() { return transport; }, advances: () => advances, epoch: () => { epoch++; }, block: () => { allowed = false; },
        restart: () => { transport.stop(); transport = createDirectFileDmTransport(options); return transport; }, advance: ms => { clock += ms; } };
}
describe('protected direct-file DM publisher', () => {
    it('requires recovery negotiation before encryption and retries the exact frozen recovery envelope after reload', async () => {
        const h = await fixture(), repair = await repairFixture(), value = await repair.request(), text = encodeDirectFileControl(value), scope = directFileScope(alice, bob);
        await h.store.putControl(scope, text);
        const request = { id: value.eventId, transferId: value.transferId, text, self: alice, peer: bob, current: () => true };
        expect((await h.transport.sendProtected(request)).accepted).toBe(false); expect(h.advances()).toBe(0); expect(h.disk.size).toBe(0);
        h.resolvePeer.mockResolvedValue({ version: 1, recoveryVersion: 1, principal: bob, pub: peerPub });
        h.dropDm.mockImplementationOnce(async frame => { h.frames.push(clone(frame)); return false; });
        expect((await h.transport.sendProtected(request)).accepted).toBe(false); expect(h.advances()).toBe(1);
        h.restart(); expect((await h.transport.sendProtected(request)).accepted).toBe(true);
        expect(h.frames[1]).toEqual(h.frames[0]); expect(h.advances()).toBe(1);
    });
    it('refuses source reports to a base-file peer without availability support before advancing encryption', async () => {
        const h = await fixture(), value = control(h.value, 'lease', { available: false, leaseUntil: now });
        const text = encodeDirectFileControl(value), scope = directFileScope(alice, bob); await h.store.putControl(scope, text);
        h.resolvePeer.mockResolvedValue({ version: 1, principal: bob, pub: peerPub });
        expect((await h.transport.sendProtected({ id: value.eventId, transferId: value.transferId, text, self: alice, peer: bob, current: () => true })).accepted).toBe(false);
        expect(h.advances()).toBe(0); expect(h.disk.size).toBe(0);
    });
    it('retains the exact encrypted source report through a lost acknowledgement and reload without advancing keys twice', async () => {
        const h = await fixture(), scope = directFileScope(alice, bob); expect((await h.publisher().publish(h.value)).ok).toBe(true);
        let availability;
        const publisher = createDirectFileOutbox({ store: h.store, now: () => now,
            getContext: () => ({ ...h.options.getContext(), peer: bob, peerVersion: 1 }),
            sendProtected: request => h.transport.sendProtected(request), authorize: value => availability.authorizes(value),
            verifyLeaseSource: (value, context) => availability.verifySource(value, context.current) });
        const make = () => createDirectFileAvailability({ offer: h.value, self: alice, now: () => now, canPublish: () => true,
            resolvePeer: h.resolvePeer,
            loadSource: async ({ current }) => (await h.store.source(scope, h.value.transferId, current))?.blob,
            publish: publisher.publish });
        availability = make(); h.dropDm.mockImplementationOnce(async frame => { h.frames.push(clone(frame)); return false; });
        expect((await availability.update()).reason).toBe('metadata_unconfirmed');
        const report = h.frames[1]; expect(h.disk.size).toBeGreaterThan(0); h.restart(); availability = make();
        availability.restore({ outgoing: await h.store.outgoingTo(alice, bob.webId) });
        expect((await availability.update({ retry: true })).ok).toBe(true); expect(h.frames[2]).toEqual(report); expect(h.advances()).toBe(2);
        await h.transport.sweep(); expect(h.disk.size).toBe(0); expect(JSON.stringify(h.frames)).not.toContain('direct bytes stay local');
    });
    it('preserves a lost-acknowledgement frozen job during retirement, then frees it only after exact retry and typed commit', async () => {
        const h = await fixture(), scope = directFileScope(alice, bob);
        h.dropDm.mockImplementationOnce(async frame => { h.frames.push(clone(frame)); return false; });
        expect((await h.publisher().publish(h.value)).ok).toBe(false);
        const cancel = control(h.value, 'cancel', { eventId: uuid(80), reason: 'cancelled' });
        await h.store.putControl(scope, encodeDirectFileControl(cancel)); await h.store.submitted(scope, cancel.eventId);
        const disk = clone([...h.disk.values()]);
        expect(await h.transport.compact(bob.webId)).toMatchObject({ ok: true, archived: 0 });
        expect([...h.disk.values()]).toEqual(disk); expect(h.advances()).toBe(1);
        h.restart(); expect((await h.publisher().publish(h.value)).ok).toBe(true);
        expect(h.frames[0]).toEqual(h.frames[1]); expect(h.advances()).toBe(1);
        expect(await h.transport.compact(bob.webId)).toMatchObject({ ok: true, archived: 1, removed: 2 });
        expect(h.disk.size).toBe(0); expect(h.e2e.hasPendingDmSend).toHaveBeenCalled();
        expect(await h.store.source(scope, h.value.transferId)).not.toBe(null);
    });
    it('protects an orphan cryptographic preparation by its original scoped send ID', async () => {
        const h = await fixture(), scope = directFileScope(alice, bob);
        for (const event of [h.value, control(h.value, 'cancel', { eventId: uuid(80), reason: 'cancelled' })]) {
            await h.store.putControl(scope, encodeDirectFileControl(event)); await h.store.submitted(scope, event.eventId);
        }
        const sendId = await dmEnvelopeFingerprint({ scope: JSON.stringify(['proxion-direct-file-controls-v1', alice.webId, alice.deviceId]), message_id: h.value.eventId });
        h.e2e.hasPendingDmSend.mockImplementation(async (_peer, id) => id === sendId);
        expect(await h.transport.compact(bob.webId)).toMatchObject({ ok: true, archived: 0 });
        expect(await h.store.control(scope, h.value.eventId)).not.toBe(null);
        h.e2e.hasPendingDmSend.mockResolvedValue(false);
        expect(await h.transport.compact(bob.webId)).toMatchObject({ ok: true, archived: 1 });
    });
    it('holds a peer lease before asynchronous inventory and refuses new encryption or a concurrent cleanup', async () => {
        const h = await fixture(), scope = directFileScope(alice, bob); await h.store.putControl(scope, h.text);
        let release, entered; const begun = new Promise(resolve => { entered = resolve; });
        h.e2e.listDmSendJobs.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]); entered(); }));
        const cleaning = h.transport.compact(bob.webId); await begun;
        const request = { id: h.value.eventId, transferId: h.value.transferId, text: h.text, self: alice, peer: bob, current: () => true };
        expect((await h.transport.sendProtected(request)).accepted).toBe(false); expect(h.advances()).toBe(0);
        expect(await h.transport.compact(bob.webId)).toMatchObject({ ok: false, reason: 'journal_busy' });
        release(); expect(await cleaning).toMatchObject({ ok: true, archived: 0 });
        expect((await h.transport.sendProtected(request)).accepted).toBe(true);
    });
    it('does not acquire maintenance while an exact protected send is running', async () => {
        const h = await fixture(); let release, entered; const begun = new Promise(resolve => { entered = resolve; });
        h.resolvePeer.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ version: 1, principal: bob, pub: peerPub }); entered(); }));
        const sending = h.publisher().publish(h.value); await begun;
        expect(await h.transport.compact(bob.webId)).toMatchObject({ ok: false, reason: 'journal_busy' });
        release(); expect((await sending).ok).toBe(true);
    });
    it('consumes archived authenticated packets through receive recovery without notifying the application', async () => {
        const h = await fixture(bob), cancel = control(h.value, 'cancel', { eventId: uuid(80), reason: 'cancelled' });
        for (const event of [h.value, cancel]) {
            const row = await h.store.receiveControl(encodeDirectFileControl(event), { self: bob, authenticatedFrom: alice, receiveId: 'a'.repeat(64) });
            await h.store.ready(row.scope, row.id); await h.store.applied(row.scope, row.id);
        }
        expect(await h.transport.compact(alice.webId)).toMatchObject({ ok: true, archived: 1 });
        const listener = vi.fn(); h.transport.subscribe(listener);
        expect(await h.transport.persist(h.packet)).toBe(true); expect(await h.transport.ready(h.packet)).toBe(true);
        expect(await h.transport.recovered(h.packet)).toBe(true); expect(listener).not.toHaveBeenCalled();
        expect(await h.transport.pending()).toEqual([]); expect(await h.store.incoming(bob)).toEqual([]);
    });
    it('aborts cleanup on context replacement and releases the old lease', async () => {
        const h = await fixture(); h.e2e.listDmSendJobs.mockImplementationOnce(async () => { h.epoch(); return []; });
        expect(await h.transport.compact(bob.webId)).toMatchObject({ ok: false, reason: 'context_changed' });
        expect(await h.transport.compact(bob.webId)).toMatchObject({ ok: true, archived: 0 });
    });
    it('requires reconnect advertisement before encrypting v2 controls and preserves exact prepared retry across reload', async () => {
        const h = await fixture(), value = control(h.value, 'resume-accept', { v: 2, sessionId: uuid(44), attempt: 1, resumeEventId: uuid(55),
            bytes: 0, prefixDigest: 'a'.repeat(64), expiresAt: now + 120000 });
        const scope = directFileScope(alice, bob), text = encodeDirectFileControl(value); await h.store.putControl(scope, text);
        const request = { id: value.eventId, transferId: value.transferId, text, self: alice, peer: bob, current: () => true };
        expect((await h.transport.sendProtected(request)).accepted).toBe(false); expect(h.advances()).toBe(0);
        h.resolvePeer.mockResolvedValue({ version: 1, resumeVersion: 1, principal: bob, pub: peerPub });
        h.dropDm.mockImplementationOnce(async frame => { h.frames.push(clone(frame)); return false; });
        expect((await h.transport.sendProtected(request)).accepted).toBe(false); h.restart();
        expect((await h.transport.sendProtected(request)).accepted).toBe(true); expect(h.frames[0]).toEqual(h.frames[1]); expect(h.advances()).toBe(1);
    });
    it('persists metadata intent before encryption and retains exact frames until the typed journal commits', async () => {
        const h = await fixture();
        const write = h.store.submitted; let confirmed;
        h.store.submitted = async (...args) => {
            confirmed = clone(h.disk.get(h.value.eventId)); expect(confirmed.peerConfirmed).toBe(true);
            expect(confirmed.record.content).toBe(h.text); return write(...args);
        };
        expect((await h.publisher().publish(h.value)).ok).toBe(true);
        expect(h.frames).toHaveLength(1); expect(h.frames[0].content).toBe('cipher-1');
        expect(JSON.stringify(h.frames)).not.toContain('direct bytes stay local');
        expect(h.frames[0]).toMatchObject({ e2e: true, x25519_pub: pub, from_display_name: '', timestamp: new Date(now).toISOString() });
        await h.transport.sweep(); expect(h.disk.size).toBe(0); expect(h.advances()).toBe(1);
    });
    it('reuses exact ciphertext after a lost pod acknowledgement and reload', async () => {
        const h = await fixture(); h.dropDm.mockImplementationOnce(async frame => { h.frames.push(clone(frame)); return false; });
        expect((await h.publisher().publish(h.value)).ok).toBe(false);
        h.restart(); expect((await h.publisher().publish(h.value)).ok).toBe(true);
        expect(h.frames).toHaveLength(2); expect(h.frames[0]).toEqual(h.frames[1]); expect(h.advances()).toBe(1);
    });
    it('retains confirmed frames after typed acknowledgement storage fails without encrypting or sending again', async () => {
        const h = await fixture(), submitted = h.store.submitted;
        h.store.submitted = vi.fn(async () => { throw Error('quota'); });
        expect((await h.publisher().publish(h.value)).ok).toBe(false); expect(h.disk.get(h.value.eventId).confirmed).toBe(true);
        await h.transport.sweep(); expect(h.disk.size).toBe(1);
        h.store.submitted = submitted; h.restart();
        expect((await h.publisher().publish(h.value)).ok).toBe(true);
        expect(h.dropDm).toHaveBeenCalledTimes(1); expect(h.advances()).toBe(1);
        await h.transport.sweep(); expect(h.disk.size).toBe(0);
        expect((await h.publisher().publish(h.value)).ok).toBe(true); expect(h.advances()).toBe(1);
    });
    it('does not advance keys if intent storage fails and restores a failed prepared-frame write exactly', async () => {
        const h = await fixture(); h.e2e.saveDmSendJob.mockRejectedValueOnce(Error('quota'));
        expect((await h.publisher().publish(h.value)).ok).toBe(false); expect(h.advances()).toBe(0);
        const save = h.e2e.saveDmSendJob.getMockImplementation(); let failed = false;
        h.e2e.saveDmSendJob.mockImplementation(async (job, current) => { if (job.frames && !failed) { failed = true; throw Error('prepared write'); } return save(job, current); });
        expect((await h.publisher().publish(h.value)).ok).toBe(false); expect(h.frames).toHaveLength(0); expect(h.advances()).toBe(1);
        h.restart(); expect((await h.publisher().publish(h.value)).ok).toBe(true); expect(h.frames[0].content).toBe('cipher-1'); expect(h.advances()).toBe(1);
    });
    it('requires the negotiated exact peer device/key and refuses blocked peers without a fallback', async () => {
        for (const change of [{ version: 0 }, { principal: { ...bob, deviceId: alice.deviceId } }, { pub: null }]) {
            const h = await fixture(); h.resolvePeer.mockResolvedValue({ version: 1, principal: bob, pub: peerPub, ...change });
            expect((await h.publisher().publish(h.value)).ok).toBe(false); expect(h.advances()).toBe(0); expect(h.frames).toHaveLength(0);
        }
        const h = await fixture(); h.block(); expect((await h.publisher().publish(h.value)).ok).toBe(false); expect(h.resolvePeer).not.toHaveBeenCalled();
    });
    it('fences a peer lookup when the account generation changes', async () => {
        const h = await fixture(); h.resolvePeer.mockImplementation(async () => { h.epoch(); return { version: 1, principal: bob, pub: peerPub }; });
        expect((await h.publisher().publish(h.value)).ok).toBe(false); expect(h.advances()).toBe(0); expect(h.frames).toHaveLength(0);
    });
    it('refuses changed control IDs, bytes, device claims and missing typed intents', async () => {
        const h = await fixture(), request = { id: h.value.eventId, transferId: h.value.transferId, text: h.text, self: alice, peer: bob, current: () => true };
        for (const change of [{ id: uuid(90) }, { transferId: uuid(91) }, { text: '[proxion-dm-asset]{"data":"file"}' },
            { self: bob }, { peer: alice }, {}, { text: new Blob(['bytes']) }]) {
            expect((await h.transport.sendProtected({ ...request, ...change })).accepted).toBe(false);
        }
        expect(h.advances()).toBe(0); expect(h.frames).toHaveLength(0);
    });
    it('never auto-transmits pending controls when sweeping after reload', async () => {
        const h = await fixture(); h.dropDm.mockResolvedValue(false); await h.publisher().publish(h.value);
        h.restart(); await h.transport.sweep(); expect(h.dropDm).toHaveBeenCalledTimes(1); expect(h.disk.size).toBe(1);
    });
});
describe('authenticated direct-file control inbox', () => {
    it('durably consumes authenticated expired signaling without publishing it to a session or stranding receive recovery', async () => {
        const h = await fixture(bob), value = control(h.value, 'signal', { sessionId: uuid(44), eventId: uuid(99),
            createdAt: now - 120000, expiresAt: now - 1, signal: { kind: 'description', type: 'offer', sdp } });
        const packet = { ...h.packet, text: encodeDirectFileControl(value, { allowExpired: true }), messageId: value.eventId };
        const subscriber = vi.fn(); h.transport.subscribe(subscriber);
        expect(await h.transport.persist(packet)).toBe(true); expect((await h.store.incoming(bob))[0].state).toBe('pending');
        expect(await h.transport.ready(packet)).toBe(true); expect((await h.store.incoming(bob))[0].state).toBe('applied');
        expect(await h.transport.pending()).toEqual([]); expect(subscriber).not.toHaveBeenCalled(); expect(h.advances()).toBe(0);
    });
    it('consumes previously ready signaling that expired while its session owner was offline', async () => {
        const h = await fixture(bob), value = control(h.value, 'signal', { sessionId: uuid(44), eventId: uuid(99), signal: { kind: 'description', type: 'offer', sdp } });
        const packet = { ...h.packet, text: encodeDirectFileControl(value), messageId: value.eventId };
        await h.transport.persist(packet); await h.transport.ready(packet); h.advance(120001); h.restart();
        const handler = vi.fn(async () => true); await h.transport.drain(handler);
        expect(handler).not.toHaveBeenCalled(); expect((await h.store.incoming(bob))[0].state).toBe('applied');
    });
    it('commits incoming metadata before making it ready, and never presents it as ordinary history', async () => {
        const h = await fixture(bob);
        expect(await h.transport.persist(h.packet)).toBe(true); expect(await h.transport.pending()).toEqual([]);
        const subscriber = vi.fn(); h.transport.subscribe(subscriber);
        expect(await h.transport.ready(h.packet)).toBe(true); expect(subscriber).toHaveBeenCalledTimes(1);
        const pending = await h.transport.pending(); expect(pending).toHaveLength(1); expect(pending[0].control.file).toEqual(h.value.file);
        const handler = vi.fn(async (control, principal, current) => { expect(control.eventId).toBe(h.value.eventId); expect(principal).toEqual(alice); expect(current()).toBe(true); return true; });
        await h.transport.drain(handler); expect(handler).toHaveBeenCalledTimes(1); expect(await h.transport.pending()).toEqual([]);
        expect(h.frames).toHaveLength(0); expect(h.advances()).toBe(0);
    });
    it('rejects unbound message IDs, device claims, destinations and conversation identities', async () => {
        const h = await fixture(bob);
        for (const change of [{ messageId: uuid(90) }, { authenticatedFrom: bob }, { authenticatedFrom: { ...alice, deviceId: bob.deviceId } },
            { text: encodeDirectFileControl({ ...h.value, conversationId: 'b'.repeat(64) }, { now }) },
            { text: encodeDirectFileControl({ ...h.value, to: { ...bob, deviceId: alice.deviceId } }, { now }) },
            { receiveId: 'not-a-receipt' }, { text: h.text + ' ' }, { current: () => false }])
            expect(await h.transport.persist({ ...h.packet, ...change })).toBe(false);
        expect(await h.store.incoming(bob)).toEqual([]);
    });
    it('keeps controls recoverable after storage refusal and a failed ready commit', async () => {
        const h = await fixture(bob), receive = h.store.receiveControl, ready = h.store.ready;
        h.store.receiveControl = async () => { throw Error('quota'); }; expect(await h.transport.persist(h.packet)).toBe(false);
        h.store.receiveControl = receive; expect(await h.transport.persist(h.packet)).toBe(true);
        h.store.ready = async () => { throw Error('quota'); }; expect(await h.transport.ready(h.packet)).toBe(false);
        h.store.ready = ready; h.restart(); expect(await h.transport.recovered({ ...h.packet, text: undefined })).toBe(true);
        expect(await h.transport.pending()).toHaveLength(1);
    });
    it('deduplicates received/applied controls across recreation and refuses changed bodies', async () => {
        const h = await fixture(bob); await h.transport.persist(h.packet); await h.transport.ready(h.packet);
        await h.transport.drain(async () => true); h.restart();
        expect(await h.transport.persist(h.packet)).toBe(true); expect(await h.transport.ready(h.packet)).toBe(true); expect(await h.transport.pending()).toEqual([]);
        const changed = encodeDirectFileControl({ ...h.value, file: { ...h.value.file, name: 'renamed.txt' } }, { now });
        expect(await h.transport.persist({ ...h.packet, text: changed })).toBe(false);
    });
    it('retains unhandled events and fences a handler overtaken by account change', async () => {
        const h = await fixture(bob); await h.transport.persist(h.packet); await h.transport.ready(h.packet);
        await h.transport.drain(async () => false); expect(await h.transport.pending()).toHaveLength(1);
        await h.transport.drain(async (_control, _from, current) => { h.epoch(); expect(current()).toBe(false); return true; });
        expect(await h.transport.pending()).toHaveLength(1);
    });
    it('does not make another account/device inbox or a changed-generation arrival ready', async () => {
        const h = await fixture(bob); await h.transport.persist(h.packet);
        expect(await h.store.incoming(alice)).toEqual([]); expect(await h.store.incoming({ ...bob, deviceId: alice.deviceId })).toEqual([]);
        expect(await h.transport.ready({ ...h.packet, current: () => false })).toBe(false);
        expect(await h.transport.recovered({ ...h.packet, text: undefined, receiveId: 'b'.repeat(64) })).toBe(false);
        expect(await h.transport.pending()).toEqual([]);
    });
    it('does not hold ordinary recovered DM cleanup when no device signer was recorded', async () => {
        const h = await fixture(bob);
        expect(await h.transport.recovered({ messageId: 'ordinary', authenticatedFrom: { webId: alice.webId, deviceId: undefined }, current: () => true })).toBe(true);
        expect(await h.transport.recovered({ messageId: uuid(900), authenticatedFrom: alice, current: () => true })).toBe(true);
    });
    it('drains a control that becomes ready while an earlier owner callback is still running', async () => {
        const h = await fixture(bob); let release, entered;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        let count = 0;
        const handler = vi.fn(async () => { if (++count === 1) { entered(); await gate; } return true; });
        h.transport.subscribe(() => h.transport.drain(handler));
        await h.transport.persist(h.packet); await h.transport.ready(h.packet); await started;
        const next = { ...h.value, eventId: uuid(800), transferId: uuid(801) };
        const packet = { ...h.packet, text: encodeDirectFileControl(next, { now }), messageId: next.eventId, receiveId: 'b'.repeat(64) };
        await h.transport.persist(packet); await h.transport.ready(packet); release();
        await h.transport.drain(handler); expect(handler).toHaveBeenCalledTimes(2); expect(await h.transport.pending()).toEqual([]);
    });
});
