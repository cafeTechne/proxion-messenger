// podqueue.js — durable offline queue for room pod writes.
//
// D2 made a room send write-through: it is not durably done until its pod write
// lands. But a write can fail because the device is offline or the pod is briefly
// unreachable, and a page reload would then lose it. This persists a FAILED room
// pod write in IndexedDB, keyed by message_id (so replays dedup by id), and
// flushes the backlog in send order when connectivity returns. A queued write is
// removed the moment its write finally succeeds.
//
// Scope: room messages only (rooms we own and rooms we joined). DMs are E2E, cached by dmhistory.js, and are not
// Long-Chat-mirrored. Best-effort: if IndexedDB is unavailable the queue simply
// does nothing and D2's in-session retry note still covers the current session.

import { exclusive, createSealedIo, resealSingleStore } from './sealed-store.js';

const DB_NAME = 'proxion-pod-queue';
const STORE = 'writes';
let _dbPromise = null;

// Cap the backlog (refuse-new) so a long outage can't grow the queue without
// bound. Mirrors the in-session connect queue cap in connection.js.
const MAX_QUEUE = 200;

// Rows are sealed under App Lock: only the message id (a random id) and the
// queue time stay readable. While locked nothing new is queued (the in-session
// retry note covers it) and nothing is replayed; removing still works.
let _sealer = null, _sealRequired = false;
export function podQueueSetSealer(sealer, { required = !!sealer } = {}) {
    _sealer = sealer || null;
    _sealRequired = !!sealer || !!required;
}
const _ioOpts = sealer => ({
    store: STORE,
    purpose: 'podqueue',
    keyField: 'message_id',
    clearFields: ['queued_at'],
    sealer,
    errorLabel: 'pod_queue_aborted',
});

function _open() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('no-indexeddb')); return; }
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(STORE)) {
                db.createObjectStore(STORE, { keyPath: 'message_id' });
            }
        };
        req.onsuccess = (e) => resolve(e.target.result);
        req.onerror = (e) => reject(e.target.error);
    }).catch((err) => { _dbPromise = null; throw err; });
    return _dbPromise;
}

async function _withQueue(work, { keyless = false } = {}) {
    const sealer = _sealer;
    if (_sealRequired && !sealer && !keyless) throw Error('pod_queue_locked');
    const db = await _open();
    return exclusive('proxion-pod-queue', () => work(createSealedIo(db, _ioOpts(sealer))));
}

/** Seals rows still stored plain (`from` and `to` are the same sealer at unlock). */
export async function podQueueReseal(from, to) {
    const db = await _open();
    return exclusive('proxion-pod-queue', async () => {
        await resealSingleStore(db, _ioOpts(null), from, to);
        return true;
    });
}

// Enqueue (or refresh) a pending room pod write. Keyed by message_id, so the same
// message queued twice stays ONE entry (dedup by id). `queued_at` preserves send
// order for an ordered replay.
export async function podQueueAdd(entry) {
    if (!entry || !entry.message_id || !entry.room_id) return false;
    try {
        return await _withQueue(async io => {
            const existing = await io.read(os => os.get(entry.message_id));
            if (!existing && await io.count() >= MAX_QUEUE) return false;
            await io.write([{ put: { message_id: entry.message_id, room_id: entry.room_id,
                from_webid: entry.from_webid || entry.msg?.from_webid || '', msg: entry.msg || {},
                ...(entry.container ? { container: entry.container } : {}),
                queued_at: existing?.queued_at || entry.queued_at || Date.now() } }], { rethrow: true });
            return true;
        });
    } catch { return false; }
}

export async function podQueueRemove(messageId) {
    if (!messageId) return;
    try { await _withQueue(io => io.write([{ del: messageId }]), { keyless: true }); } catch (_) { /* ignore */ }
}

// All queued writes, oldest-first (send order). Empty while locked.
export async function podQueueList() {
    if (_sealRequired && !_sealer) return [];
    try {
        const rows = await _withQueue(io => io.all());
        rows.sort((a, b) => (a.queued_at || 0) - (b.queued_at || 0));
        return rows;
    } catch (e) {
        // Still empty for callers, but never silent: a sealed row that fails to
        // open would otherwise look like an empty backlog.
        console.warn('pod queue unreadable:', e?.name || 'Error', e?.message || '');
        return [];
    }
}

export async function podQueueCount() {
    try { return (await _withQueue(io => io.count(), { keyless: true })) || 0; } catch (_) { return 0; }
}

export async function podQueueClear() {
    try { await _withQueue(io => io.write([{ clear: true }]), { keyless: true }); } catch (_) { /* ignore */ }
}

// Replay the backlog in send order. `writeFn(entry)` performs the pod write and
// resolves truthy on success; a successful entry is removed, and replay STOPS at
// the first failure so a still-offline device keeps the rest of its backlog in
// order rather than hammering the pod. Serial, never overlapping. `onFlushed(id)`
// (optional) fires per success so the UI can clear that message's "not saved"
// note. `currentWebId` (optional) account-binds the replay: an entry queued by a
// different account is DROPPED (not written) so a replay never sends one
// account's message to whatever pod is currently signed in. Entries with no
// recorded from_webid (legacy, pre-binding) are treated as the current account's
// so a same-account backlog still flushes after an upgrade. Returns
// { flushed, remaining }.
let _flushing = false;
export async function podQueueFlush(writeFn, onFlushed, currentWebId, { canWrite = () => true, current = () => true } = {}) {
    if (typeof writeFn !== 'function') return { flushed: 0, remaining: 0 };
    if (_flushing) return { flushed: 0, remaining: await podQueueCount() };
    _flushing = true;
    let flushed = 0, blocked = 0;
    try {
        const rows = await podQueueList();
        for (const row of rows) {
            if (!current()) break;
            if (currentWebId && row.from_webid && row.from_webid !== currentWebId) {
                await podQueueRemove(row.message_id);   // foreign account: drop, never replay
                continue;
            }
            if (!canWrite(row)) { blocked++; continue; }
            let ok = false;
            try { ok = await writeFn(row); } catch (_) { ok = false; }
            if (!current()) break;
            if (!ok) break;    // still failing (offline / rejected): keep the ordered backlog
            await podQueueRemove(row.message_id);
            flushed++;
            try { if (current() && onFlushed) onFlushed(row.message_id); } catch (_) { /* ignore */ }
        }
    } finally {
        _flushing = false;
    }
    return { flushed, remaining: await podQueueCount(), ...(blocked ? { blocked } : {}) };
}
