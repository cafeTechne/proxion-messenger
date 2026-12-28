import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { createRecordSealer } from './applock-vault.js';
import { createDirectFileStore } from './direct-file-store.js';
import { DIRECT_FILE_DATABASE, directFileSetSealer } from './direct-file-db.js';
import { directFileScope, encodeDirectFileControl } from './direct-file-protocol.js';
import { alice, bob, offer, control, uuid, sdp } from './scripts/direct-file-fixtures.mjs';

afterEach(() => directFileSetSealer(null, { required: false }));
const lock = async () => directFileSetSealer(await createRecordSealer(new Uint8Array(32).fill(5)));

// Everything on disk as text, with byte fields decoded so nothing hides in them.
async function onDisk(dbApi) {
    const db = await new Promise(resolve => { const r = dbApi.open(DIRECT_FILE_DATABASE); r.onsuccess = () => resolve(r.result); });
    const rows = [];
    for (const name of db.objectStoreNames) {
        rows.push(...await new Promise(resolve => { const r = db.transaction(name).objectStore(name).getAll(); r.onsuccess = () => resolve(r.result); }));
    }
    db.close();
    return { rows, text: JSON.stringify(rows, (_k, v) => v instanceof Uint8Array || v instanceof ArrayBuffer ? Buffer.from(v).toString('latin1') : v) };
}
const secrets = value => [alice.webId, bob.webId, alice.deviceId, bob.deviceId, value.file.name, sdp.split('\r\n')[0]];

async function records() {
    const value = await offer(), scope = directFileScope(alice, bob);
    const signal = control(value, 'signal', { sessionId: uuid(44), signal: { kind: 'description', type: 'offer', sdp } });
    return { value, scope, offerText: encodeDirectFileControl(value), signalText: encodeDirectFileControl(signal) };
}
async function write(store, r) {
    await store.putControl(r.scope, r.offerText);
    await store.putControl(r.scope, r.signalText);
}

describe('file transfer records at rest', () => {
    it('leaves no name, account, device or connection detail readable, and reads back the same', async () => {
        await lock();
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange }), r = await records();
        await write(store, r);
        const disk = await onDisk(dbApi);
        expect(disk.rows.length).toBeGreaterThan(0);
        for (const secret of secrets(r.value)) expect(disk.text).not.toContain(secret);
        const back = await store.outgoingTo(alice, bob.webId);
        expect(back.map(row => row.text)).toContain(r.offerText);
        expect(back[0].scope).toBe(r.scope);
    });

    it('encrypts records stored before, the first time the database is used unlocked', async () => {
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange }), r = await records();
        await write(store, r);
        expect((await onDisk(dbApi)).text).toContain(r.value.file.name);
        await lock();
        expect((await store.outgoingTo(alice, bob.webId)).map(row => row.text)).toContain(r.offerText);
        const disk = await onDisk(dbApi);
        for (const secret of secrets(r.value)) expect(disk.text).not.toContain(secret);
    });

    it('refuses a record moved under another key', async () => {
        await lock();
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange }), r = await records();
        await write(store, r);
        const db = await new Promise(resolve => { const q = dbApi.open(DIRECT_FILE_DATABASE); q.onsuccess = () => resolve(q.result); });
        await new Promise(resolve => {
            const tx = db.transaction('controls', 'readwrite'), s = tx.objectStore('controls'), q = s.getAll();
            q.onsuccess = () => s.put({ ...q.result[0], key: q.result[0].key + ' ' });
            tx.oncomplete = resolve;
        });
        db.close();
        await expect(store.outgoingTo(alice, bob.webId)).rejects.toThrow();
    });

    it('deletes connection messages once they expire and keeps the offer', async () => {
        await lock();
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange }), r = await records();
        await write(store, r);
        await store.journal.purgeSignals(Date.now());
        expect(await store.outgoingTo(alice, bob.webId)).toHaveLength(2);
        await store.journal.purgeSignals(Date.now() + 121000);
        expect((await store.outgoingTo(alice, bob.webId)).map(row => row.text)).toEqual([r.offerText]);
    });
});
