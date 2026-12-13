// dmhistory.js: local persistence of decrypted DM messages, sealed by the app lock when it is on.
//
// WHY: DMs are E2E-encrypted with a forward Double Ratchet. Message keys are
// consumed as messages are decrypted live, so a message CANNOT be re-decrypted
// from the server's stored ciphertext on reopen — reopening an E2E DM otherwise
// shows ciphertext. (Rooms don't have this problem; they persist plaintext to
// the pod.) Like every ratchet messenger, we keep the DECRYPTED plaintext in a
// local per-device store and render history from it. This also gives multi-device
// its history: each device persists what it itself decrypts/sends.
//
// Scope: DM threads only (rooms use the pod). Keyed by message_id, indexed by
// thread_tag (the thread id, or its keyed tag when sealed; see App lock sealing
// below). Best-effort: if IndexedDB is unavailable, history just isn't cached and
// the app still works live.

import { accountDbName } from './auth.js';
import { decodeNativeEdit } from './native-edit-codec.js';
import { validNativeAction } from './native-action-codec.js';
import { resolveNativeReply } from './native-reply-codec.js';
import { nativeMessageRef, validNativeMessageRef, resolveNativeMessageRef, nativeMessageIdForRef } from './native-message-ref.js';
import { isBlockedMagic } from './e2e-secondary.js';
import { DIRECT_FILE_BYTES } from './direct-file-protocol.js';

// Base name; the live database is namespaced per authenticated account by
// accountDbName (see auth.js) so one account can never read another's cached DM
// plaintext on a shared device. Pre-namespacing databases (bare DB_NAME) are
// simply never read once an account is signed in — they map to a different name.
const DB_NAME = 'proxion-dm-history';
const STORE = 'messages';
const FILE_STORE = 'native_files';
const NATIVE_STATE = 'native_state';
const MAX_NATIVE_STATE = 2000;
export const MAX_NATIVE_HISTORY_BYTES = 128 * 1024 * 1024;
export const MAX_NATIVE_HISTORY_FILES = 64;
let _dbPromise = null;
let _openName = null;

// Retention: keep at most this many messages per thread on this device. Oldest
// beyond the cap are evicted on write so a long-lived device can't grow without
// bound. High enough that normal history is fully retained.
const MAX_PER_THREAD = 2000;
// Earlier versions kept per message for the edit-history view.
const MAX_EDITS = 50;
export const MAX_TRANSCRIPT_MESSAGES = 20000;
export const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

// User switch: "save DM history on this device". Default on; when off,
// dmHistorySave no-ops (nothing new is cached) but existing history still loads
// until explicitly cleared. main.js sets this from localStorage at startup.
let _enabled = true;
let _directRestoreEpoch = 0;
export function dmHistorySetEnabled(v) { if (_enabled !== !!v) _directRestoreEpoch++; _enabled = !!v; }
export function dmHistoryEnabled() { return _enabled; }

const DB_VERSION = 4;

function _open() {
    // Re-derive the account-bound name every open; if the account changed, drop
    // the cached handle so we never serve one account's DB to another.
    const name = accountDbName(DB_NAME);
    if (_dbPromise && _openName === name) return _dbPromise;
    _openName = name;
    _dbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('no-indexeddb')); return; }
        let blocked = false;
        const req = indexedDB.open(name, DB_VERSION);
        req.onupgradeneeded = (e) => {
            const db = e.target.result, tx = e.target.transaction;
            for (const store of [STORE, NATIVE_STATE]) {
                const os = db.objectStoreNames.contains(store) ? tx.objectStore(store) : db.createObjectStore(store, { keyPath: 'message_id' });
                if (os.indexNames.contains('thread_tag')) continue;
                os.createIndex('thread_tag', 'thread_tag', { unique: false });
                if (os.indexNames.contains('thread_id')) os.deleteIndex('thread_id');
                // Rows from before version 4 are plain, so their tag is the thread id.
                const cursor = os.openCursor();
                cursor.onsuccess = () => {
                    const row = cursor.result;
                    if (!row) return;
                    if (row.value.thread_tag === undefined && typeof row.value.thread_id === 'string') row.update({ ...row.value, thread_tag: row.value.thread_id });
                    row.continue();
                };
            }
            if (!db.objectStoreNames.contains(FILE_STORE)) db.createObjectStore(FILE_STORE, { keyPath: 'message_id' }).createIndex('size', 'size');
        };
        req.onblocked = () => { blocked = true; reject(new Error('history-upgrade-blocked')); };
        req.onsuccess = (e) => {
            const db = e.target.result;
            if (blocked) { db.close(); return; }
            db.onversionchange = () => { db.close(); if (_openName === name) _dbPromise = null; };
            resolve(db);
        };
        req.onerror = (e) => reject(e.target.error);
    }).catch((err) => { _dbPromise = null; throw err; });
    return _dbPromise;
}

// ── App lock sealing ─────────────────────────────────────────────────────────
// With the app lock on, rows are stored sealed by its data key (a sealer from
// applock-vault.js createRecordSealer). Readable on disk is only what
// IndexedDB must index or scan: message ids, a keyed tag of the thread id,
// timestamps, the undelivered flag and file sizes. Locked (required but no
// sealer): reads come back empty and writes fail; deleting needs no key.
let _sealer = null, _sealRequired = false;
export function dmHistorySetSealer(sealer, { required = !!sealer } = {}) {
    if (_sealer !== (sealer || null)) _directRestoreEpoch++;
    _sealer = sealer || null;
    _sealRequired = !!sealer || !!required;
}

const SEAL_OVERHEAD = 28; // AES-GCM nonce and tag around sealed file bytes
const _clearFields = { [STORE]: ['timestamp', 'delivery', 'outbox_id'], [NATIVE_STATE]: [] };
const _purpose = { [STORE]: 'dmhistory', [NATIVE_STATE]: 'dmhistory-state', [FILE_STORE]: 'dmhistory-file' };
const _settled = tx => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error || Error('history-storage'));
});

// One operation at a time per database. WebCrypto is async and an IndexedDB
// transaction commits once its callbacks return, so a sealed read-modify-write
// is a read transaction, the crypto, then one write transaction. Holding this
// lock (Web Locks, so other tabs wait too) means nothing in this module changes
// the rows in between.
const _queues = new Map();
function _exclusive(name, work) {
    const locks = globalThis.navigator?.locks;
    if (locks?.request) return locks.request('proxion-dm-history:' + name, () => work());
    const run = (_queues.get(name) || Promise.resolve()).then(() => work());
    const done = run.then(() => {}, () => {});
    _queues.set(name, done);
    done.then(() => { if (_queues.get(name) === done) _queues.delete(name); });
    return run;
}

async function _session(work, { keyless = false } = {}) {
    const sealer = _sealer;
    if (_sealRequired && !sealer && !keyless) throw Error('history-locked');
    return _exclusive(accountDbName(DB_NAME), async () => work(_io(await _open(), sealer)));
}

function _io(db, sealer) {
    const tag = threadId => sealer ? sealer.tag(threadId) : threadId;
    async function encode(store, value) {
        if (store === FILE_STORE) {
            const { message_id, size, from_webid, digest, blob } = value;
            if (!sealer) return { message_id, from_webid, size, digest, blob };
            const bytes = new Uint8Array(await blob.arrayBuffer());
            return { message_id, size, sealed: await sealer.seal({ from_webid, digest }, _purpose[store], message_id),
                blob: new Blob([await sealer.sealBytes(bytes, _purpose[store], message_id)]) };
        }
        if (!sealer) return { ...value, thread_tag: value.thread_id };
        const row = { message_id: value.message_id, thread_tag: await tag(value.thread_id), sealed: await sealer.seal(value, _purpose[store], value.message_id) };
        for (const key of _clearFields[store]) if (value[key] !== undefined) row[key] = value[key];
        return row;
    }
    async function decode(store, row, { bytes = true } = {}) {
        if (!row) return null;
        const blobOk = row.blob instanceof Blob;
        if (row.sealed === undefined) {
            if (store === FILE_STORE) return { ...row, blobSize: blobOk ? row.blob.size : -1 };
            const { thread_tag: _tag, ...plain } = row;
            return plain;
        }
        if (!sealer) return null;
        const value = await sealer.open(row.sealed, _purpose[store], row.message_id);
        if (!value || typeof value !== 'object') return null;
        if (store !== FILE_STORE) return value.message_id === row.message_id ? value : null;
        const file = { message_id: row.message_id, size: row.size, from_webid: value.from_webid, digest: value.digest, blobSize: blobOk ? row.blob.size - SEAL_OVERHEAD : -1 };
        if (bytes && blobOk) {
            const plain = await sealer.openBytes(new Uint8Array(await row.blob.arrayBuffer()), _purpose[store], row.message_id);
            if (plain) file.blob = new Blob([plain]);
        }
        return file;
    }
    async function read(store, start) {
        const tx = db.transaction(store, 'readonly'), request = start(tx.objectStore(store));
        await _settled(tx);
        return request.result;
    }
    const decodeAll = async (store, rows) => (await Promise.all(rows.map(row => decode(store, row)))).filter(Boolean);
    return {
        encode, decode,
        get: async (store, id, opts) => decode(store, await read(store, os => os.get(id)), opts),
        async thread(store, threadId) {
            const key = await tag(threadId);
            const rows = await decodeAll(store, await read(store, os => os.index('thread_tag').getAll(IDBKeyRange.only(key))));
            return rows.filter(row => row.thread_id === threadId);
        },
        countThread: async (store, threadId) => { const key = await tag(threadId); return read(store, os => os.index('thread_tag').count(IDBKeyRange.only(key))); },
        all: async (store, keep = () => true) => decodeAll(store, (await read(store, os => os.getAll())).filter(keep)),
        count: store => read(store, os => os.count()),
        /** [message_id, size] of every kept file. */
        async sizes() {
            const tx = db.transaction(FILE_STORE, 'readonly'), out = [];
            const cursor = tx.objectStore(FILE_STORE).index('size').openKeyCursor();
            cursor.onsuccess = () => { const row = cursor.result; if (row) { out.push([row.primaryKey, row.key]); row.continue(); } };
            await _settled(tx);
            return out;
        },
        /** Applies [{ store, put } | { store, del } | { store, clear: true }] in one transaction; false when it did not commit. */
        async write(ops) {
            if (!ops.length) return true;
            const rows = await Promise.all(ops.map(op => op.put ? encode(op.store, op.put) : null));
            let tx = null;
            try {
                tx = db.transaction([...new Set(ops.map(op => op.store))], 'readwrite');
                const settled = _settled(tx);
                settled.catch(() => {});
                ops.forEach((op, i) => {
                    const os = tx.objectStore(op.store);
                    if (op.put) os.put(rows[i]); else if (op.clear) os.clear(); else os.delete(op.del);
                });
                await settled;
                return true;
            } catch {
                // A request that throws leaves the earlier ones queued: abort so none commit.
                try { tx?.abort(); } catch { /* already finished */ }
                return false;
            }
        },
    };
}

function _withinFileCap(sizes, messageId, size) {
    let total = size, count = 1;
    for (const [id, bytes] of sizes) if (id !== messageId) { total += bytes; count++; }
    return total <= MAX_NATIVE_HISTORY_BYTES && count <= MAX_NATIVE_HISTORY_FILES;
}

const _hex = buffer => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');

/**
 * Rewrites every stored row from one sealing state to another, in one
 * transaction: plain to sealed when the app lock is turned on, sealed to plain
 * when it is turned off. Refuses if any row cannot be opened, so nothing is lost.
 */
export async function dmHistoryReseal(from, to) {
    return _exclusive(accountDbName(DB_NAME), async () => {
        const db = await _open(), source = _io(db, from || null), target = _io(db, to || null);
        const stores = [STORE, NATIVE_STATE, FILE_STORE], ops = stores.map(store => ({ store, clear: true }));
        for (const store of stores) {
            const tx = db.transaction(store, 'readonly'), request = tx.objectStore(store).getAll();
            await _settled(tx);
            for (const row of request.result) {
                const value = await source.decode(store, row);
                if (!value || store === FILE_STORE && !(value.blob instanceof Blob)) throw Error('history-reseal-unreadable');
                ops.push({ store, put: value });
            }
        }
        if (!await target.write(ops)) throw Error('history-reseal-storage');
        _directRestoreEpoch++;
        return true;
    });
}

// A DM file's decrypted bytes are kept here, on this device only: the gateway
// stores no DM file content (an E2E DM file is ciphertext it cannot read, and
// its history row is just "📎"). Larger files keep only their metadata and
// render as "not available on this device" after a reload.
export const MAX_FILE_B64 = 8 * 1024 * 1024;

// The file fields worth keeping for a history record (pure).
export function fileForRecord(file) {
    if (!file || typeof file !== 'object') return null;
    const out = {
        filename: String(file.filename || 'file'),
        mime_type: String(file.mime_type || 'application/octet-stream'),
        size: Number(file.size) || 0,
    };
    if (Number.isInteger(file.width) && Number.isInteger(file.height)) { out.width = file.width; out.height = file.height; }
    if (file.spoiler === true) out.spoiler = true;
    if (typeof file._podHash === 'string' && /^[a-f0-9]{64}$/.test(file._podHash)) out._podHash = file._podHash;
    if (typeof file._directHash === 'string' && /^[a-f0-9]{64}$/.test(file._directHash) && ['file', 'voice'].includes(file._directKind)) {
        out._directHash = file._directHash; out._directKind = file._directKind;
        if (file._directKind === 'voice' && Number.isInteger(file._directDurationMs) && file._directDurationMs >= 500 && file._directDurationMs <= 60000)
            out._directDurationMs = file._directDurationMs;
    }
    if (typeof file._nativeAsset === 'string' && file._nativeAsset.length > 0 && file._nativeAsset.length <= 4096) {
        out._nativeAsset = file._nativeAsset;
    } else if (typeof file.data_b64 === 'string' && (file.data_b64 || out.size === 0) && file.data_b64.length <= MAX_FILE_B64) {
        out.data_b64 = file.data_b64;
    } else {
        out.unavailable = true;
    }
    return out;
}

// A record without its file bytes (pure), for the pairing hand-off.
export function stripFileBytes(rec) {
    if (!rec || !rec.file) return rec;
    const { data_b64: _drop, _nativeAsset: _asset, ...meta } = rec.file;
    return { ...rec, file: { ...meta, unavailable: true } };
}

// Apply this device's cached copy of a DM message onto the copy the gateway
// returned in history (pure; mutates `existing`). Returns true when it changed.
export function applyLocalRecord(existing, rec) {
    if (!existing || !rec) return false;
    let changed = false;
    if (rec.sender_verified === true && existing.from_webid === rec.from_webid && !existing.sender_verified) {
        existing.sender_verified = true;
        changed = true;
    }
    if (existing.content !== rec.content) {
        // Local plaintext is authoritative: the server copy of an E2E DM
        // is ciphertext (stored as a plain string with no e2e flag), so
        // it can't be distinguished from plaintext — always prefer ours.
        existing.content = rec.content;
        existing.e2e = false;
        changed = true;
    }
    // An edit this device saw keeps its marker even when the gateway's row
    // has none (the sender's copy, or a row stored before the edit landed).
    if (rec.edited_at && !existing.edited_at) {
        existing.edited_at = rec.edited_at;
        changed = true;
    }
    if (rec.reply_to_id && !existing.reply_to_id) {
        existing.reply_to_id = rec.reply_to_id;
        changed = true;
    }
    if (rec.file && existing.from_webid === rec.from_webid && existing.thread_id === rec.thread_id && validNativeMessageRef(rec.native_ref)) {
        for (const field of ['native_ref', 'native_edit_seq', 'native_edit_action', 'native_edit_parent']) {
            if (rec[field] !== undefined && JSON.stringify(existing[field]) !== JSON.stringify(rec[field])) {
                existing[field] = rec[field]; changed = true;
            }
        }
    }
    if (rec.from_webid === existing.from_webid && rec.thread_id === existing.thread_id && validNativeMessageRef(rec.native_reply_ref)
        && rec.native_reply_actor === rec.from_webid) {
        for (const field of ['native_reply_ref', 'native_reply_actor', 'native_reply_unavailable']) {
            if (JSON.stringify(existing[field]) !== JSON.stringify(rec[field])) { existing[field] = rec[field]; changed = true; }
        }
    }
    // The gateway has no DM file bytes; show the copy this device kept.
    if (rec.file && !existing.file?.data_b64 && (rec.file.data_b64 || !existing.file)) {
        existing.file = rec.file;
        changed = true;
    }
    return changed;
}

function _recordForMessage(msg, opts = {}) {
    return {
        message_id: msg.message_id,
        thread_id: msg.thread_id,
        from_webid: msg.from_webid || '',
        from_display_name: msg.from_display_name || '',
        content: msg.content != null ? String(msg.content) : '',
        timestamp: msg.timestamp || new Date().toISOString(),
        reply_to_id: msg.reply_to_id || null,
        ...(validNativeMessageRef(msg.native_reply_ref) && typeof msg.native_reply_actor === 'string'
            && /^did:key:[A-Za-z0-9_-]{1,2040}$/.test(msg.native_reply_actor) && msg.native_reply_actor === msg.from_webid
            ? { native_reply_ref: { ...msg.native_reply_ref }, native_reply_actor: msg.native_reply_actor,
                native_reply_unavailable: msg.native_reply_unavailable === true } : {}),
        ...(msg.sender_verified === true ? { sender_verified: true } : {}),
        ...(msg.edited_at ? { edited_at: msg.edited_at } : {}),
        ...(validNativeMessageRef(msg.native_ref) ? { native_ref: { ...msg.native_ref } } : {}),
        ...(validNativeMessageRef(msg.native_ref) && Number.isSafeInteger(msg.native_edit_seq) && msg.native_edit_seq >= 1 && msg.native_edit_seq <= 100
            && typeof msg.native_edit_action === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(msg.native_edit_action)
            && typeof msg.native_edit_parent === 'string' && /^[a-f0-9]{64}$/.test(msg.native_edit_parent)
            ? { native_edit_seq: msg.native_edit_seq, native_edit_action: msg.native_edit_action, native_edit_parent: msg.native_edit_parent } : {}),
        ...(Array.isArray(msg.edits) && msg.edits.length ? { edits: msg.edits.slice(-MAX_EDITS) } : {}),
        ...(msg.file ? { file: fileForRecord(msg.file) } : {}),
        ...(opts.delivery ? { delivery: opts.delivery } : {}),
        ...(opts.outbox ? { outbox_id: msg.message_id } : {}),
    };
}


// Persist one DM message's PLAINTEXT. `msg` must have message_id, thread_id,
// content (plaintext), from_webid, timestamp; reply_to_id/from_display_name
// optional. Silently no-ops if the record isn't a usable DM message or IDB fails.
// Returns true when there is nothing durable to keep (history off, or an
// intentionally-skipped ciphertext/placeholder) OR the write committed, and
// false only when an enabled write actually failed — so a caller that must not
// discard the source (a consumed pod drop) can tell a real failure from a no-op.
// opts.delivery ('pending') marks our own just-sent DM as not yet delivered; it
// is taken only from this argument, never from the message itself.
export async function dmHistorySave(msg, opts = {}) {
    if (!_enabled) return !opts.requireFile;
    if (!msg || !msg.message_id || !msg.thread_id) return !opts.requireFile;
    // Never persist ciphertext or undecryptable placeholders.
    if (msg.e2e) return !opts.requireFile;
    if (msg.content === '[could not decrypt]' || msg.content === '[decryption error]') return !opts.requireFile;
    const name = accountDbName(DB_NAME);
    const current = () => name === accountDbName(DB_NAME) && (!opts.current || opts.current()) && (!opts.requireFile || _enabled);
    try {
        return await _session(async io => {
            if (!current()) return false;
            const state = await io.get(NATIVE_STATE, msg.message_id);
            if (!current() || state && (state.thread_id !== msg.thread_id || state.from_webid !== msg.from_webid)) return false;
            if (!state?.deletedLocal && !state?.deletedEveryone) {
                const record = _recordForMessage(msg, opts);
                if (msg.file) {
                    const cached = await io.get(FILE_STORE, msg.message_id, { bytes: false });
                    if (cached?.from_webid === msg.from_webid && cached.size === record.file?.size) {
                        record.file._nativeAsset = msg.message_id;
                        delete record.file.data_b64; delete record.file.unavailable;
                    }
                }
                if (!current() || !await io.write([{ store: STORE, put: record }])) return false;
            }
            await _enforceCap(io, msg.thread_id);
            if (!current()) return false;
            return opts.requireFile ? await _retainedFile(io, msg, current) : true;
        });
    } catch (_) { return false; /* best-effort cache; report failure to callers that care */ }
}

// Native chunk finalization needs actual bytes beyond the ordinary 8 MiB
// base64 retention cap. Commit the Blob and its history reference together.
// A disabled/full/failed store is not a full-file receive commit.
export async function dmHistorySaveFile(msg, blob, { current = () => true } = {}) {
    if (!_enabled || !current() || !(blob instanceof Blob) || blob.size < 1 || blob.size > 25 * 1024 * 1024
        || typeof msg?.message_id !== 'string' || !msg.message_id || msg.message_id.length > 4096
        || typeof msg.thread_id !== 'string' || !msg.thread_id || msg.thread_id.length > 4096
        || typeof msg.from_webid !== 'string' || !msg.from_webid || msg.from_webid.length > 2048
        || msg.e2e === true || !msg.file || msg.file.size !== blob.size) return false;
    const name = accountDbName(DB_NAME), callerCurrent = current;
    current = () => _enabled && callerCurrent() && name === accountDbName(DB_NAME);
    try {
        const bytes = await blob.arrayBuffer();
        if (!current()) return false;
        const digest = _hex(await crypto.subtle.digest('SHA-256', bytes));
        if (!current()) return false;
        return await _session(async io => {
            if (!current()) return false;
            const state = await io.get(NATIVE_STATE, msg.message_id);
            if (!current() || state && (state.thread_id !== msg.thread_id || state.from_webid !== msg.from_webid)) return false;
            if (!state?.deletedLocal && !state?.deletedEveryone) {
                const existing = await io.get(FILE_STORE, msg.message_id, { bytes: false });
                if (existing && (existing.digest !== digest || existing.from_webid !== msg.from_webid || existing.size !== blob.size)) return false;
                if (!_withinFileCap(await io.sizes(), msg.message_id, blob.size)) return false;
                const old = await io.get(STORE, msg.message_id);
                if (!current() || old && old.from_webid !== msg.from_webid) return false;
                const ops = [];
                if (!existing) ops.push({ store: FILE_STORE, put: { message_id: msg.message_id, from_webid: msg.from_webid, size: blob.size, digest, blob } });
                // Retrying a completed file must not overwrite later edits.
                if (!existing || old?.file?._nativeAsset !== msg.message_id) {
                    ops.push({ store: STORE, put: _recordForMessage({ ...msg, file: { ...msg.file, _nativeAsset: msg.message_id } }) });
                }
                if (!await io.write(ops)) return false;
            }
            if (!current()) return false;
            await _enforceCap(io, msg.thread_id);
            return current() && await _retainedFile(io, msg, current, digest);
        });
    } catch { return false; }
}

// Capture only local history identity and deletion ownership, not a stale copy
// of the caption. The repair transaction merges into the latest matching row.
export async function dmHistoryDirectRestoreSnapshot(messageId, { current = () => true } = {}) {
    const name = accountDbName(DB_NAME), epoch = _directRestoreEpoch;
    if (!_enabled || !current()) return null;
    try {
        const exists = await _session(async io => !!await io.get(STORE, messageId));
        return _enabled && current() && name === accountDbName(DB_NAME) && epoch === _directRestoreEpoch ? { name, epoch, exists } : null;
    } catch { return null; }
}
export function dmHistoryDirectRestoreCurrent(snapshot) {
    return _enabled && snapshot?.name === accountDbName(DB_NAME) && snapshot.epoch === _directRestoreEpoch;
}
export async function dmHistoryRestoreDirectFile(msg, blob, { expected, current: callerCurrent = () => true } = {}) {
    const name = accountDbName(DB_NAME), current = () => _enabled && callerCurrent() && name === accountDbName(DB_NAME)
        && expected?.name === name && expected.epoch === _directRestoreEpoch;
    const file = msg?.file;
    if (!current() || !(blob instanceof Blob) || blob.size > DIRECT_FILE_BYTES || blob.size !== file?.size
        || !/^[a-f0-9]{64}$/.test(file?._directHash || '') || !['file', 'voice'].includes(file?._directKind)
        || !msg.message_id || !msg.thread_id || !msg.from_webid || msg.e2e === true) return false;
    try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!current() || isBlockedMagic(bytes)) return false;
        const digest = _hex(await crypto.subtle.digest('SHA-256', bytes));
        if (!current() || digest !== file._directHash) return false;
        return await _session(async io => {
            if (!current()) return false;
            const previous = await io.get(STORE, msg.message_id), state = await io.get(NATIVE_STATE, msg.message_id);
            const asset = await io.get(FILE_STORE, msg.message_id, { bytes: false });
            if (!current() || state?.deletedLocal || state?.deletedEveryone || expected.exists && !previous
                || asset && asset.from_webid !== msg.from_webid) return false;
            const known = previous?.file;
            if (previous && (previous.thread_id !== msg.thread_id || previous.from_webid !== msg.from_webid || previous.e2e === true || !known
                || ['filename', 'mime_type', 'size', '_directHash', '_directKind', '_directDurationMs'].some(field => known[field] !== file[field]))) return false;
            if (!_withinFileCap(await io.sizes(), msg.message_id, blob.size) || !current()) return false;
            const record = previous || _recordForMessage(msg), replacement = { ...(previous?.file || file), _nativeAsset: msg.message_id };
            delete replacement.data_b64; delete replacement.unavailable;
            if (!await io.write([
                { store: FILE_STORE, put: { message_id: msg.message_id, from_webid: msg.from_webid, size: blob.size, digest, blob } },
                { store: STORE, put: { ...record, file: replacement } },
            ])) return false;
            return current() && await _retainedFile(io, msg, current, digest, true);
        });
    } catch { return false; }
}

// Retention or a concurrent clear can remove a just-written message. A native
// file ACK requires the bytes/reference still to exist, not merely a prior put.
async function _retainedFile(io, msg, current, digest = null, requirePresent = false) {
    try {
        const state = await io.get(NATIVE_STATE, msg.message_id), record = await io.get(STORE, msg.message_id);
        const known = await io.get(FILE_STORE, msg.message_id, { bytes: false });
        const file = record?.file;
        if (current() && state?.thread_id === msg.thread_id && state.from_webid === msg.from_webid
            && (state.deletedLocal || state.deletedEveryone)) return !requirePresent;
        if (!current() || record?.from_webid !== msg.from_webid || !file || file.size !== msg.file?.size) return false;
        return digest ? file._nativeAsset === msg.message_id && known?.digest === digest && known.from_webid === msg.from_webid
            && known.blobSize === msg.file.size
            : typeof file.data_b64 === 'string' && file.data_b64 === msg.file.data_b64;
    } catch { return false; }
}

async function _hydrateFile(io, rec, current) {
    if (!rec?.file?._nativeAsset) return rec;
    const unavailable = value => ({ ...value, file: { ...value.file, unavailable: true } });
    try {
        if (!current()) return null;
        const row = await io.get(FILE_STORE, rec.file._nativeAsset).catch(() => null);
        if (!current()) return null;
        if (!row || !(row.blob instanceof Blob) || row.blob.size !== row.size || row.message_id !== rec.message_id || row.from_webid !== rec.from_webid || row.size !== rec.file.size) {
            return unavailable(rec);
        }
        const bytes = new Uint8Array(await row.blob.arrayBuffer());
        if (!current()) return null;
        const digest = _hex(await crypto.subtle.digest('SHA-256', bytes));
        if (!current()) return null;
        if (digest !== row.digest) return unavailable(rec);
        const live = await io.get(STORE, rec.message_id).catch(() => null);
        if (!current() || !live) return null;
        if (live.from_webid !== row.from_webid || live.file?._nativeAsset !== row.message_id || live.file.size !== row.size) return unavailable(live);
        const chunks = [];
        for (let offset = 0; offset < bytes.length; offset += 32768) chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
        const file = { ...live.file, data_b64: btoa(chunks.join('')) }; delete file.unavailable;
        return { ...live, file };
    } catch { return current() ? unavailable(rec) : null; }
}

// Given all rows for a thread and a cap, return the message_ids to evict
// (the oldest, keeping the newest `cap`). Pure — unit-tested directly.
export function planEviction(rows, cap = MAX_PER_THREAD) {
    if (!Array.isArray(rows) || rows.length <= cap) return [];
    const sorted = rows.slice().sort((a, b) =>
        (a.timestamp || '').localeCompare(b.timestamp || ''));
    return sorted.slice(0, rows.length - cap).map((r) => r.message_id);
}

// Trim a thread to MAX_PER_THREAD. Uses a cheap index count first so the O(n)
// scan+delete only runs when actually over the cap.
async function _enforceCap(io, threadId) {
    try {
        if (await io.countThread(STORE, threadId) <= MAX_PER_THREAD) return;
        const doomed = planEviction(await io.thread(STORE, threadId), MAX_PER_THREAD);
        await io.write(doomed.flatMap(id => [{ store: STORE, del: id }, { store: FILE_STORE, del: id }]));
    } catch { /* retried on the next write */ }
}

// Wipe the entire local DM-history store (Settings → "Clear DM history").
export async function dmHistoryClearAll() {
    _directRestoreEpoch++;
    const name = accountDbName(DB_NAME);
    const current = () => name === accountDbName(DB_NAME);
    try {
        return await _session(async io => current() && await io.write([{ store: STORE, clear: true }, { store: FILE_STORE, clear: true }]) && current(),
            { keyless: true });
    } catch { return false; }
}

// Return stored plaintext messages for a thread, oldest-first. [] on any failure.
export async function dmHistoryLoad(threadId, limit = 500) {
    if (!threadId) return [];
    const name = accountDbName(DB_NAME), current = () => name === accountDbName(DB_NAME);
    try {
        return await _session(async io => {
            const rows = await io.thread(STORE, threadId);
            rows.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
            const selected = limit ? rows.slice(-limit) : rows;
            const hydrated = await Promise.all(selected.map(row => _hydrateFile(io, row, current)));
            return current() ? hydrated.filter(Boolean) : [];
        });
    } catch (_) {
        return [];
    }
}

// This device's cached copy of one DM message, or null.
export async function dmHistoryGet(messageId, { hydrate = true } = {}) {
    if (!messageId) return null;
    const name = accountDbName(DB_NAME), current = () => name === accountDbName(DB_NAME);
    try {
        return await _session(async io => {
            const rec = await io.get(STORE, messageId).catch(() => null);
            return current() ? hydrate ? await _hydrateFile(io, rec, current) : rec : null;
        });
    } catch (_) {
        return null;
    }
}

// Our own sent DM's delivery state on its cached record: 'pending' or 'failed'
// until the drop is confirmed, then cleared (null). The flag survives a thread
// switch and a reload, so an undelivered message never looks sent. No-op when
// the message is not cached.
export async function dmHistorySetDelivery(messageId, delivery) {
    if (!messageId) return;
    try {
        return await _session(async io => {
            const rec = await io.get(STORE, messageId);
            if (!rec || (rec.delivery || null) === (delivery || null)) return true;
            if (delivery) rec.delivery = delivery; else delete rec.delivery;
            return io.write([{ store: STORE, put: rec }]);
        });
    } catch (_) { return false; }
}

// Cached DMs still flagged undelivered, oldest first.
export async function dmHistoryUndelivered(limit = 200) {
    try {
        const rows = (await _session(io => io.all(STORE, row => !!row?.delivery))).filter(row => row.delivery);
        rows.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
        return rows.slice(-limit);
    } catch (_) { return []; }
}

// True when every word of `query` appears in `text`, ignoring case (pure).
// This is how the cached DM plaintext is searched: the gateway only holds
// ciphertext for E2E DMs, so it cannot.
export function matchesQuery(text, query) {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    const hay = String(text || '').toLowerCase();
    return words.every((w) => hay.includes(w));
}

// Cached DM messages matching `query`, newest first, without file bytes.
export async function dmHistorySearch(query, limit = 50) {
    if (!String(query || '').trim()) return [];
    try {
        const rows = (await _session(io => io.all(STORE))).filter(row => matchesQuery(row.content, query));
        rows.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
        return rows.slice(0, limit).map(stripFileBytes);
    } catch (_) {
        return [];
    }
}

// Remove one message (on delete) — keep the local cache consistent.
export async function dmHistoryDelete(messageId) {
    if (!messageId) return;
    _directRestoreEpoch++;
    try {
        await _session(io => io.write([{ store: STORE, del: messageId }, { store: FILE_STORE, del: messageId }]), { keyless: true });
    } catch (_) { /* ignore */ }
}

// Remove a thread's cached messages older than a cutoff — disappearing-message
// expiry. Without this, "disappeared" DMs lived on in the local plaintext cache
// and re-rendered on the next open (the merge is local-always-wins). With
// sinceIso, messages sent before the timer was turned on are kept.
export function isExpired(timestamp, beforeIso, sinceIso = '') {
    const ts = timestamp || '';
    return ts < beforeIso && (!sinceIso || ts >= sinceIso);
}

export async function dmHistoryDeleteBefore(threadId, beforeIso, sinceIso = '') {
    if (!threadId || !beforeIso) return;
    try {
        await _session(async io => {
            const doomed = (await io.thread(STORE, threadId)).filter(row => isExpired(row.timestamp, beforeIso, sinceIso)).map(row => row.message_id);
            if (doomed.length) _directRestoreEpoch++;
            await io.write(doomed.flatMap(id => [{ store: STORE, del: id }, { store: FILE_STORE, del: id }]));
        });
    } catch (_) { /* ignore */ }
}

// Remove ALL cached messages for a thread — on contact removal/revoke/block, so
// a removed contact's plaintext DMs don't linger locally.
export async function dmHistoryDeleteThread(threadId) {
    if (!threadId) return;
    _directRestoreEpoch++;
    try {
        await _session(async io => {
            const ids = (await io.thread(STORE, threadId)).map(row => row.message_id);
            await io.write(ids.flatMap(id => [{ store: STORE, del: id }, { store: FILE_STORE, del: id }]));
        });
    } catch (_) { /* ignore */ }
}

// Export the most recent messages across all threads, for handing to a newly
// paired device over the (safety-code-authenticated) pairing channel so it
// starts with history instead of a blank slate. Bounded so it fits one relay
// message. Returns a plain array of records (newest-biased, chronological).
export async function dmHistoryExportRecent(maxPerThread = 40, maxTotal = 400) {
    try {
        const rows = await _session(io => io.all(STORE));
        const byThread = new Map();
        for (const r of rows) {
            const arr = byThread.get(r.thread_id) || [];
            arr.push(r); byThread.set(r.thread_id, arr);
        }
        let picked = [];
        for (const arr of byThread.values()) {
            arr.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
            picked = picked.concat(arr.slice(-maxPerThread));  // newest per thread
        }
        picked.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
        // File bytes would blow the one-message budget: the new device gets the
        // file's name and an explicit "not available on this device" state.
        return picked.slice(-maxTotal).map(stripFileBytes);  // newest overall if still over budget
    } catch (_) {
        return [];
    }
}

// A read-only transcript, separate from pairing and protocol recovery. Select
// fields explicitly so local file references, verification state and outbox
// metadata cannot become portable recovery instructions. Never return a partial
// result after a failed transaction, size limit or account change.
export async function dmHistoryExportTranscript({ current: callerCurrent = () => true } = {}) {
    const name = accountDbName(DB_NAME);
    const current = () => name === accountDbName(DB_NAME) && callerCurrent();
    if (!current()) throw Error('history-transcript-context');
    const records = await _session(io => io.all(STORE));
    if (!current()) throw Error('history-transcript-context');
    const encoder = new TextEncoder(), rows = [];
    let bytes = 0;
    for (const record of records) {
        if (!current()) throw Error('history-transcript-context');
        const row = {};
        for (const key of ['message_id', 'thread_id', 'from_webid', 'from_display_name', 'content', 'timestamp', 'reply_to_id', 'edited_at']) {
            if (typeof record[key] === 'string') row[key] = record[key];
        }
        if (record.file && typeof record.file === 'object') {
            row.file = { bytes_included: false };
            for (const key of ['filename', 'mime_type']) {
                if (typeof record.file[key] === 'string') row.file[key] = record.file[key];
            }
            if (Number.isSafeInteger(record.file.size) && record.file.size >= 0) row.file.size = record.file.size;
        }
        if (record.delivery === 'pending') row.delivery = 'pending';
        bytes += encoder.encode(JSON.stringify(row)).byteLength + 1;
        if (rows.length >= MAX_TRANSCRIPT_MESSAGES || bytes > MAX_TRANSCRIPT_BYTES) throw Error('history-transcript-limit');
        rows.push(row);
    }
    if (!current()) throw Error('history-transcript-context');
    return rows;
}

// Import records handed over at pairing time. Honors the enable switch and the
// per-thread cap (reuses dmHistorySave). Returns the count imported.
export async function dmHistoryImport(records, { current: callerCurrent = () => true } = {}) {
    const name = accountDbName(DB_NAME);
    const current = () => _enabled && name === accountDbName(DB_NAME) && callerCurrent();
    if (!_enabled) return 0;
    if (!Array.isArray(records) || !records.length) return 0;
    let n = 0;
    for (const r of records) {
        if (!r || !r.message_id || !r.thread_id) continue;
        if (!current()) return n;
        const saved = await dmHistorySave({ ...r, e2e: false }, { current });
        if (!current()) return n;
        if (saved) n++;
    }
    return n;
}

// Pure: apply an edit to a stored record. With `meta` ({edited_at,
// edited_by}) the previous text is kept in rec.edits for the edit-history view,
// which for an E2E DM cannot come from the gateway (it holds ciphertext).
export function applyEditToRecord(rec, newContent, meta) {
    const next = String(newContent);
    if (meta && rec.content !== next) {
        const edits = Array.isArray(rec.edits) ? rec.edits.slice() : [];
        edits.push({ prev_content: rec.content, edited_at: meta.edited_at || new Date().toISOString(), edited_by: meta.edited_by || '' });
        rec.edits = edits.slice(-MAX_EDITS);
        rec.edited_at = meta.edited_at || new Date().toISOString();
    }
    rec.content = next;
    return rec;
}

// Apply a previously authenticated/decrypted native action. The last action
// identity and caption commit in one transaction, without touching attachment
// bytes. A caller may acknowledge only a true result; missing originals,
// conflicts, disabled history and aborted writes must retain its receive job.
export async function dmHistoryApplyNativeEdit(plaintext, event, context, { current = () => true } = {}) {
    const body = decodeNativeEdit(plaintext, event);
    if (!body || !context || event.from_webid !== context.actorWebId || !_enabled || !current()) return false;
    const name = accountDbName(DB_NAME), callerCurrent = current;
    current = () => _enabled && callerCurrent() && name === accountDbName(DB_NAME);
    const id = `native:${context.actorWebId}:${body.ref.id}`;
    try {
        return await _session(async io => {
            if (!current()) return false;
            const state = await io.get(NATIVE_STATE, id), stored = await io.get(STORE, id);
            if (!current()) return false;
            if (state?.thread_id === context.threadId && state.from_webid === context.actorWebId
                && (state.deletedLocal || state.deletedEveryone)) return true;
            const rec = resolveNativeMessageRef(body.ref, { ...context, messages: [stored ?? undefined] });
            if (!rec) return false;
            const previous = rec.native_edit_seq ?? 0;
            if (previous === body.seq) {
                return rec.native_edit_action === body.action_id && rec.native_edit_parent === body.parent && rec.content === body.text && current();
            }
            if (!Number.isSafeInteger(previous) || previous < 0 || body.seq !== previous + 1
                || (previous > 0 && rec.native_edit_parent !== body.parent)) return false;
            applyEditToRecord(rec, body.text, { edited_by: context.actorWebId });
            rec.native_ref = nativeMessageRef(rec, context);
            rec.native_edit_seq = body.seq;
            rec.native_edit_action = body.action_id;
            rec.native_edit_parent = body.parent;
            return await io.write([{ store: STORE, put: rec }]) && current();
        });
    } catch { return false; }
}

// Repair only a retained reply's local quote link after its original arrives.
// Read metadata in the same account/transaction; do not hydrate, copy or invent
// a file, and do not rewrite delivery state or edited text.
export async function dmHistoryResolveNativeReply(messageId, context, { current = () => true } = {}) {
    if (!_enabled || !messageId || !context || !current()) return false;
    const name = accountDbName(DB_NAME), callerCurrent = current;
    current = () => _enabled && callerCurrent() && name === accountDbName(DB_NAME);
    try {
        return await _session(async io => {
            if (!current()) return false;
            const rec = await io.get(STORE, messageId);
            if (!current() || !rec || rec.thread_id !== context.threadId || rec.from_webid !== context.actorWebId
                || rec.native_reply_actor !== context.actorWebId || !validNativeMessageRef(rec.native_reply_ref)) return false;
            const target = nativeMessageIdForRef(rec.native_reply_ref, context);
            if (!target) return false;
            const original = await io.get(STORE, target);
            if (!current()) return false;
            const resolved = resolveNativeReply({ mid: rec.message_id, ref: rec.native_reply_ref, text: 'reference' },
                { ...context, messages: original ? [original] : [] });
            if (!resolved) return false;
            const result = { reply_to_id: resolved.reply_to_id, native_reply_unavailable: resolved.native_reply_unavailable };
            if ((rec.reply_to_id !== result.reply_to_id || rec.native_reply_unavailable !== result.native_reply_unavailable)
                && !await io.write([{ store: STORE, put: { ...rec, ...result } }])) return false;
            return current() ? result : false;
        });
    } catch { return false; }
}

// Earlier versions of one message, oldest first ([] when none are cached).
export async function dmHistoryGetEdits(messageId) {
    if (!messageId) return [];
    try {
        const rec = await _session(io => io.get(STORE, messageId));
        return rec && Array.isArray(rec.edits) ? rec.edits : [];
    } catch (_) { return []; }
}

// Update stored content (on edit).
export async function dmHistoryUpdateContent(messageId, newContent, meta = null) {
    if (!messageId) return;
    try {
        await _session(async io => {
            const rec = await io.get(STORE, messageId);
            if (rec) await io.write([{ store: STORE, put: applyEditToRecord(rec, newContent, meta) }]);
        });
    } catch (_) { /* ignore */ }
}

// Native action state shares a transaction with history and Blob cleanup. It
// contains no filename/caption/bytes and is not evicted with ordinary history.
async function _mutateNativeState(id, author, context, action, local, callerCurrent) {
    const name = accountDbName(DB_NAME);
    const current = () => (!local ? _enabled : true) && callerCurrent() && name === accountDbName(DB_NAME);
    if (!current()) return false;
    try {
        return await _session(async io => {
            if (!current()) return false;
            const previous = await io.get(NATIVE_STATE, id), record = await io.get(STORE, id);
            if (!current()) return false;
            if (previous && (previous.thread_id !== context.threadId || previous.from_webid !== author)
                || record && (record.thread_id !== context.threadId || record.from_webid !== author)) return false;
            if (local && !previous?.deletedLocal && !nativeMessageRef(record ?? undefined, context)) return false;
            if (!previous && await io.count(NATIVE_STATE) >= MAX_NATIVE_STATE) return false;
            const state = previous || { message_id: id, thread_id: context.threadId, from_webid: author };
            if (local || action.op === 'delete') {
                state[local ? 'deletedLocal' : 'deletedEveryone'] = true;
                if (!local) state.deleteMid ||= action.mid;
                if (state.deletedEveryone && state.pin) state.pin = { ...state.pin, active: false };
                return await io.write([{ store: NATIVE_STATE, put: state }, { store: STORE, del: id }, { store: FILE_STORE, del: id }]) && current();
            }
            if (state.deletedEveryone) return current();
            const before = state.pin;
            // Lamport clock + opaque action id is stable across each
            // gateway/browser actor alias, unlike a WebID tie-breaker.
            if (before && (before.clock > action.clock || before.clock === action.clock && before.mid > action.mid)) return current();
            if (before && before.clock === action.clock && before.mid === action.mid) {
                return before.active === (action.op === 'pin') && before.actor === context.actorWebId && current();
            }
            state.pin = { clock: action.clock, mid: action.mid, active: action.op === 'pin', actor: context.actorWebId };
            return await io.write([{ store: NATIVE_STATE, put: state }]) && current();
        });
    } catch { return false; }
}

export async function dmHistoryApplyNativeAction(body, context, { current = () => true } = {}) {
    if (!validNativeAction(body)) return false;
    const id = nativeMessageIdForRef(body.ref, context);
    if (!id) return false;
    const author = body.ref.author === 'actor' ? context.actorWebId
        : context.actorWebId === context.selfWebId ? context.peerWebId : context.selfWebId;
    return _mutateNativeState(id, author, { ...context }, { ...body }, false, current);
}

export async function dmHistoryDeleteNativeLocal(messageId, context, { current = () => true } = {}) {
    if (typeof messageId !== 'string' || !context || !current()) return false;
    const match = /^native:(did:key:[A-Za-z0-9_-]{1,2040}):([A-Za-z0-9_-]{1,128})$/.exec(messageId);
    if (!match || ![context.selfWebId, context.peerWebId].includes(match[1])
        || !nativeMessageIdForRef({ v: 1, kind: 'native_file', id: match[2], author: 'actor' }, { ...context, actorWebId: context.selfWebId })) return false;
    return _mutateNativeState(messageId, match[1], { ...context }, null, true, current);
}

export async function dmHistoryNativeState(context, { current: callerCurrent = () => true } = {}) {
    context = { ...context };
    if (!nativeMessageIdForRef({ v: 1, kind: 'native_file', id: 'probe', author: 'actor' },
        { ...context, actorWebId: context?.selfWebId })) return false;
    const name = accountDbName(DB_NAME), current = () => callerCurrent() && name === accountDbName(DB_NAME);
    if (!current()) return false;
    try {
        return await _session(async io => {
            const rows = await io.thread(NATIVE_STATE, context.threadId);
            return current() ? rows.filter(row => [context.selfWebId, context.peerWebId].includes(row.from_webid)) : false;
        });
    } catch { return false; }
}
