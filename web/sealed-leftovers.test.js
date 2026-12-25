// App Lock sealing of the pod write queue, DM receipts, the GIF tray, direct
// file bytes and account database names: each round trips under the sealer,
// stores nothing readable, refuses while locked, and seals rows from before.
import 'fake-indexeddb/auto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRecordSealer } from './applock-vault.js';

const acct = vi.hoisted(() => ({ id: 'acct-a' }));
vi.mock('./auth.js', () => ({ accountDbName: base => `${base}::${acct.id}` }));
vi.mock('./pod.js', () => ({ podSyncGifFavorite: vi.fn(async () => {}), podSyncRemoveGifFavorite: vi.fn(async () => {}), podReadGifFavorites: vi.fn(async () => []) }));

import { podQueueAdd, podQueueList, podQueueRemove, podQueueCount, podQueueClear, podQueueSetSealer, podQueueReseal } from './podqueue.js';
import { createDmReceiptStore } from './dm-receipts.js';
import { gifSetSealer, gifReseal, gifResealDatabase, saveFavorite, listFavorites, removeFavorite, touchFavorite } from './gifs.js';
import { savedSetSealer, savedResealDatabase, toggleSaved, listSaved } from './saved.js';
import { sendQueueSetSealer, sendQueueResealDatabase, sendQueueSave, sendQueueLoad } from './sendqueue.js';
import { dmHistorySetSealer, dmHistoryResealDatabase, dmHistorySave, dmHistoryLoad } from './dmhistory.js';
import {
    accountDbName, accountScopedName, accountDbReady, setAccountDbSealer, setAccountWebIdSource, resetAccountDbNames,
    migrateAccountDbNames, ACCOUNT_DB_TAGGED,
} from './sealed-store.js';
import { createDirectFileStore } from './direct-file-store.js';
import { DIRECT_FILE_DATABASE, DIRECT_FILE_DB_VERSION, directFileSetSealer, resealDirectFileBytes } from './direct-file-db.js';
import { DIRECT_CHUNK_BYTES, encodeDirectFileChunk } from './direct-file-frames.js';
import { directFileScope, encodeDirectFileControl } from './direct-file-protocol.js';
import { alice, bob, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';

const MARKER = 'leftover-secret-' + Math.random().toString(36).slice(2, 8);
const sealerA = () => createRecordSealer(new Uint8Array(32).fill(0x31));

function openRaw(idb, name) {
    return new Promise((resolve, reject) => { const r = idb.open(name); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}
async function rawAll(idb, name, store) {
    const db = await openRaw(idb, name);
    try {
        if (!db.objectStoreNames.contains(store)) return [];
        return await new Promise((resolve, reject) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    } finally { db.close(); }
}
async function rawPut(idb, name, store, rows, schema) {
    const db = await new Promise((resolve, reject) => {
        const r = idb.open(name, 1);
        r.onupgradeneeded = () => schema(r.result);
        r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
    });
    await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        for (const row of rows) tx.objectStore(store).put(row);
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
    db.close();
}
const deleteDb = (idb, name) => new Promise(resolve => { const r = idb.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
const readable = rows => JSON.stringify(rows);
const bytesText = async value => value instanceof Blob ? await value.text()
    : value instanceof ArrayBuffer || value instanceof Uint8Array ? new TextDecoder('latin1').decode(value) : '';

describe('pod write queue under App Lock', () => {
    beforeEach(async () => { podQueueSetSealer(null, { required: false }); await podQueueClear(); });
    afterEach(() => podQueueSetSealer(null, { required: false }));

    it('round trips sealed and keeps only the id and queue time readable', async () => {
        podQueueSetSealer(await sealerA());
        expect(await podQueueAdd({ message_id: 'm1', room_id: 'room-' + MARKER, msg: { content: MARKER }, queued_at: 5 })).toBe(true);
        const raw = await rawAll(indexedDB, 'proxion-pod-queue', 'writes');
        expect(raw).toHaveLength(1);
        expect(Object.keys(raw[0]).sort()).toEqual(['message_id', 'queued_at', 'sealed']);
        expect(readable(raw)).not.toContain(MARKER);
        const [row] = await podQueueList();
        expect(row).toMatchObject({ message_id: 'm1', room_id: 'room-' + MARKER, msg: { content: MARKER }, queued_at: 5 });
    });

    it('queues and replays nothing while locked, but still removes', async () => {
        podQueueSetSealer(await sealerA());
        await podQueueAdd({ message_id: 'm1', room_id: 'r', msg: { content: MARKER } });
        podQueueSetSealer(null, { required: true });
        expect(await podQueueAdd({ message_id: 'm2', room_id: 'r', msg: { content: MARKER } })).toBe(false);
        expect(await podQueueList()).toEqual([]);
        expect(await podQueueCount()).toBe(1);
        await podQueueRemove('m1');
        expect(await podQueueCount()).toBe(0);
    });

    it('seals rows queued before App Lock at the sweep', async () => {
        await podQueueAdd({ message_id: 'old', room_id: 'r', msg: { content: MARKER }, queued_at: 1 });
        expect(readable(await rawAll(indexedDB, 'proxion-pod-queue', 'writes'))).toContain(MARKER);
        const s = await sealerA();
        await podQueueReseal(s, s);
        expect(readable(await rawAll(indexedDB, 'proxion-pod-queue', 'writes'))).not.toContain(MARKER);
        podQueueSetSealer(s);
        expect((await podQueueList())[0].msg.content).toBe(MARKER);
    });
});

describe('DM receipts under App Lock', () => {
    const scope = JSON.stringify(['gateway', 'https://alice.example/' + MARKER, 'device']);
    const fp = 'a'.repeat(64), url = `https://pod.example/${MARKER}/proxion/dm-inbox/drop`;

    it('round trips every operation sealed, with only tags and flags readable', async () => {
        const idb = new IDBFactory(), store = createDmReceiptStore(idb, { max: 2 });
        store.setSealer(await sealerA());
        const commit = { v: 1, queue_id: 'q', from_webid: 'bob', message_id: 'm', envelope_digest: 'd', receive_id: fp };
        expect(await store.remember(scope, fp, url, commit)).toBe(true);
        expect(await store.remember(scope, 'b'.repeat(64))).toBe(true);
        expect(await store.hasSpace(scope)).toBe(false);
        expect(await store.has(scope, fp)).toBe(true);
        expect(await store.has('other', fp)).toBe(false);
        expect(await store.pending(scope)).toEqual([{ fingerprint: fp, url }]);
        expect(await store.pendingCommits(scope)).toEqual([commit]);
        const raw = await rawAll(idb, 'proxion-dm-receipts-v1', 'receipts');
        expect(raw.every(row => Object.keys(row).sort().join(',') === 'acknowledged,at,key,scope,sealed')).toBe(true);
        expect(readable(raw)).not.toContain(MARKER);
        expect(readable(raw)).not.toContain(fp);
        expect(await store.confirmCommit(scope, fp, { ...commit })).toBe(true);
        expect(await store.hasSpace(scope)).toBe(true);
        expect(await store.remember(scope, 'c'.repeat(64))).toBe(true);   // evicts the acknowledged one
        expect(await store.has(scope, fp)).toBe(false);
        expect(await store.acknowledgeMissing(scope, 'b'.repeat(64), url)).toBe(false);
        await store.acknowledge(scope, 'b'.repeat(64));
        expect((await store.pending(scope)).map(r => r.fingerprint)).toEqual([]);
    });

    it('refuses while locked', async () => {
        const store = createDmReceiptStore(new IDBFactory());
        store.setSealer(null, { required: true });
        await expect(store.remember(scope, fp)).rejects.toThrow('locked');
        await expect(store.has(scope, fp)).rejects.toThrow('locked');
    });

    it('seals receipts stored before App Lock, keeping their state', async () => {
        const idb = new IDBFactory(), store = createDmReceiptStore(idb);
        await store.remember(scope, fp, url);
        await store.remember(scope, 'b'.repeat(64));
        await store.acknowledge(scope, 'b'.repeat(64));
        expect(readable(await rawAll(idb, 'proxion-dm-receipts-v1', 'receipts'))).toContain(MARKER);
        const s = await sealerA();
        await store.reseal(s, s);
        const raw = await rawAll(idb, 'proxion-dm-receipts-v1', 'receipts');
        expect(raw).toHaveLength(2);
        expect(readable(raw)).not.toContain(MARKER);
        store.setSealer(s);
        expect(await store.has(scope, fp)).toBe(true);
        expect(await store.pending(scope)).toEqual([{ fingerprint: fp, url }]);
        expect(await store.has(scope, 'b'.repeat(64))).toBe(true);
        await store.reseal(s, s);   // already sealed: unchanged
        expect(await rawAll(idb, 'proxion-dm-receipts-v1', 'receipts')).toEqual(raw);
    });
});

describe('GIF tray under App Lock', () => {
    beforeEach(() => { acct.id = 'gif-' + crypto.randomUUID(); gifSetSealer(null, { required: false }); });
    afterEach(() => gifSetSealer(null, { required: false }));
    const data_b64 = btoa(MARKER);

    it('round trips sealed, keyed by a tag of the content id', async () => {
        gifSetSealer(await sealerA());
        expect(await saveFavorite({ filename: MARKER + '.gif', mime: 'image/gif', data_b64 })).toBe('saved');
        expect(await saveFavorite({ filename: 'again.gif', mime: 'image/gif', data_b64 })).toBe('exists');
        const [row] = await listFavorites();
        expect(row).toMatchObject({ filename: MARKER + '.gif', data_b64 });
        const raw = await rawAll(indexedDB, `proxion-gif-tray::${acct.id}`, 'favorites');
        expect(Object.keys(raw[0]).sort()).toEqual(['id', 'sealed']);
        expect(raw[0].id).not.toBe(row.id);
        expect(readable(raw)).not.toContain(MARKER);
        expect(readable(raw)).not.toContain(data_b64);
        await touchFavorite(row.id);
        expect((await listFavorites())[0].useCount).toBe(1);
        await removeFavorite(row.id);
        expect(await listFavorites()).toEqual([]);
    });

    it('lists nothing and refuses to save while locked', async () => {
        gifSetSealer(null, { required: true });
        expect(await listFavorites()).toEqual([]);
        await expect(saveFavorite({ filename: 'x.gif', mime: 'image/gif', data_b64 })).rejects.toThrow('locked');
    });

    it('seals favorites starred before App Lock', async () => {
        await saveFavorite({ filename: MARKER + '.gif', mime: 'image/gif', data_b64 });
        const name = `proxion-gif-tray::${acct.id}`;
        expect(readable(await rawAll(indexedDB, name, 'favorites'))).toContain(MARKER);
        const s = await sealerA();
        await gifReseal(s, s);
        expect(readable(await rawAll(indexedDB, name, 'favorites'))).not.toContain(MARKER);
        gifSetSealer(s);
        expect((await listFavorites())[0].filename).toBe(MARKER + '.gif');
    });
});

describe('account database names', () => {
    const webId = 'https://alice.example/profile/card#me';
    let current = webId;
    beforeEach(() => { resetAccountDbNames(); current = webId; setAccountWebIdSource(() => current); });
    afterEach(() => { resetAccountDbNames(); setAccountWebIdSource(() => null); });

    it('names an account database by an HMAC tag, never the WebID', async () => {
        expect(accountDbName('proxion-saved-messages')).toBe('proxion-saved-messages::~pending');
        await setAccountDbSealer(await sealerA());
        const name = accountDbName('proxion-saved-messages');
        expect(name.startsWith('proxion-saved-messages' + ACCOUNT_DB_TAGGED)).toBe(true);
        expect(name).not.toContain('alice');
        current = 'https://bob.example/profile/card#me';
        await accountDbReady();
        expect(accountDbName('proxion-saved-messages')).not.toBe(name);
        current = null;
        expect(accountDbName('proxion-saved-messages')).toBe('proxion-saved-messages');
        current = webId;
        expect(accountScopedName('proxion_web_blocks')).toBe('proxion_web_blocks::' + webId);
        // Locking keeps the names: they only name what is already on disk.
        await setAccountDbSealer(null);
        expect(accountDbName('proxion-saved-messages')).toBe(name);
    });

    it('copies a WebID-named database to its tagged name, then deletes it', async () => {
        const idb = new IDBFactory(), old = 'proxion-dm-history::' + webId, other = 'proxion-dm-history::did:key:zOther';
        const schema = db => { const os = db.createObjectStore('messages', { keyPath: 'message_id' }); os.createIndex('thread', 'thread_id'); };
        await rawPut(idb, old, 'messages', [{ message_id: 'm1', thread_id: 't', content: 'kept' }], schema);
        await rawPut(idb, other, 'messages', [{ message_id: 'm9', thread_id: 't' }], schema);
        await rawPut(idb, 'proxion-pod-queue', 'messages', [{ message_id: 'x' }], schema);   // not an account base
        const s = await sealerA();
        await setAccountDbSealer(s);
        const target = accountDbName('proxion-dm-history');
        // The new database already holds a newer copy of one row.
        await rawPut(idb, target, 'messages', [{ message_id: 'm1', thread_id: 't', content: 'newer' }], schema);
        expect(await migrateAccountDbNames({ bases: ['proxion-dm-history', 'proxion-saved-messages'], idb, sealer: s })).toBe(true);
        const names = (await idb.databases()).map(d => d.name);
        expect(names.some(n => n.includes('alice') || n.includes('zOther'))).toBe(false);
        expect(names).toContain('proxion-pod-queue');
        expect(await rawAll(idb, target, 'messages')).toEqual([{ message_id: 'm1', thread_id: 't', content: 'newer' }]);
        const db = await openRaw(idb, target);
        expect(Array.from(db.transaction('messages').objectStore('messages').indexNames)).toEqual(['thread']);
        db.close();
        const otherTagged = names.find(n => n.startsWith('proxion-dm-history' + ACCOUNT_DB_TAGGED) && n !== target);
        expect(await rawAll(idb, otherTagged, 'messages')).toEqual([{ message_id: 'm9', thread_id: 't' }]);
        // Nothing left: a second run changes nothing.
        expect(await migrateAccountDbNames({ bases: ['proxion-dm-history'], idb, sealer: s })).toBe(true);
        for (const n of [target, otherTagged, 'proxion-pod-queue']) await deleteDb(idb, n);
    });

    it('does nothing without the sealer', async () => {
        const idb = new IDBFactory();
        await rawPut(idb, 'proxion-saved-messages::' + webId, 'saved', [{ id: 'a' }], db => db.createObjectStore('saved', { keyPath: 'id' }));
        expect(await migrateAccountDbNames({ bases: ['proxion-saved-messages'], idb, sealer: null })).toBe(false);
        expect((await idb.databases()).map(d => d.name)).toEqual(['proxion-saved-messages::' + webId]);
    });
});

describe('direct file bytes under App Lock', () => {
    afterEach(() => directFileSetSealer(null, { required: false }));
    const hash = async bytes => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');

    async function receiving(size = DIRECT_CHUNK_BYTES + 3) {
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange });
        const bytes = new TextEncoder().encode(MARKER.repeat(Math.ceil(size / MARKER.length))).slice(0, size);
        const value = await offer(); value.file = { ...value.file, size, digest: await hash(bytes) };
        const accept = control(value, 'accept', { sessionId: uuid(44) });
        const row = await store.receiveControl(encodeDirectFileControl(value), { self: bob, authenticatedFrom: value.from, receiveId: 'a'.repeat(64) });
        await store.ready(row.scope, row.id);
        await store.checkpoints.begin({ offer: value, self: bob, accept });
        const frames = [];
        for (let offset = 0, i = 0; offset < size; offset += DIRECT_CHUNK_BYTES, i++) frames.push(encodeDirectFileChunk(i, bytes.subarray(offset, offset + DIRECT_CHUNK_BYTES)));
        const append = frame => store.checkpoints.append({ offer: value, self: bob, sessionId: accept.sessionId, frame });
        return { dbApi, store, bytes, value, frames, append, load: () => store.checkpoints.load({ offer: value, self: bob }) };
    }
    const rawChunks = async dbApi => {
        const db = await new Promise((resolve, reject) => { const r = dbApi.open(DIRECT_FILE_DATABASE, DIRECT_FILE_DB_VERSION); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        try { return await new Promise(resolve => { const r = db.transaction('checkpoint_chunks').objectStore('checkpoint_chunks').getAll(); r.onsuccess = () => resolve(r.result); }); } finally { db.close(); }
    };

    it('stores received chunks sealed and reads them back', async () => {
        directFileSetSealer(await sealerA());
        const h = await receiving();
        await h.append(h.frames[0]);
        await h.append(h.frames[0]);   // a replay of the same chunk is accepted
        const raw = await rawChunks(h.dbApi);
        expect(raw).toHaveLength(1);
        expect(raw[0].bytes).toBeInstanceOf(Uint8Array);
        expect(await bytesText(raw[0].bytes)).not.toContain(MARKER);
        expect(raw[0].digest).not.toBe(await hash(h.bytes.subarray(0, DIRECT_CHUNK_BYTES)));
        const saved = await h.load();
        expect(new Uint8Array(await saved.blob.arrayBuffer())).toEqual(h.bytes.slice(0, DIRECT_CHUNK_BYTES));
        directFileSetSealer(null, { required: true });
        await expect(h.load()).rejects.toThrow('locked');
    });

    it('seals chunks received before App Lock', async () => {
        const h = await receiving();
        await h.append(h.frames[0]);
        expect(await bytesText((await rawChunks(h.dbApi))[0].bytes)).toContain(MARKER);
        const s = await sealerA();
        expect(await resealDirectFileBytes(h.dbApi, s)).toBe(true);
        expect(await bytesText((await rawChunks(h.dbApi))[0].bytes)).not.toContain(MARKER);
        directFileSetSealer(s);
        await h.append(h.frames[1]);
        const saved = await h.load();
        expect(saved.complete).toBe(false);
        expect(new Uint8Array(await saved.blob.arrayBuffer())).toEqual(h.bytes);
    });

    it('stores an outgoing source sealed, and seals one kept from before', async () => {
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange });
        const value = await offer(), bytes = new TextEncoder().encode(MARKER);
        value.file = { ...value.file, size: bytes.length, digest: await hash(bytes) };
        const scope = directFileScope(alice, bob), raw = async () => {
            const db = await new Promise(resolve => { const r = dbApi.open(DIRECT_FILE_DATABASE, DIRECT_FILE_DB_VERSION); r.onsuccess = () => resolve(r.result); });
            try { return await new Promise(resolve => { const r = db.transaction('sources').objectStore('sources').getAll(); r.onsuccess = () => resolve(r.result); }); } finally { db.close(); }
        };
        await store.retainSource(scope, value.transferId, value.file, new Blob([bytes]));
        expect((await raw())[0].blob).toBeInstanceOf(Blob);
        const s = await sealerA();
        await resealDirectFileBytes(dbApi, s);
        const [row] = await raw();
        expect(row.blob).toBeUndefined();
        expect(await bytesText(row.sealedBlob)).not.toContain(MARKER);
        directFileSetSealer(s);
        expect(await (await store.source(scope, value.transferId)).blob.text()).toBe(MARKER);
        await store.removeSource(scope, value.transferId);
        const kept = await store.retainSource(scope, value.transferId, value.file, new Blob([bytes]));
        expect(await kept.blob.text()).toBe(MARKER);
        expect(await bytesText((await raw())[0].sealedBlob)).not.toContain(MARKER);
    });
});

describe("another account's databases", () => {
    afterEach(() => {
        for (const set of [savedSetSealer, sendQueueSetSealer, dmHistorySetSealer, gifSetSealer]) set(null, { required: false });
    });

    it('are sealed by name while a different account is signed in', async () => {
        const other = 'other-' + crypto.randomUUID();
        acct.id = other;
        await toggleSaved({ id: 's1', thread_id: 't', content: MARKER });
        await sendQueueSave({ key: 'q1', owner: 'o', payload: { content: MARKER }, queued_at: 1 });
        await dmHistorySave({ message_id: 'd1', thread_id: 't', from_webid: 'did:key:a', content: MARKER, timestamp: new Date().toISOString() });
        await saveFavorite({ filename: MARKER + '.gif', mime: 'image/gif', data_b64: btoa('x') });
        const names = { saved: `proxion-saved-messages::${other}`, queue: `proxion-send-queue::${other}`, dm: `proxion-dm-history::${other}`, gif: `proxion-gif-tray::${other}` };
        const s = await sealerA();
        acct.id = 'signed-in-' + crypto.randomUUID();
        await savedResealDatabase(names.saved, s, s);
        await sendQueueResealDatabase(names.queue, s, s);
        await dmHistoryResealDatabase(names.dm, s, s);
        await gifResealDatabase(names.gif, s, s);
        for (const [name, store] of [[names.saved, 'saved'], [names.queue, 'frames'], [names.dm, 'messages'], [names.gif, 'favorites']]) {
            const rows = await rawAll(indexedDB, name, store);
            expect(rows.length).toBe(1);
            expect(readable(rows)).not.toContain(MARKER);
        }
        // That account reads them back when it signs in again.
        acct.id = other;
        for (const set of [savedSetSealer, sendQueueSetSealer, dmHistorySetSealer, gifSetSealer]) set(s);
        expect((await listSaved()).map(r => r.content)).toEqual([MARKER]);
        expect((await sendQueueLoad()).map(r => r.payload.content)).toEqual([MARKER]);
        expect((await dmHistoryLoad('t')).map(r => r.content)).toEqual([MARKER]);
        expect((await listFavorites()).map(r => r.filename)).toEqual([MARKER + '.gif']);
    });

    it('leaves a database without the store alone', async () => {
        await rawPut(indexedDB, 'proxion-saved-messages::empty', 'other', [{ id: 'x' }], db => db.createObjectStore('other', { keyPath: 'id' }));
        const s = await sealerA();
        expect(await savedResealDatabase('proxion-saved-messages::empty', s, s)).toBe(true);
    });
});
