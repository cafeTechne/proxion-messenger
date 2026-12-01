import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const account = vi.hoisted(() => ({ id: '' }));
vi.mock('./auth.js', () => ({ accountDbName: base => `${base}::${account.id}` }));
import { dmHistoryExportTranscript, dmHistorySetEnabled, MAX_TRANSCRIPT_BYTES, MAX_TRANSCRIPT_MESSAGES } from './dmhistory.js';

let sequence = 0;
beforeEach(() => { account.id = `transcript-${++sequence}`; dmHistorySetEnabled(true); });
afterEach(() => { vi.restoreAllMocks(); dmHistorySetEnabled(true); });

async function seed(rows, extras = {}) {
    await dmHistoryExportTranscript(); // Create this account's actual schema.
    return new Promise((resolve, reject) => {
        const open = indexedDB.open(`proxion-dm-history::${account.id}`, 3);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result, tx = db.transaction(['messages', 'native_files', 'native_state'], 'readwrite');
            for (const row of rows) tx.objectStore('messages').put(row);
            for (const [store, entries] of Object.entries(extras)) for (const row of entries) tx.objectStore(store).put(row);
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onabort = () => { db.close(); reject(tx.error); };
        };
    });
}

it('exports only retained plaintext and file descriptions, leaving protocol and file custody untouched', async () => {
    await seed([{ message_id: 'a', thread_id: 'thread', from_webid: 'alice', from_display_name: 'Alice',
        timestamp: '2026-11-30T12:00:00Z', content: 'hello <friend>', reply_to_id: 'parent', edited_at: 'later',
        delivery: 'pending', outbox_id: 'private-job', sender_verified: true, native_ref: { source: 'private-ref' },
        edits: [{ content: 'old private text' }], file: { filename: 'photo.png', mime_type: 'image/png', size: 42,
            data_b64: 'secret-bytes', _nativeAsset: 'private-asset', _podHash: 'private-hash' } }],
    { native_files: [{ message_id: 'a', blob: new Blob(['retained']) }], native_state: [{ message_id: 'deleted', thread_id: 'thread', deletedLocal: true }] });
    const transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
    expect(await dmHistoryExportTranscript()).toEqual([{ message_id: 'a', thread_id: 'thread', from_webid: 'alice',
        from_display_name: 'Alice', timestamp: '2026-11-30T12:00:00Z', content: 'hello <friend>', reply_to_id: 'parent',
        edited_at: 'later', delivery: 'pending', file: { bytes_included: false, filename: 'photo.png', mime_type: 'image/png', size: 42 } }]);
    expect(transaction.mock.calls).toEqual([['messages', 'readonly']]);
    // A second identical snapshot also proves this operation does not consume rows.
    expect(await dmHistoryExportTranscript()).toHaveLength(1);
});

it('exports existing history even when saving new messages is disabled', async () => {
    await seed([{ message_id: 'kept', content: 'still retained' }]);
    dmHistorySetEnabled(false);
    expect((await dmHistoryExportTranscript())[0].content).toBe('still retained');
});

it('distinguishes a genuinely empty store from a failed read', async () => {
    expect(await dmHistoryExportTranscript()).toEqual([]);
    vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementationOnce(() => { throw Error('storage denied'); });
    await expect(dmHistoryExportTranscript()).rejects.toThrow('storage denied');
});

it('rejects an aborted read instead of downloading its partial rows', async () => {
    await seed([{ message_id: 'a', content: 'partial' }, { message_id: 'b', content: 'remaining' }]);
    const cursor = IDBObjectStore.prototype.openCursor;
    vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementationOnce(function (...args) {
        const request = cursor.apply(this, args);
        request.addEventListener('success', () => this.transaction.abort(), { once: true });
        return request;
    });
    await expect(dmHistoryExportTranscript()).rejects.toThrow();
});

it('reads only the current account', async () => {
    await seed([{ message_id: 'alice', content: 'Alice private message' }]);
    const alice = account.id;
    account.id = 'bob';
    expect(await dmHistoryExportTranscript()).toEqual([]);
    await seed([{ message_id: 'bob', content: 'Bob private message' }]);
    account.id = alice;
    expect(await dmHistoryExportTranscript()).toEqual([{ message_id: 'alice', content: 'Alice private message' }]);
});

it('rejects a scope change before opening storage', async () => {
    const open = vi.spyOn(indexedDB, 'open');
    await expect(dmHistoryExportTranscript({ current: () => false })).rejects.toThrow('history-transcript-context');
    expect(open).not.toHaveBeenCalled();
});

it('rejects an account change during a cursor read', async () => {
    await seed([{ message_id: 'a', content: 'private' }, { message_id: 'b', content: 'private too' }]);
    let calls = 0;
    await expect(dmHistoryExportTranscript({ current: () => {
        if (++calls === 4) account.id = 'replacement-account';
        return true;
    } })).rejects.toThrow('history-transcript-context');
});

it('rejects the whole export when the UTF-8 text budget is exceeded', async () => {
    await seed([{ message_id: 'oversize', content: 'я'.repeat(MAX_TRANSCRIPT_BYTES / 2) }]);
    await expect(dmHistoryExportTranscript()).rejects.toThrow('history-transcript-limit');
});

it('rejects the whole export when the retained message count exceeds the limit', async () => {
    await seed(Array.from({ length: MAX_TRANSCRIPT_MESSAGES + 1 }, (_, i) => ({ message_id: String(i), content: 'text' })));
    await expect(dmHistoryExportTranscript()).rejects.toThrow('history-transcript-limit');
}, 20000);
