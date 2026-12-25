import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createRecordSealer } from './applock-vault.js';

// DM history with the app lock on: the same operations as the plain tests, plus
// what is actually on disk.
vi.mock('./auth.js', () => ({ accountDbName: name => name }));
let history;
const MARK = 'meet-at-the-north-gate', PEER = 'did:key:z6MkPeerSecret', THREAD = 'thread-with-peer';
const msg = (id, extra = {}) => ({ message_id: id, thread_id: THREAD, from_webid: PEER, content: `${MARK} ${id}`,
    timestamp: `2026-12-0${id.length % 9 + 1}T00:00:00.000Z`, ...extra });
const sealer = () => createRecordSealer(new Uint8Array(32).fill(7));

function openDb(version) {
    return new Promise((resolve, reject) => {
        const request = version ? indexedDB.open('proxion-dm-history', version) : indexedDB.open('proxion-dm-history');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
}
async function rawAll() {
    const db = await openDb();
    try {
        const out = {};
        for (const store of db.objectStoreNames) {
            out[store] = await new Promise((resolve, reject) => {
                const request = db.transaction(store).objectStore(store).getAll();
                request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
            });
        }
        return out;
    } finally { db.close(); }
}
// Everything stored, as text: rows plus the bytes of every Blob.
async function diskText() {
    const parts = [];
    for (const rows of Object.values(await rawAll())) for (const row of rows) {
        parts.push(JSON.stringify(row));
        if (row.blob instanceof Blob) parts.push(new TextDecoder('latin1').decode(await row.blob.arrayBuffer()));
    }
    return parts.join('\n');
}

beforeEach(async () => {
    vi.resetModules();
    globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
    history = await import('./dmhistory.js');
});
afterEach(() => vi.restoreAllMocks());

describe('DM history sealed by the app lock', () => {
    it('round-trips messages while the disk holds no text, thread id or sender', async () => {
        history.dmHistorySetSealer(await sealer());
        expect(await history.dmHistorySave(msg('a'))).toBe(true);
        expect(await history.dmHistorySave(msg('bb'), { delivery: 'pending' })).toBe(true);
        expect((await history.dmHistoryLoad(THREAD)).map(row => row.content)).toEqual([`${MARK} a`, `${MARK} bb`]);
        expect((await history.dmHistorySearch('north gate')).length).toBe(2);
        expect((await history.dmHistoryUndelivered()).map(row => row.message_id)).toEqual(['bb']);
        await history.dmHistoryUpdateContent('a', 'edited text', { edited_at: '2026-12-10T00:00:00.000Z' });
        expect((await history.dmHistoryGetEdits('a'))[0].prev_content).toBe(`${MARK} a`);
        const disk = await diskText();
        for (const secret of [MARK, PEER, THREAD, 'edited text']) expect(disk).not.toContain(secret);
        const [row] = (await rawAll()).messages;
        expect(Object.keys(row).sort()).toEqual(['message_id', 'sealed', 'thread_tag', 'timestamp']);
        await history.dmHistoryDeleteThread(THREAD);
        expect(await history.dmHistoryLoad(THREAD)).toEqual([]);
    });

    it('seals native file bytes and their metadata', async () => {
        history.dmHistorySetSealer(await sealer());
        const file = msg('native:did:key:alice:f1', { content: '📎 plan.txt', file: { filename: 'plan.txt', mime_type: 'text/plain', size: MARK.length } });
        expect(await history.dmHistorySaveFile(file, new Blob([MARK]))).toBe(true);
        expect(atob((await history.dmHistoryGet(file.message_id)).file.data_b64)).toBe(MARK);
        const disk = await diskText();
        expect(disk).not.toContain(MARK); expect(disk).not.toContain('plan.txt'); expect(disk).not.toContain(PEER);
        const [asset] = (await rawAll()).native_files;
        expect(asset.size).toBe(MARK.length);
        expect(asset.blob.size).toBe(MARK.length + 28);
        expect(asset.digest).toBeUndefined();
    });

    it('reads nothing and writes nothing while locked, but can still delete', async () => {
        history.dmHistorySetSealer(await sealer());
        await history.dmHistorySave(msg('a')); await history.dmHistorySave(msg('bb'));
        history.dmHistorySetSealer(null, { required: true });
        expect(await history.dmHistoryLoad(THREAD)).toEqual([]);
        expect(await history.dmHistoryGet('a')).toBeNull();
        expect(await history.dmHistorySearch(MARK)).toEqual([]);
        expect(await history.dmHistorySave(msg('ccc'))).toBe(false);
        await history.dmHistoryDelete('a');
        history.dmHistorySetSealer(await sealer());
        expect((await history.dmHistoryLoad(THREAD)).map(row => row.message_id)).toEqual(['bb']);
    });

    it('treats rows sealed under another key as absent', async () => {
        history.dmHistorySetSealer(await sealer());
        await history.dmHistorySave(msg('a'));
        history.dmHistorySetSealer(await createRecordSealer(new Uint8Array(32).fill(9)));
        expect(await history.dmHistoryLoad(THREAD)).toEqual([]);
        expect(await history.dmHistoryGet('a')).toBeNull();
    });

    it('seals history written before the lock with the open sealer, keeping later sealed rows', async () => {
        const file = msg('native:did:key:alice:f2', { content: '📎 old.txt', file: { filename: 'old.txt', mime_type: 'text/plain', size: MARK.length } });
        await history.dmHistorySave(msg('before'));
        await history.dmHistorySaveFile(file, new Blob([MARK]));
        const on = await sealer();
        history.dmHistorySetSealer(on);
        await history.dmHistorySave(msg('after'));
        // Plain rows are on disk and, keyed by the plain thread id, not found by thread.
        expect(await diskText()).toContain(MARK + ' before');
        expect((await history.dmHistoryLoad(THREAD)).map(row => row.message_id)).toEqual(['after']);
        await history.dmHistoryReseal(on, on);
        expect(await diskText()).not.toContain(MARK);
        expect(await diskText()).not.toContain(PEER);
        expect((await history.dmHistoryLoad(THREAD)).map(row => row.message_id).sort()).toEqual(['after', 'before', file.message_id].sort());
        expect(atob((await history.dmHistoryGet(file.message_id)).file.data_b64)).toBe(MARK);
    });

    it('reseals everything when the lock is turned on and back off', async () => {
        const file = msg('native:did:key:alice:f1', { content: '📎 plan.txt', file: { filename: 'plan.txt', mime_type: 'text/plain', size: MARK.length } });
        await history.dmHistorySave(msg('a'));
        await history.dmHistorySaveFile(file, new Blob([MARK]));
        expect(await diskText()).toContain(MARK);
        const on = await sealer();
        await history.dmHistoryReseal(null, on);
        history.dmHistorySetSealer(on);
        expect(await diskText()).not.toContain(MARK);
        expect((await history.dmHistoryLoad(THREAD)).map(row => row.message_id).sort()).toEqual(['a', file.message_id].sort());
        expect(atob((await history.dmHistoryGet(file.message_id)).file.data_b64)).toBe(MARK);
        // Turning it off with the wrong key refuses and loses nothing.
        await expect(history.dmHistoryReseal(await createRecordSealer(new Uint8Array(32)), null)).rejects.toThrow('history-reseal-unreadable');
        expect((await history.dmHistoryLoad(THREAD)).length).toBe(2);
        await history.dmHistoryReseal(on, null);
        history.dmHistorySetSealer(null, { required: false });
        expect(await diskText()).toContain(MARK);
        expect((await history.dmHistoryLoad(THREAD)).length).toBe(2);
        expect(atob((await history.dmHistoryGet(file.message_id)).file.data_b64)).toBe(MARK);
    });

    it('upgrades a version 3 database, keeping its history findable by thread', async () => {
        const db = await new Promise(resolve => {
            const request = indexedDB.open('proxion-dm-history', 3);
            request.onupgradeneeded = () => {
                const upgrade = request.result;
                upgrade.createObjectStore('messages', { keyPath: 'message_id' }).createIndex('thread_id', 'thread_id');
                upgrade.createObjectStore('native_state', { keyPath: 'message_id' }).createIndex('thread_id', 'thread_id');
                upgrade.createObjectStore('native_files', { keyPath: 'message_id' }).createIndex('size', 'size');
                request.transaction.objectStore('messages').put(msg('old'));
            };
            request.onsuccess = () => resolve(request.result);
        });
        db.close();
        expect((await history.dmHistoryLoad(THREAD)).map(row => row.message_id)).toEqual(['old']);
        const [row] = (await rawAll()).messages;
        expect(row.thread_tag).toBe(THREAD);
    });
});
