import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createDirectFileStore } from './direct-file-store.js';
import { directFileTransaction } from './direct-file-db.js';
import { DIRECT_ARCHIVE_LIMIT, DIRECT_REPLAY_LIMIT, directJournalKey, directJournalOwner } from './direct-file-journal.js';
import { directFileScope, encodeDirectFileControl } from './direct-file-protocol.js';
import { alice, bob, now, uuid, offer, control, sdp } from './scripts/direct-file-fixtures.mjs';

const scope = directFileScope(alice, bob), otherScope = directFileScope(bob, alice);
async function fixture(self = alice) {
    const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange }), value = await offer();
    async function retain(event, state) {
        const own = event.from.webId === self.webId, text = encodeDirectFileControl(event, { now, allowExpired: true });
        const localScope = directFileScope(self, own ? event.to : event.from);
        if (own) { await store.putControl(localScope, text); if (state !== 'pending') await store.submitted(localScope, event.eventId); }
        else {
            await store.receiveControl(text, { self, authenticatedFrom: event.from, receiveId: 'a'.repeat(64), allowExpired: true });
            if (state !== 'pending') await store.ready(localScope, event.eventId);
            if (!state || state === 'applied') await store.applied(localScope, event.eventId);
        }
        return text;
    }
    async function ended(base = value) {
        await retain(base); await retain(control(base, 'cancel', { eventId: uuid(4), reason: 'cancelled' }));
    }
    const signal = (id = 5, base = value) => control(base, 'signal', { eventId: uuid(id), sessionId: uuid(44), signal: { kind: 'description', type: 'offer', sdp } });
    const compact = options => store.journal.compact(self, self.webId === alice.webId ? bob.webId : alice.webId, { now, ...options });
    return { dbApi, store, value, retain, ended, signal, compact };
}

describe('settled direct-file journal retirement', () => {
    it('reclaims a full outgoing journal atomically while preserving sources and immutable completion anchors', async () => {
        const h = await fixture(); await h.ended();
        await h.store.retainSource(scope, h.value.transferId, h.value.file, new Blob(['direct bytes stay local']));
        for (let i = 0; i < 126; i++) await h.retain(h.signal(100 + i));
        const next = { ...h.value, eventId: uuid(1000), transferId: uuid(1001) };
        await expect(h.store.putControl(scope, encodeDirectFileControl(next))).rejects.toMatchObject({ code: 'control_full' });
        expect(await h.compact()).toMatchObject({ archived: 1, removed: 128 });
        expect(await h.store.outgoingTo(alice, bob.webId)).toEqual([]);
        const archive = await h.store.journal.lookup(alice, bob.webId, h.value.transferId);
        expect(archive.records.map(row => row.kind).sort()).toEqual(['cancel', 'offer']);
        expect(JSON.stringify(archive)).not.toContain(sdp); expect(archive.offerText).toBe(encodeDirectFileControl(h.value));
        expect(await (await h.store.source(scope, h.value.transferId)).blob.text()).toBe('direct bytes stay local');
        await h.store.putControl(scope, encodeDirectFileControl(next));
        expect(await h.store.journal.usage(alice, bob.webId)).toEqual({ outgoing: 1, incoming: 0, transfers: 2, archived: 1, archiveLimit: 1024 });
        expect(await h.compact()).toMatchObject({ archived: 0, removed: 0 });
    });
    it('consumes authenticated replay without recreating incoming controls or permitting changed anchor IDs', async () => {
        const h = await fixture(bob); await h.ended(); const signal = h.signal(), text = await h.retain(signal);
        expect(await h.compact()).toMatchObject({ archived: 1, removed: 3 });
        for (const event of [h.value, signal, h.signal(6)]) {
            const row = await h.store.receiveControl(encodeDirectFileControl(event), { self: bob, authenticatedFrom: alice, receiveId: 'b'.repeat(64) });
            expect(row).toMatchObject({ state: 'applied', archived: true });
        }
        expect(await h.store.incoming(bob)).toEqual([]);
        for (const event of [{ ...h.value, file: { ...h.value.file, name: 'changed.txt' } }, { ...h.value, transferId: uuid(999) },
            { ...signal, transferId: uuid(999) }, { ...signal, signal: { ...signal.signal, type: 'answer' } }]) {
            await expect(h.store.receiveControl(encodeDirectFileControl(event), { self: bob, authenticatedFrom: alice, receiveId: 'b'.repeat(64) })).rejects.toThrow('identity changed');
        }
        expect(text).toContain('signal'); expect(await h.compact()).toMatchObject({ archived: 0 });
    });
    it('never admits fresh outgoing work or a changed source offer for an archived transfer', async () => {
        const h = await fixture(); await h.ended(); await h.compact();
        await expect(h.store.putControl(scope, encodeDirectFileControl(h.value))).rejects.toThrow('archived');
        await expect(h.store.putControl(scope, encodeDirectFileControl(h.signal()))).rejects.toThrow('archived');
        await expect(h.store.admitOffer(scope, encodeDirectFileControl(h.value), new Blob(['direct bytes stay local']))).rejects.toThrow('archived');
        expect(await h.store.source(scope, h.value.transferId)).toBe(null);
        await expect(h.store.putControl(scope, encodeDirectFileControl({ ...h.value, transferId: uuid(999) }))).rejects.toThrow('identity changed');
    });
    it('retains every pending outgoing, pending incoming and ready incoming owner', async () => {
        for (const [self, state] of [[alice, 'pending'], [bob, 'pending'], [bob, 'ready']]) {
            const h = await fixture(self); await h.ended(); await h.retain(h.signal(), state);
            expect(await h.compact({ now: now + 7200000 })).toMatchObject({ archived: 0, removed: 0 });
            expect(await h.store.journal.lookup(self, self === alice ? bob.webId : alice.webId, h.value.transferId)).toBe(null);
        }
    });
    it('retains an accepted checkpoint even after cancellation or offer expiry', async () => {
        const h = await fixture(bob); await h.retain(h.value);
        const accept = control(h.value, 'accept', { sessionId: uuid(44) });
        await h.store.checkpoints.begin({ offer: h.value, self: bob, accept }); await h.store.submitted(otherScope, accept.eventId);
        await h.retain(control(h.value, 'cancel', { eventId: uuid(4), reason: 'cancelled' }));
        expect(await h.compact({ now: now + 7200000 })).toMatchObject({ archived: 0 });
        expect(await h.store.checkpoints.info({ offer: h.value, self: bob })).toMatchObject({ bytes: 0 });
        expect(await h.store.control(otherScope, accept.eventId)).not.toBe(null);
    });
    it('retains protected crypto preparations and unaccepted live offers while retiring only expired offers', async () => {
        const h = await fixture(); await h.retain(h.value);
        expect(await h.compact()).toMatchObject({ archived: 0 });
        expect(await h.compact({ now: now + 7200000, protectedTransfers: new Set([directJournalKey(scope, h.value.transferId)]) })).toMatchObject({ archived: 0 });
        expect(await h.compact({ now: now + 7200000 })).toMatchObject({ archived: 1, removed: 1 });
    });
    it('requires an exact acceptance and matching receipt before treating an unexpired transfer as settled', async () => {
        const h = await fixture(); await h.retain(h.value);
        const receipt = control(h.value, 'receipt', { eventId: uuid(6), sessionId: uuid(44), status: 'committed', size: h.value.file.size, digest: h.value.file.digest });
        await h.retain(receipt); expect(await h.compact()).toMatchObject({ archived: 0 });
        await h.retain(control(h.value, 'accept', { sessionId: uuid(45) })); expect(await h.compact()).toMatchObject({ archived: 0 });
        const other = await fixture(); await other.retain(other.value); await other.retain(control(other.value, 'accept', { sessionId: uuid(44) })); await other.retain(receipt);
        expect(await other.compact()).toMatchObject({ archived: 1 });
        expect((await other.store.journal.lookup(alice, bob.webId, other.value.transferId)).records).toHaveLength(3);
    });
    it('rechecks newly admitted pending controls after asynchronous fingerprinting', async () => {
        const h = await fixture(); await h.ended(); await h.retain(h.signal());
        const digest = crypto.subtle.digest.bind(crypto.subtle); let injected = false;
        const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
            if (!injected) { injected = true; await h.retain(h.signal(8), 'pending'); }
            return digest(...args);
        });
        try { expect(await h.compact()).toMatchObject({ archived: 0, removed: 0 }); } finally { spy.mockRestore(); }
        expect((await h.store.outgoingTo(alice, bob.webId))).toHaveLength(4);
    });
    it('fences a changed account before the deletion transaction', async () => {
        const h = await fixture(); await h.ended(); await h.retain(h.signal()); let active = true;
        const digest = crypto.subtle.digest.bind(crypto.subtle), spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => { active = false; return digest(...args); });
        try { await expect(h.compact({ current: () => active })).rejects.toThrow('context changed'); } finally { spy.mockRestore(); }
        expect(await h.store.control(scope, h.value.eventId)).not.toBe(null); expect(await h.store.journal.recent(alice, bob.webId)).toEqual([]);
    });
    it('rolls back all retirement writes if summary admission fails', async () => {
        const h = await fixture(); await h.ended(); await h.retain(h.signal());
        const second = { ...h.value, eventId: uuid(90), transferId: uuid(91) };
        await h.retain(second); await h.retain(control(second, 'cancel', { eventId: uuid(92), reason: 'cancelled' }));
        const { IDBObjectStore } = await import('fake-indexeddb'), original = IDBObjectStore.prototype.add;
        let writes = 0;
        const spy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (...args) { if (this.name === 'archives' && ++writes === 2) throw Error('quota'); return original.apply(this, args); });
        try { await expect(h.compact()).rejects.toThrow('quota'); } finally { spy.mockRestore(); }
        expect(writes).toBe(2); expect(await h.store.outgoingTo(alice, bob.webId)).toHaveLength(5); expect(await h.store.journal.recent(alice, bob.webId)).toEqual([]);
    });
    it('refuses archive or live-fingerprint capacity without evicting metadata', async () => {
        for (const table of ['archives', 'replays']) {
            const h = await fixture(); await h.ended(); await h.retain(h.signal());
            await directFileTransaction(h.dbApi, table, 'readwrite', (store, done) => {
                const limit = table === 'archives' ? DIRECT_ARCHIVE_LIMIT : DIRECT_REPLAY_LIMIT;
                for (let i = 0; i < limit; i++) store.put({ key: String(i), owner: directJournalOwner(alice), expiresAt: now + 60000 }); done(true);
            });
            await expect(h.compact()).rejects.toMatchObject({ code: 'archive_full' });
            expect(await h.store.outgoingTo(alice, bob.webId)).toHaveLength(3);
        }
    });
    it('prunes aged transient fingerprints while keeping permanent anchors and closed-transfer suppression', async () => {
        const h = await fixture(bob); await h.ended(); await h.retain(h.signal()); await h.compact();
        await h.compact({ now: now + 120001 });
        const fingerprints = await directFileTransaction(h.dbApi, 'replays', 'readonly', (store, done) => { const request = store.getAll(); request.onsuccess = () => done(request.result); });
        expect(fingerprints).toEqual([]);
        expect((await h.store.receiveControl(encodeDirectFileControl(h.signal()), { self: bob, authenticatedFrom: alice, receiveId: 'c'.repeat(64) })).archived).toBe(true);
        expect((await h.store.journal.lookup(bob, alice.webId, h.value.transferId)).records).toHaveLength(2);
    });
    it('keeps account, device and contact boundaries in retirement, recent cards and lookup', async () => {
        const h = await fixture(); await h.ended();
        const rotated = { ...alice, deviceId: bob.deviceId };
        const second = await offer({ eventId: uuid(99), transferId: uuid(100), from: rotated });
        const rotatedScope = directFileScope(rotated, bob);
        for (const event of [second, control(second, 'cancel', { from: rotated, eventId: uuid(101), reason: 'cancelled' })]) {
            await h.store.putControl(rotatedScope, encodeDirectFileControl(event)); await h.store.submitted(rotatedScope, event.eventId);
        }
        await h.compact();
        expect(await h.store.outgoingTo(rotated, bob.webId)).toHaveLength(2);
        expect(await h.store.journal.recent(rotated, bob.webId)).toEqual([]); expect(await h.store.journal.recent(alice, alice.webId)).toEqual([]);
        expect(await h.store.journal.lookup(rotated, bob.webId, h.value.transferId)).toBe(null);
    });
    it('loads only recent summaries but retains older transfer authority on demand', async () => {
        const h = await fixture();
        for (let i = 0; i < 66; i++) {
            const value = { ...h.value, eventId: uuid(100 + i), transferId: uuid(200 + i) };
            await h.retain(value); await h.retain(control(value, 'cancel', { eventId: uuid(300 + i), reason: 'cancelled' }));
            await h.compact({ now: now + i });
        }
        const recent = await h.store.journal.recent(alice, bob.webId);
        expect(recent).toHaveLength(64); expect(recent[0].transferId).toBe(uuid(265)); expect(recent.at(-1).transferId).toBe(uuid(202));
        expect((await h.store.journal.lookup(alice, bob.webId, uuid(200))).offerText).toContain(uuid(200));
    });
});

describe('self-deleting direct-file metadata', () => {
    it('forgets an archived transfer\'s name and records, and a re-delivered control does not revive it', async () => {
        const h = await fixture(bob); await h.ended();
        expect(await h.compact()).toMatchObject({ archived: 1 });
        expect(await h.store.journal.peers(bob)).toEqual([]);
        expect(await h.store.journal.purge(bob, { cutoff: h.value.createdAt - 1, now })).toEqual({ removed: [], dropped: [] });
        const result = await h.store.journal.purge(bob, { cutoff: h.value.createdAt, now });
        expect(result.removed).toHaveLength(1);
        expect(await h.store.journal.lookup(bob, alice.webId, h.value.transferId)).toBeNull();
        expect(await h.store.journal.recent(bob, alice.webId)).toEqual([]);
        const raw = await directFileTransaction(h.dbApi, ['archives'], 'readonly', (stores, done) => { const r = stores.archives.getAll(); r.onsuccess = () => done(r.result); });
        expect(raw).toHaveLength(1);
        expect(JSON.stringify(raw)).not.toContain(h.value.file.name);
        expect(JSON.stringify(raw)).not.toContain(h.value.file.digest);
        const replay = await h.store.receiveControl(encodeDirectFileControl(h.value), { self: bob, authenticatedFrom: alice, receiveId: 'c'.repeat(64) });
        expect(replay).toMatchObject({ archived: true });
        expect(await h.store.incoming(bob)).toEqual([]);
        await expect(h.store.receiveControl(encodeDirectFileControl({ ...h.value, eventId: uuid(77) }), { self: bob, authenticatedFrom: alice, receiveId: 'c'.repeat(64) })).rejects.toThrow('identity changed');
        // Once the offer would have expired the tombstone goes too.
        await h.store.journal.purge(bob, { cutoff: h.value.createdAt, now: h.value.expiresAt });
        const after = await directFileTransaction(h.dbApi, ['archives'], 'readonly', (stores, done) => { const r = stores.archives.getAll(); r.onsuccess = () => done(r.result); });
        expect(after).toEqual([]);
    });
    it('lists contacts that still have live journal rows', async () => {
        const h = await fixture(bob); await h.retain(h.value);
        expect(await h.store.journal.peers(bob)).toEqual([alice.webId]);
    });
});
