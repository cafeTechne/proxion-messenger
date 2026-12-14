import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRecordSealer } from './applock-vault.js';

const acct = vi.hoisted(() => ({ id: 'acct-617', ls: new Map() }));
vi.mock('./auth.js', () => ({
    accountDbName: base => `${base}::${acct.id}`,
    solidSession: { info: { isLoggedIn: false } },
    podStorageRoot: () => null,
    authContext: () => ({ webId: null, authenticated: false, epoch: 0 }),
}));

const makeLocalStorage = () => ({
    get length() { return acct.ls.size; },
    key: i => [...acct.ls.keys()][i] ?? null,
    getItem: k => acct.ls.get(k) ?? null,
    setItem: (k, v) => acct.ls.set(k, String(v)),
    removeItem: k => acct.ls.delete(k),
    clear: () => acct.ls.clear(),
});
globalThis.localStorage = makeLocalStorage();

import { savedSetSealer, savedReseal, toggleSaved, listSaved, removeSaved } from './saved.js';
import { sendQueueSetSealer, sendQueueReseal, sendQueueSave, sendQueueLoad, sendQueueRemove } from './sendqueue.js';
import { createNativeReactionStore } from './native-reaction-store.js';
import { createRoomKeyring } from './room-e2e-keys.js';
import { createNativeRoomKeys } from './native-room-keys.js';
import { e2eSetSealer, e2eReseal, initE2E, saveRatchetState, loadRatchetState, saveDmSendJob, listDmSendJobs, _resetForTesting } from './e2e.js';
import { createDiskStreamSink, createDirectStreamCursors, checkStoredStreamFile, encryptedStreamDiskSize } from './direct-file-stream.js';
import { createOpfsStreamHost, createOpfsStreamSink } from './opfs-stream-sink.js';

const keyA = new Uint8Array(32).fill(0x11);
const keyB = new Uint8Array(32).fill(0x22);

async function rawIdbAll(dbName, storeName) {
    const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    const rows = await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const r = tx.objectStore(storeName).getAll();
        r.onsuccess = () => resolve(r.result || []);
        r.onerror = () => reject(r.error);
    });
    db.close();
    return rows;
}

describe('Round 617: at-rest sealing for stores, keyrings, E2E, and OPFS streams', () => {
    beforeEach(() => {
        acct.id = `acct-${crypto.randomUUID()}`;
        acct.ls.clear();
        savedSetSealer(null, { required: false });
        sendQueueSetSealer(null, { required: false });
        e2eSetSealer(null, { required: false });
        _resetForTesting();
    });

    it('seals saved.js rows on disk, blocks locked reads/writes, allows keyless delete, and reseals', async () => {
        const sealerA = await createRecordSealer(keyA);
        const sealerB = await createRecordSealer(keyB);

        await toggleSaved({ id: 'm1', thread_id: 'secret-room', from_name: 'Alice', content: 'top secret bookmark' });
        await savedReseal(null, sealerA);
        savedSetSealer(sealerA);

        const rawDisk = JSON.stringify(await rawIdbAll(`proxion-saved-messages::${acct.id}`, 'saved'));
        expect(rawDisk).not.toContain('top secret bookmark');
        expect(rawDisk).not.toContain('secret-room');
        expect(rawDisk).not.toContain('Alice');
        expect((await listSaved()).map(r => r.content)).toEqual(['top secret bookmark']);

        // Locked: reads empty, writes fail, keyless delete works
        savedSetSealer(null, { required: true });
        expect(await listSaved()).toEqual([]);
        await expect(toggleSaved({ id: 'm2', content: 'x' })).rejects.toThrow(/locked/i);

        // Wrong key cannot decode
        savedSetSealer(sealerB);
        expect(await listSaved()).toEqual([]);

        // Reseal A -> B and A -> plain
        await savedReseal(sealerA, sealerB);
        savedSetSealer(sealerB);
        expect((await listSaved()).map(r => r.content)).toEqual(['top secret bookmark']);

        await savedReseal(sealerB, null);
        savedSetSealer(null, { required: false });
        const plainDisk = JSON.stringify(await rawIdbAll(`proxion-saved-messages::${acct.id}`, 'saved'));
        expect(plainDisk).toContain('top secret bookmark');

        // Keyless delete even when locked
        await savedReseal(null, sealerA);
        savedSetSealer(null, { required: true });
        await removeSaved('m1');
        savedSetSealer(sealerA);
        expect(await listSaved()).toEqual([]);
    });

    it('seals sendqueue.js frames on disk, blocks locked ops, allows keyless remove, and reseals', async () => {
        const sealer = await createRecordSealer(keyA);
        await sendQueueSave({ key: 'k1', owner: 'alice', payload: { text: 'sensitive queued msg' }, queued_at: 100 });
        await sendQueueReseal(null, sealer);
        sendQueueSetSealer(sealer);

        const rawDisk = JSON.stringify(await rawIdbAll(`proxion-send-queue::${acct.id}`, 'frames'));
        expect(rawDisk).not.toContain('sensitive queued msg');
        expect(rawDisk).not.toContain('alice');
        expect((await sendQueueLoad())[0].payload.text).toBe('sensitive queued msg');

        sendQueueSetSealer(null, { required: true });
        expect(await sendQueueLoad()).toEqual([]);
        await expect(sendQueueSave({ key: 'k2', payload: {} })).rejects.toThrow(/locked/i);
        await sendQueueRemove('k1');

        sendQueueSetSealer(sealer);
        expect(await sendQueueLoad()).toEqual([]);
    });

    it('seals native-reaction-store.js keys, scopes, and reaction bodies', async () => {
        const sealer = await createRecordSealer(keyA);
        const dbName = `test-rx-${crypto.randomUUID()}`;
        const store = createNativeReactionStore({ getScope: () => 'scope-secret', databaseName: dbName });
        const ctx = { threadId: 't-secret', actorWebId: 'did:key:alice', selfWebId: 'did:key:alice', peerWebId: 'did:key:bob' };
        const body = { ref: { v: 1, kind: 'native_file', id: 'f1', author: 'actor' }, mid: 'm1', tok: '~abcdefghijk', seq: 1, op: 'add', emoji: '🔥' };

        expect(await store.apply(body, ctx)).toBe(true);
        await store.reseal(null, sealer);
        store.setSealer(sealer);

        const rawDisk = JSON.stringify(await rawIdbAll(dbName, 'actions'));
        expect(rawDisk).not.toContain('scope-secret');
        expect(rawDisk).not.toContain('t-secret');
        expect(rawDisk).not.toContain('did:key:alice');
        expect(rawDisk).not.toContain('🔥');

        const rows = await store.rows(ctx);
        expect(rows).toHaveLength(1);
        expect(rows[0].emoji).toBe('🔥');

        store.setSealer(null, { required: true });
        expect(await store.rows(ctx)).toBe(false);
        expect(await store.apply(body, ctx)).toBe(false);
    });

    it('seals room-e2e-keys.js sticky container markers and native-room-keys.js localStorage state', async () => {
        const sealer = await createRecordSealer(keyA);
        const ls = globalThis.localStorage;
        const container = 'https://pod.example/rooms/secret-room/';

        const roomKeys = createRoomKeyring({
            fetch: async () => ({ status: 404, ok: false }),
            getWebId: () => 'https://alice.example/#me',
            getSigner: () => ({}),
            fetchPeerSigner: async () => null,
            peerPodRoot: () => 'https://pod.example/',
            peerXwing: async () => null,
            myXwingPub: async () => null,
            openWrap: async () => null,
            storage: ls,
        });
        ls.setItem('proxion_room_e2e:' + container, '1');
        await roomKeys.reseal(null, sealer);
        roomKeys.setSealer(sealer);

        const lsDump = JSON.stringify([...acct.ls.entries()]);
        expect(lsDump).not.toContain(container);
        expect((await roomKeys.status(container, 'https://alice.example/#me')).e2e).toBe(true);

        roomKeys.setSealer(null, { required: true });
        expect(await roomKeys.status(container, 'https://alice.example/#me')).toEqual({ ok: false, reason: 'locked', status: 0 });

        // Native room keys
        const nKeys = createNativeRoomKeys({
            getDevice: () => 'did:key:alice-dev',
            getSigner: () => null,
            myXwingPub: async () => null,
            openWrap: async () => null,
            send: async () => {},
            storage: ls,
        });
        ls.setItem('proxion_nroom_e2e:secret-native-room', JSON.stringify({ e2e: 1, owner: 'did:key:owner', epoch: 3, wraps: {} }));
        await nKeys.reseal(null, sealer);
        await nKeys.setSealer(sealer);

        const lsDump2 = JSON.stringify([...acct.ls.entries()]);
        expect(lsDump2).not.toContain('secret-native-room');
        expect(lsDump2).not.toContain('did:key:owner');
        expect(nKeys.status('secret-native-room')).toMatchObject({ e2e: true, epoch: 3, owner: 'did:key:owner' });

        await nKeys.setSealer(null, { required: true });
        expect(nKeys.status('secret-native-room')).toEqual({ e2e: false });
    });

    it('seals e2e.js ratchet state, send jobs, and PQ seeds under the app lock sealer', async () => {
        const sealer = await createRecordSealer(keyA);
        await initE2E();
        await saveRatchetState('did:key:bob', { rootKey: [1, 2, 3], sendMsgNum: 7 });
        await saveDmSendJob({ id: 'job-1', peer: 'did:key:bob', frames: ['secret'] });

        await e2eReseal(null, sealer);
        e2eSetSealer(sealer);

        for (const [k, v] of acct.ls.entries()) {
            if (k.startsWith('proxion_e2e_state_') || k.startsWith('proxion_e2e_send_job_')) {
                expect(v.startsWith('pxl1.')).toBe(true);
            }
        }
        const seedRows = await rawIdbAll('proxion-e2e-keys', 'keys');
        const pqRows = seedRows.filter(r => r && typeof r === 'object' && 'sealed' in r);
        expect(pqRows.length).toBeGreaterThanOrEqual(2);

        expect((await loadRatchetState('did:key:bob')).sendMsgNum).toBe(7);
        expect((await listDmSendJobs()).map(j => j.id)).toEqual(['job-1']);

        e2eSetSealer(null, { required: true });
        await expect(loadRatchetState('did:key:bob')).rejects.toThrow(/locked/i);
        await expect(listDmSendJobs()).rejects.toThrow(/locked/i);
    });

    it('encrypts OPFS stream files per-file with AES-256-GCM chunks and seals the key in the cursor record', async () => {
        const sealer = await createRecordSealer(keyA);
        const files = new Map();
        const root = {
            async getFileHandle(name, { create } = {}) {
                if (!files.has(name)) {
                    if (!create) throw Object.assign(Error('missing'), { name: 'NotFoundError' });
                    files.set(name, new Uint8Array(0));
                }
                return {
                    async getFile() { return new Blob([files.get(name)]); },
                    async createSyncAccessHandle() {
                        return {
                            getSize: () => files.get(name).length,
                            read(out, { at }) { const src = files.get(name).subarray(at, at + out.length); out.set(src); return src.length; },
                            write(bytes, { at }) {
                                const cur = files.get(name), next = new Uint8Array(Math.max(cur.length, at + bytes.length));
                                next.set(cur); next.set(bytes, at); files.set(name, next); return bytes.length;
                            },
                            truncate(size) { files.set(name, files.get(name).slice(0, size)); },
                            flush() {},
                            close() {},
                        };
                    },
                };
            },
        };
        const host = createOpfsStreamHost({ getRoot: async () => root });
        const payload = new TextEncoder().encode('OPFS secret payload '.repeat(4000)); // > 64 KiB (2 chunks)
        const offer = {
            transferId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            from: { webId: 'https://alice.example/#me', deviceId: 'did:key:a' },
            to: { webId: 'https://bob.example/#me', deviceId: 'did:key:b' },
            file: { name: 'secret-archive.bin', size: payload.length, blockSize: 1024 * 1024, blockCount: 1, rootDigest: '0'.repeat(64) },
        };

        const cursors = createDirectStreamCursors();
        cursors.setSealer(sealer);
        const beginRow = await cursors.begin({ offer, self: offer.to, sessionId: 'sess-1', sinkMode: 'opfs', fileName: 'secret-archive.bin' });
        expect(beginRow.fileKey).toBeInstanceOf(Uint8Array);
        expect(beginRow.fileKey).toHaveLength(32);

        // Disk cursor record has sealedFileKey and sealedFileName, not plaintext
        const cursorRows = await rawIdbAll('proxion-direct-files-v1', 'checkpoints');
        const diskCursor = cursorRows.find(r => r.transferId === offer.transferId);
        expect(diskCursor.sealedFileKey).toMatch(/^pxl1\./);
        expect(diskCursor.sealedFileName).toMatch(/^pxl1\./);
        expect(diskCursor.fileName).toBe(offer.transferId);

        const loaded = await cursors.load({ offer, self: offer.to });
        expect(loaded.fileKey).toEqual(beginRow.fileKey);
        expect(loaded.fileName).toBe('secret-archive.bin');

        const sink = await createDiskStreamSink({
            fileName: offer.transferId,
            expectedSize: payload.length,
            inPlace: true,
            openInPlace: ({ fileName, expectedSize }) => createOpfsStreamSink({ fileName, expectedSize, call: host }),
            fileKey: loaded.fileKey,
            fileId: offer.transferId,
            storage: { estimate: async () => ({ quota: 1024 * 1024 * 1024, usage: 0 }), persisted: async () => true },
        });
        await sink.write(0, payload);
        await sink.close();

        // Raw OPFS bytes contain zero plaintext and match encryptedStreamDiskSize
        const diskBytes = files.get(offer.transferId);
        expect(diskBytes.length).toBe(encryptedStreamDiskSize(payload.length));
        expect(new TextDecoder().decode(diskBytes)).not.toContain('OPFS secret payload');
        expect(await checkStoredStreamFile(offer.transferId, payload.length, { encrypted: true, getDirectory: async () => root })).toBe('present');

        // Reopen with loaded key and readSlice across chunk boundary
        const reopened = await createDiskStreamSink({
            fileName: offer.transferId,
            expectedSize: payload.length,
            inPlace: true,
            openInPlace: ({ fileName, expectedSize }) => createOpfsStreamSink({ fileName, expectedSize, call: host }),
            fileKey: loaded.fileKey,
            fileId: offer.transferId,
            storage: { estimate: async () => ({ quota: 1024 * 1024 * 1024, usage: 0 }), persisted: async () => true },
        });
        const reader = await reopened.committed();
        expect(reader.size).toBe(payload.length);
        const slice = await reader.readSlice(65500, 100);
        expect(slice).toEqual(payload.subarray(65500, 65600));
        await reopened.suspend();

        // Locked cursors refuse load
        cursors.setSealer(null, { required: true });
        await expect(cursors.load({ offer, self: offer.to })).rejects.toMatchObject({ code: 'stream_locked' });
    });
});
