import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createDirectFileStore } from './direct-file-store.js';
import { DIRECT_CHECKPOINT_OWNER_LIMIT, DIRECT_CHECKPOINT_SCOPE_LIMIT } from './direct-file-checkpoints.js';
import { DIRECT_FILE_DATABASE, DIRECT_FILE_DB_VERSION, DIRECT_CONTROL_LIMIT } from './direct-file-db.js';
import { DIRECT_CHUNK_BYTES, encodeDirectFileChunk, encodeDirectFileEnd } from './direct-file-frames.js';
import { directFileConversation, directFileScope, encodeDirectFileControl } from './direct-file-protocol.js';
import { resetLocalData } from './local-data.js';
import { alice, bob, now, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';

const hash = async bytes => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
async function fixture(size = DIRECT_CHUNK_BYTES + 3) {
    const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange }), bytes = new Uint8Array(size).fill(97);
    const value = await offer(); value.file = { ...value.file, size, digest: await hash(bytes) };
    const accept = control(value, 'accept', { sessionId: uuid(44) }), base = { offer: value, self: bob }, scope = directFileScope(bob, alice);
    const opts = { ...base, sessionId: accept.sessionId }, frames = [];
    for (let offset = 0, i = 0; offset < size; offset += DIRECT_CHUNK_BYTES, i++) frames.push(encodeDirectFileChunk(i, bytes.subarray(offset, offset + DIRECT_CHUNK_BYTES)));
    async function seed(v = value, ready = true) {
        const row = await store.receiveControl(encodeDirectFileControl(v), { self: bob, authenticatedFrom: v.from, receiveId: 'a'.repeat(64) });
        if (ready) await store.ready(row.scope, row.id); return row;
    }
    const begin = () => store.checkpoints.begin({ ...base, accept });
    const append = frame => store.checkpoints.append({ ...opts, frame });
    const finish = () => store.checkpoints.finish({ ...opts, end: encodeDirectFileEnd(value, accept.sessionId) });
    return { dbApi, store, bytes, value, accept, base, opts, scope, frames, seed, begin, append, finish };
}
async function mutate(dbApi, name, work) {
    const db = await new Promise((resolve, reject) => { const r = dbApi.open(DIRECT_FILE_DATABASE, DIRECT_FILE_DB_VERSION); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    try { return await new Promise((resolve, reject) => {
        const tx = db.transaction(name, 'readwrite'); work(tx.objectStore(name)); tx.oncomplete = resolve; tx.onabort = tx.onerror = () => reject(tx.error);
    }); } finally { db.close(); }
}
describe('durable received-file checkpoints', () => {
    it('adds the checkpoint schema to version 2 without changing sources, controls or authenticated inbox rows', async () => {
        const h = await fixture(), text = encodeDirectFileControl(h.value), acceptText = encodeDirectFileControl(h.accept);
        const db = await new Promise(resolve => {
            const request = h.dbApi.open(DIRECT_FILE_DATABASE, 2);
            request.onupgradeneeded = () => {
                for (const name of ['sources', 'controls']) request.result.createObjectStore(name, { keyPath: 'key' }).createIndex('scope', 'scope');
                const inbox = request.result.createObjectStore('inbox', { keyPath: 'key' }); inbox.createIndex('scope', 'scope'); inbox.createIndex('owner', 'owner');
            }; request.onsuccess = () => resolve(request.result);
        });
        await new Promise(resolve => {
            const tx = db.transaction(['sources', 'controls', 'inbox'], 'readwrite');
            tx.objectStore('sources').put({ key: JSON.stringify([h.scope, h.value.transferId]), scope: h.scope, id: h.value.transferId, file: h.value.file, blob: new Blob([h.bytes]) });
            tx.objectStore('controls').put({ key: JSON.stringify([h.scope, h.accept.eventId]), scope: h.scope, id: h.accept.eventId, transferId: h.value.transferId, kind: 'accept', state: 'submitted', text: acceptText });
            tx.objectStore('inbox').put({ key: JSON.stringify([h.scope, h.value.eventId]), scope: h.scope, owner: JSON.stringify(['proxion-direct-file-inbox-v1', bob.webId, bob.deviceId]), id: h.value.eventId, state: 'ready', text });
            tx.oncomplete = resolve;
        }); db.close();
        await h.begin(); expect((await h.store.control(h.scope, h.accept.eventId)).state).toBe('submitted');
        expect((await h.store.incoming(bob))[0]).toMatchObject({ state: 'ready', text });
        expect(await (await h.store.source(h.scope, h.value.transferId)).blob.arrayBuffer()).toEqual(h.bytes.buffer);
        expect(await h.store.checkpoints.info(h.base)).toMatchObject({ bytes: 0, sessionId: h.accept.sessionId });
    });
    it('retains a consistent prefix across store recreation without making it a saved file', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); await h.append(h.frames[0]);
        const restored = createDirectFileStore({ dbApi: h.dbApi, keyRange: IDBKeyRange }), saved = await restored.checkpoints.load(h.base);
        expect(saved).toMatchObject({ bytes: DIRECT_CHUNK_BYTES, chunks: 1, complete: false, sessionId: h.accept.sessionId });
        expect(saved.prefixDigest).toBe(await hash(h.bytes.subarray(0, DIRECT_CHUNK_BYTES)));
        expect(await saved.blob.arrayBuffer()).toEqual(h.bytes.slice(0, DIRECT_CHUNK_BYTES).buffer);
        expect(await restored.source(h.scope, h.value.transferId)).toBe(null);
        expect((await restored.outgoingTo(bob, alice.webId)).map(row => row.kind)).toEqual(['accept']);
    });
    it('requires the exact end and full digest before a complete checkpoint can be recovered', async () => {
        const h = await fixture(); await h.seed(); await h.begin();
        for (const frame of h.frames) await h.append(frame);
        expect((await h.store.checkpoints.load(h.base)).complete).toBe(false);
        await expect(h.store.checkpoints.finish({ ...h.opts, end: encodeDirectFileEnd(h.value, uuid(99)) })).rejects.toThrow();
        await h.finish(); const saved = await createDirectFileStore({ dbApi: h.dbApi }).checkpoints.load(h.base);
        expect(saved.complete).toBe(true); expect(saved.prefixDigest).toBe(h.value.file.digest);
        expect(await saved.blob.arrayBuffer()).toEqual(h.bytes.buffer);
        expect((await h.store.outgoingTo(bob, alice.webId)).some(row => row.kind === 'receipt')).toBe(false);
    });
    it('handles an empty file only after its matching end frame', async () => {
        const h = await fixture(0); await h.seed(); await h.begin();
        expect((await h.store.checkpoints.load(h.base)).complete).toBe(false);
        await h.finish(); expect(await h.store.checkpoints.load(h.base)).toMatchObject({ complete: true, bytes: 0, chunks: 0 });
    });
    it('reserves the original acceptance and checkpoint atomically before publication', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); await h.append(h.frames[0]);
        const row = await h.store.control(h.scope, h.accept.eventId); expect(row).toMatchObject({ state: 'pending', text: encodeDirectFileControl(h.accept) });
        await h.store.submitted(h.scope, h.accept.eventId); await h.begin();
        expect((await h.store.control(h.scope, h.accept.eventId)).state).toBe('submitted');
        expect((await h.store.checkpoints.info(h.base)).bytes).toBe(DIRECT_CHUNK_BYTES);
        for (const accept of [{ ...h.accept, sessionId: uuid(50) }, { ...h.accept, eventId: uuid(51) }])
            await expect(h.store.checkpoints.begin({ ...h.base, accept })).rejects.toThrow();
    });
    it('refuses missing or pending incoming offers without storing an accept', async () => {
        const h = await fixture(); await expect(h.begin()).rejects.toThrow(); await h.seed(h.value, false);
        await expect(h.begin()).rejects.toThrow(); expect(await h.store.control(h.scope, h.accept.eventId)).toBe(null);
        expect((await h.store.checkpoints.usage(bob)).count).toBe(0);
    });
    it('binds both principals, devices, conversation, offer event and immutable manifest', async () => {
        const h = await fixture(); await h.seed(); await h.begin();
        for (const self of [alice, { ...bob, deviceId: alice.deviceId }, { ...bob, webId: alice.webId }])
            await expect(h.store.checkpoints.load({ ...h.base, self })).rejects.toThrow();
        for (const changes of [{ eventId: uuid(77) }, { conversationId: 'a'.repeat(64) }, { file: { ...h.value.file, name: 'changed.txt' } }])
            await expect(h.store.checkpoints.load({ ...h.base, offer: { ...h.value, ...changes } })).rejects.toThrow();
        await expect(h.store.checkpoints.append({ ...h.opts, sessionId: uuid(99), frame: h.frames[0] })).rejects.toThrow();
        expect((await h.store.checkpoints.info(h.base)).bytes).toBe(0);
    });
    it('detects lost acceptance authority and does not silently recreate it', async () => {
        const h = await fixture(); await h.seed(); await h.begin();
        await mutate(h.dbApi, 'controls', store => store.delete(JSON.stringify([h.scope, h.accept.eventId])));
        await expect(h.store.checkpoints.load(h.base)).rejects.toThrow('authority'); await expect(h.begin()).rejects.toThrow();
        await expect(h.store.checkpoints.drop(h.opts)).rejects.toThrow('authority'); expect((await h.store.checkpoints.usage(bob)).count).toBe(1);
    });
    it('allows exact chunk replay without double counting but refuses gaps and altered replay', async () => {
        const h = await fixture(); await h.seed(); await h.begin();
        await expect(h.append(h.frames[1])).rejects.toThrow(); await h.append(h.frames[0]); await h.append(h.frames[0]);
        const changed = h.frames[0].slice(0); new Uint8Array(changed)[12] ^= 1;
        await expect(h.append(changed)).rejects.toThrow('replay');
        expect(await h.store.checkpoints.info(h.base)).toMatchObject({ bytes: DIRECT_CHUNK_BYTES, chunks: 1 });
        await expect(h.append(encodeDirectFileChunk(1, new Uint8Array(2)))).rejects.toThrow();
    });
    it('snapshots caller bytes before hashing or writing', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); const frame = h.frames[0].slice(0);
        const pending = h.append(frame); new Uint8Array(frame).fill(0); await pending;
        expect(await (await h.store.checkpoints.load(h.base)).blob.arrayBuffer()).toEqual(h.bytes.slice(0, DIRECT_CHUNK_BYTES).buffer);
    });
    it('rolls back both chunk bytes and progress when their shared transaction aborts', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); const put = IDBObjectStore.prototype.put;
        const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (...args) {
            const request = put.apply(this, args); if (this.name === 'checkpoint_chunks') queueMicrotask(() => this.transaction.abort()); return request;
        });
        try { await expect(h.append(h.frames[0])).rejects.toThrow(); } finally { spy.mockRestore(); }
        expect(await h.store.checkpoints.info(h.base)).toMatchObject({ bytes: 0, chunks: 0 });
        expect((await h.store.checkpoints.load(h.base)).blob.size).toBe(0);
        expect(await h.store.control(h.scope, h.accept.eventId)).not.toBe(null);
    });
    it('never trusts damaged chunk bytes and still permits explicit deletion with intact authority', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); await h.append(h.frames[0]);
        await mutate(h.dbApi, 'checkpoint_chunks', store => { const r = store.openCursor(); r.onsuccess = () => { const row = r.result.value; row.bytes = new Uint8Array(DIRECT_CHUNK_BYTES).buffer; r.result.update(row); }; });
        await expect(h.store.checkpoints.load(h.base)).rejects.toThrow('bytes');
        await h.store.checkpoints.drop(h.opts); expect(await h.store.checkpoints.load(h.base)).toBe(null);
        expect(await h.store.control(h.scope, h.accept.eventId)).not.toBe(null); expect(await h.store.incoming(bob)).toHaveLength(1);
    });
    it('can discard a damaged cursor using the independently retained offer and exact own acceptance', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); await h.append(h.frames[0]);
        await mutate(h.dbApi, 'checkpoints', store => { const r = store.openCursor(); r.onsuccess = () => r.result.update({ ...r.result.value, bytes: -1 }); });
        await expect(h.store.checkpoints.load(h.base)).rejects.toThrow();
        await expect(h.store.checkpoints.drop({ ...h.opts, sessionId: uuid(99) })).rejects.toThrow();
        await h.store.checkpoints.drop(h.opts); expect(await h.store.checkpoints.info(h.base)).toBe(null);
        expect((await h.store.checkpoints.usage(bob)).count).toBe(0); expect(await h.store.control(h.scope, h.accept.eventId)).not.toBe(null);
    });
    it('refuses a complete file whose chunks are internally consistent but do not match the manifest', async () => {
        const h = await fixture(5); await h.seed(); await h.begin(); await h.append(encodeDirectFileChunk(0, new Uint8Array(5).fill(98)));
        await expect(h.finish()).rejects.toThrow('Incomplete'); expect((await h.store.checkpoints.info(h.base)).ended).toBe(false);
    });
    it('reserves the last per-contact slot concurrently without leaking the losing acceptance', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); const values = [];
        for (const i of [1, 2]) { const value = { ...h.value, eventId: uuid(100 + i), transferId: uuid(200 + i) }; await h.seed(value); values.push(value); }
        const results = await Promise.allSettled(values.map((value, i) => h.store.checkpoints.begin({ offer: value, self: bob,
            accept: control(value, 'accept', { eventId: uuid(300 + i), sessionId: uuid(400 + i) }) })));
        expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
        expect(results.find(row => row.status === 'rejected').reason.code).toBe('checkpoint_full');
        for (let i = 0; i < results.length; i++) expect(!!await h.store.control(h.scope, uuid(300 + i))).toBe(results[i].status === 'fulfilled');
        expect((await h.store.checkpoints.usage(bob)).count).toBe(DIRECT_CHECKPOINT_SCOPE_LIMIT);
    });
    it('bounds all contact scopes together per exact account/device without eviction', async () => {
        const h = await fixture();
        for (let i = 0; i <= DIRECT_CHECKPOINT_OWNER_LIMIT; i++) {
            const from = { ...alice, webId: `https://pod.example/contact${i}/profile/card#me` };
            const value = { ...h.value, from, conversationId: await directFileConversation(from, bob), transferId: uuid(200 + i), eventId: uuid(100 + i) };
            await h.seed(value); const pending = h.store.checkpoints.begin({ offer: value, self: bob,
                accept: control(value, 'accept', { to: from, eventId: uuid(300 + i), sessionId: uuid(400 + i) }) });
            if (i < DIRECT_CHECKPOINT_OWNER_LIMIT) await pending; else await expect(pending).rejects.toMatchObject({ code: 'checkpoint_full' });
        }
        expect(await h.store.checkpoints.usage(bob)).toMatchObject({ count: 8, bytes: 0, limit: 8, perScopeLimit: 2 });
        expect((await h.store.checkpoints.usage(alice)).count).toBe(0);
        expect((await h.store.checkpoints.usage({ ...bob, deviceId: alice.deviceId })).count).toBe(0);
    });
    it('does not reserve a checkpoint when the control journal cannot admit its acceptance', async () => {
        const h = await fixture(); await h.seed();
        for (let i = 0; i < DIRECT_CONTROL_LIMIT; i++) await h.store.putControl(h.scope, encodeDirectFileControl(control(h.value, 'cancel', { from: bob, to: alice, eventId: uuid(1000 + i), reason: 'cancelled' })));
        await expect(h.begin()).rejects.toMatchObject({ code: 'control_full' }); expect(await h.store.checkpoints.info(h.base)).toBe(null);
    });
    it('fences asynchronous chunk writes and deletion after the owner changes', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); let current = true;
        const write = h.store.checkpoints.append({ ...h.opts, frame: h.frames[0], current: () => current }); current = false;
        await expect(write).rejects.toThrow(); expect((await h.store.checkpoints.info(h.base)).bytes).toBe(0);
        await expect(h.store.checkpoints.drop({ ...h.opts, current: () => false })).rejects.toThrow();
        await expect(h.store.checkpoints.drop({ ...h.opts, sessionId: uuid(99) })).rejects.toThrow();
        expect(await h.store.checkpoints.info(h.base)).not.toBe(null);
    });
    it('allows inspection and explicit cleanup after expiry, but refuses new acceptance or bytes', async () => {
        const h = await fixture(); const expired = { ...h.value, createdAt: now - 3600001, expiresAt: now - 1 };
        await h.seed(); await h.begin(); await mutate(h.dbApi, 'checkpoints', store => {
            const r = store.openCursor(); r.onsuccess = () => { const row = r.result.value; row.offerText = encodeDirectFileControl(expired, { allowExpired: true }); r.result.update(row); };
        });
        await mutate(h.dbApi, 'inbox', store => { const r = store.openCursor(); r.onsuccess = () => { const row = r.result.value; row.text = encodeDirectFileControl(expired, { allowExpired: true }); r.result.update(row); }; });
        const base = { ...h.base, offer: expired };
        expect((await h.store.checkpoints.load(base)).bytes).toBe(0);
        await expect(h.store.checkpoints.append({ ...h.opts, offer: expired, frame: h.frames[0] })).rejects.toThrow();
        await expect(h.store.checkpoints.begin({ ...base, accept: h.accept })).rejects.toThrow();
        await h.store.checkpoints.drop({ ...h.opts, offer: expired }); expect(await h.store.checkpoints.info(base)).toBe(null);
    });
    it('clears checkpoint bytes on the existing explicit local-data reset', async () => {
        const h = await fixture(); await h.seed(); await h.begin(); await h.append(h.frames[0]);
        const empty = { length: 0, key: () => null }; expect(await resetLocalData({ local: empty, session: empty, databases: h.dbApi })).toBe(true);
        expect(await h.store.checkpoints.info(h.base)).toBe(null); expect((await h.store.checkpoints.usage(bob)).count).toBe(0);
    });
});
