import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { directFileDigest } from './direct-file-frames.js';
const account = vi.hoisted(() => ({ id: '' }));
vi.mock('./auth.js', () => ({ accountDbName: name => name + account.id }));
let history;
const blob = () => new Blob(['direct bytes stay local'], { type: 'text/plain' });
async function message() {
    return { message_id: 'original-file', thread_id: 'bob', from_webid: 'alice', content: 'original caption', timestamp: new Date().toISOString(),
        file: { filename: 'note.txt', mime_type: 'text/plain', size: blob().size, _directHash: await directFileDigest(await blob().arrayBuffer()), _directKind: 'file', spoiler: false } };
}
async function raw(table, work) {
    const db = await new Promise((resolve, reject) => { const request = indexedDB.open('proxion-dm-history' + account.id, 3); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(table, 'readwrite'), request = work(tx.objectStore(table));
            let result; if (request) request.onsuccess = () => { result = request.result; };
            tx.oncomplete = () => resolve(result); tx.onabort = tx.onerror = () => reject(tx.error);
        });
    } finally { db.close(); }
}
beforeEach(async () => { vi.resetModules(); account.id = ''; globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange; history = await import('./dmhistory.js'); });
afterEach(() => vi.restoreAllMocks());
describe('restore bytes into the latest original history record', () => {
    it('preserves newer captions, edits, delivery and message ownership while repairing corrupt bytes', async () => {
        const msg = await message(); await history.dmHistorySaveFile(msg, blob()); const expected = await history.dmHistoryDirectRestoreSnapshot(msg.message_id);
        await history.dmHistoryUpdateContent(msg.message_id, 'newer caption'); await history.dmHistorySetDelivery(msg.message_id, 'delivered');
        const before = await raw('messages', store => store.get(msg.message_id));
        await raw('native_files', store => store.put({ message_id: msg.message_id, from_webid: msg.from_webid, size: blob().size, digest: msg.file._directHash, blob: new Blob(['corrupt bytes']) }));
        expect(await history.dmHistoryRestoreDirectFile(msg, blob(), { expected })).toBe(true);
        const saved = await history.dmHistoryGet(msg.message_id), after = await raw('messages', store => store.get(msg.message_id));
        expect(saved.content).toBe('newer caption'); expect(atob(saved.file.data_b64)).toBe('direct bytes stay local');
        expect({ ...after, file: null }).toEqual({ ...before, file: null });
        expect((await history.dmHistoryLoad(msg.thread_id)).length).toBe(1);
    });
    it.each(['clear', 'delete', 'thread', 'disable', 'account', 'view'])('rejects a restore after %s without resurrecting data', async operation => {
        const msg = await message(); await history.dmHistorySaveFile(msg, blob()); const expected = await history.dmHistoryDirectRestoreSnapshot(msg.message_id);
        if (operation === 'clear') await history.dmHistoryClearAll();
        if (operation === 'delete') await history.dmHistoryDelete(msg.message_id);
        if (operation === 'thread') await history.dmHistoryDeleteThread(msg.thread_id);
        if (operation === 'disable') { history.dmHistorySetEnabled(false); history.dmHistorySetEnabled(true); }
        if (operation === 'account') account.id = ':other';
        expect(await history.dmHistoryRestoreDirectFile(msg, blob(), { expected, current: () => operation !== 'view' })).toBe(false);
    });
    it('rejects mismatched bytes, record authors, threads and manifests', async () => {
        const msg = await message(); await history.dmHistorySaveFile(msg, blob()); const expected = await history.dmHistoryDirectRestoreSnapshot(msg.message_id);
        for (const patch of [{ from_webid: 'mallory' }, { thread_id: 'other' }, { file: { ...msg.file, filename: 'other.txt' } }, { file: { ...msg.file, _directHash: 'f'.repeat(64) } }])
            expect(await history.dmHistoryRestoreDirectFile({ ...msg, ...patch }, blob(), { expected })).toBe(false);
        expect(await history.dmHistoryRestoreDirectFile(msg, new Blob(['x'.repeat(blob().size)]), { expected })).toBe(false);
    });
    it('rejects a retained deletion tombstone without recreating the original history', async () => {
        const msg = await message(), expected = await history.dmHistoryDirectRestoreSnapshot(msg.message_id);
        await raw('native_state', store => store.put({ message_id: msg.message_id, thread_id: msg.thread_id, from_webid: msg.from_webid, deletedLocal: true }));
        expect(await history.dmHistoryRestoreDirectFile(msg, blob(), { expected })).toBe(false);
        expect(await raw('messages', store => store.getAll())).toEqual([]);
        expect(await raw('native_files', store => store.getAll())).toEqual([]);
    });
    it('does not confirm restoration if a deletion tombstone wins before the retention check', async () => {
        const msg = await message(), expected = await history.dmHistoryDirectRestoreSnapshot(msg.message_id), put = IDBObjectStore.prototype.put;
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (...args) {
            const result = put.apply(this, args);
            if (this.name === 'messages') this.transaction.objectStore('native_state').put({
                message_id: msg.message_id, thread_id: msg.thread_id, from_webid: msg.from_webid, deletedLocal: true,
            });
            return result;
        });
        expect(await history.dmHistoryRestoreDirectFile(msg, blob(), { expected })).toBe(false);
    });
    it('saves an empty file and a missing local history record only under a fresh explicit snapshot', async () => {
        const msg = await message(), empty = { ...msg, file: { ...msg.file, size: 0, _directHash: await directFileDigest(new ArrayBuffer(0)) } };
        const expected = await history.dmHistoryDirectRestoreSnapshot(msg.message_id); expect(expected.exists).toBe(false);
        expect(await history.dmHistoryRestoreDirectFile(empty, new Blob([]), { expected })).toBe(true);
        expect((await history.dmHistoryGet(msg.message_id)).file.data_b64).toBe('');
    });
    it.each(['messages', 'native_files'])('rolls back both halves when %s fails and retains the previous record', async table => {
        const msg = await message(); await history.dmHistorySave({ ...msg, file: { ...msg.file, unavailable: true } });
        const expected = await history.dmHistoryDirectRestoreSnapshot(msg.message_id), before = await raw('messages', store => store.get(msg.message_id));
        const put = IDBObjectStore.prototype.put;
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (...args) { if (this.name === table) throw new DOMException('Full', 'QuotaExceededError'); return put.apply(this, args); });
        expect(await history.dmHistoryRestoreDirectFile(msg, blob(), { expected })).toBe(false);
        expect(await raw('messages', store => store.get(msg.message_id))).toEqual(before);
        expect(await raw('native_files', store => store.getAll())).toEqual([]);
    });
});
