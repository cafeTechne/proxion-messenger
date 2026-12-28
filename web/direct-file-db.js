import { directRowCodec, directRowKeys, sealStores, sealPlainRows } from './direct-file-seal.js';

// Shared additive schema for sources, protected controls and receive checkpoints.
export const DIRECT_FILE_DATABASE = 'proxion-direct-files-v1';
export const DIRECT_FILE_DB_VERSION = 6;
export const DIRECT_CONTROL_LIMIT = 128;
export const DIRECT_SOURCE_REPORT_LIMIT = 16;
function openDirectFileDatabase(dbApi) {
    return new Promise((resolve, reject) => {
        let blocked = false;
        const request = dbApi.open(DIRECT_FILE_DATABASE, DIRECT_FILE_DB_VERSION);
        request.onupgradeneeded = () => {
            const database = request.result;
            for (const name of ['sources', 'controls']) if (!database.objectStoreNames.contains(name)) database.createObjectStore(name, { keyPath: 'key' }).createIndex('scope', 'scope');
            if (!database.objectStoreNames.contains('inbox')) {
                const inbox = database.createObjectStore('inbox', { keyPath: 'key' }); inbox.createIndex('scope', 'scope'); inbox.createIndex('owner', 'owner');
            }
            if (!database.objectStoreNames.contains('checkpoints')) {
                const checkpoints = database.createObjectStore('checkpoints', { keyPath: 'key' }); checkpoints.createIndex('scope', 'scope'); checkpoints.createIndex('owner', 'owner');
            }
            if (!database.objectStoreNames.contains('checkpoint_chunks')) database.createObjectStore('checkpoint_chunks', { keyPath: 'key' }).createIndex('transfer', 'transfer');
            if (!database.objectStoreNames.contains('reconnects')) database.createObjectStore('reconnects', { keyPath: 'key' }).createIndex('transfer', 'transfer');
            if (!database.objectStoreNames.contains('archives')) {
                const archives = database.createObjectStore('archives', { keyPath: 'key' });
                archives.createIndex('owner', 'owner'); archives.createIndex('peerDate', ['peer', 'compactedAt']);
                archives.createIndex('lookup', ['peer', 'transferId']); archives.createIndex('events', 'events', { multiEntry: true });
            }
            if (!database.objectStoreNames.contains('replays')) database.createObjectStore('replays', { keyPath: 'key' }).createIndex('owner', 'owner');
            const archives = request.transaction.objectStore('archives');
            if (!archives.indexNames.contains('original')) archives.createIndex('original', 'original');
            if (!database.objectStoreNames.contains('repairs')) {
                const repairs = database.createObjectStore('repairs', { keyPath: 'key' });
                repairs.createIndex('owner', 'owner'); repairs.createIndex('original', 'original'); repairs.createIndex('active', ['owner', 'activeUntil']);
            }
            if (!database.objectStoreNames.contains('repair_checkpoints')) {
                const checkpoints = database.createObjectStore('repair_checkpoints', { keyPath: 'key' });
                checkpoints.createIndex('owner', 'owner'); checkpoints.createIndex('scope', 'scope'); checkpoints.createIndex('request', 'request');
            }
            if (!database.objectStoreNames.contains('repair_chunks')) database.createObjectStore('repair_chunks', { keyPath: 'key' }).createIndex('transfer', 'transfer');
        };
        request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
        request.onerror = () => reject(request.error);
        request.onblocked = () => { blocked = true; reject(Error('Direct file database blocked')); };
    });
}

export async function directFileTransaction(dbApi, tables, mode, work, current = () => true) {
    if (!current() || !dbApi) throw Error('Direct file storage unavailable');
    const sealer = directFileSealer(), keys = sealer && await unlockRows(dbApi, sealer);
    const db = await openDirectFileDatabase(dbApi);
    const codec = keys ? directRowCodec(keys) : null;
    try {
        if (!current()) throw Error('Direct file context changed');
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(tables, mode), stores = Array.isArray(tables)
                ? Object.fromEntries(tables.map(name => [name, tx.objectStore(name)])) : tx.objectStore(tables);
            let result, problem;
            const fail = error => { problem = error; try { tx.abort(); } catch { /* Already settled. */ } };
            tx.oncomplete = () => current() ? resolve(result) : reject(Error('Direct file context changed'));
            tx.onerror = tx.onabort = () => reject(problem || tx.error || Error('Direct file storage failed'));
            try { work(codec ? sealStores(tables, stores, codec) : stores, value => { result = value; }, fail, current); } catch (error) { fail(error); }
        });
    } finally { db.close(); codec?.dispose(); }
}

// Row keys for the unlocked account. The first use also encrypts any rows that
// were stored plain.
const _rows = new Map(); // dbApi -> { keys, ready }
function unlockRows(dbApi, sealer) {
    if (!_rows.has(dbApi)) {
        const entry = {};
        entry.ready = (async () => {
            const keys = await directRowKeys(sealer), db = await openDirectFileDatabase(dbApi), codec = directRowCodec(keys);
            try {
                await new Promise((resolve, reject) => {
                    const tables = [...db.objectStoreNames], tx = db.transaction(tables, 'readwrite');
                    tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error || Error('Direct file storage failed'));
                    sealPlainRows(tables, Object.fromEntries(tables.map(name => [name, tx.objectStore(name)])), codec);
                });
            } finally { db.close(); codec.dispose(); }
            entry.keys = keys;
            return keys;
        })();
        entry.ready.catch(() => { if (_rows.get(dbApi) === entry) _rows.delete(dbApi); });
        _rows.set(dbApi, entry);
    }
    return _rows.get(dbApi).ready;
}
function forgetRowKeys() {
    for (const { keys } of _rows.values()) { keys?.enc.fill(0); keys?.mac.fill(0); }
    _rows.clear();
}

// File bytes kept by the direct-file stores (a source waiting to be sent, the
// received prefix of a transfer, a repair in progress) are sealed under App
// Lock: AES-256-GCM via the App Lock sealer, bound to the row key. A chunk's
// digest is stored as an HMAC tag of the plain digest, so it cannot be matched
// against a known file either. Rows from before stay readable as plain bytes
// and are sealed at unlock (resealDirectFileBytes).
const sha256Hex = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');

let _sealer = null, _required = false;
export function directFileSetSealer(sealer, { required = !!sealer } = {}) {
    if ((sealer || null) !== _sealer) forgetRowKeys();
    _sealer = sealer || null;
    _required = !!sealer || !!required;
}
/** The sealer for one operation (null in tests without App Lock); throws while locked. */
export function directFileSealer() {
    if (_required && !_sealer) throw Object.assign(Error('Direct file storage locked'), { code: 'direct_locked' });
    return _sealer;
}

const SOURCE = 'direct-file-source', CHUNK = 'direct-file-chunk';

/** Stored form of `bytes` (an ArrayBuffer): sealed bytes under a sealer, else the bytes. */
export async function sealDirectBytes(sealer, bytes, purpose, id) {
    return sealer ? sealer.sealBytes(new Uint8Array(bytes), purpose, String(id)) : bytes;
}
/** The plain ArrayBuffer of a stored value, or null when it cannot be opened. */
export async function openDirectBytes(sealer, stored, purpose, id) {
    if (stored instanceof ArrayBuffer) return stored;
    if (!(stored instanceof Uint8Array) || !sealer) return null;
    const plain = await sealer.openBytes(stored, purpose, String(id));
    return plain ? plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) : null;
}
/** The digest stored next to a chunk: plain for plain bytes, an HMAC tag for sealed ones. */
export async function directChunkDigest(sealer, plainDigest, sealed = !!sealer) {
    if (!sealed) return plainDigest;
    if (!sealer) throw Object.assign(Error('Direct file storage locked'), { code: 'direct_locked' });
    return sealer.tag('direct-file-chunk:' + plainDigest);
}

/** Seals a chunk row's bytes and digest before it is stored. */
export async function sealChunkRow(sealer, row, plainDigest) {
    return { ...row, bytes: await sealDirectBytes(sealer, row.bytes, CHUNK, row.key), digest: await directChunkDigest(sealer, plainDigest) };
}
/** The plain bytes of a stored chunk row and whether its digest matches; null when unreadable. */
export async function openChunkRow(sealer, row, digestOf) {
    const sealed = row.bytes instanceof Uint8Array;
    const bytes = await openDirectBytes(sealer, row.bytes, CHUNK, row.key);
    if (!bytes) return null;
    return { bytes, digestOk: await directChunkDigest(sealer, await digestOf(bytes), sealed) === row.digest };
}

/** Seals a source row's file bytes (`blob`) before it is stored. */
export async function sealSourceRow(sealer, row, bytes) {
    if (!sealer) return row;
    const { blob: _blob, ...rest } = row;
    return { ...rest, sealedBlob: await sealDirectBytes(sealer, bytes, SOURCE, row.key) };
}
/** A stored source row with its file bytes as a Blob again; null when they cannot be opened. */
export async function openSourceRow(sealer, row) {
    if (!row || row.sealedBlob === undefined) return row;
    const bytes = await openDirectBytes(sealer, row.sealedBlob, SOURCE, row.key);
    if (!bytes) return null;
    const { sealedBlob: _sealed, ...rest } = row;
    return { ...rest, blob: new Blob([bytes], { type: row.file?.mime || '' }) };
}

/**
 * Seals source blobs and chunk bytes still stored plain. Each row is written
 * back only if it is still the plain row that was read.
 */
export async function resealDirectFileBytes(dbApi, sealer, digestOf = sha256Hex) {
    if (!sealer || !dbApi) return false;
    const tables = ['sources', 'checkpoint_chunks', 'repair_chunks'];
    const rows = await directFileTransaction(dbApi, tables, 'readonly', (stores, done) => {
        const out = {}; let left = tables.length;
        for (const name of tables) {
            const request = stores[name].getAll();
            request.onsuccess = () => { out[name] = request.result || []; if (!--left) done(out); };
        }
    });
    const updates = [];
    for (const row of rows.sources) {
        if (!(row.blob instanceof Blob)) continue;
        updates.push({ table: 'sources', key: row.key, next: await sealSourceRow(sealer, row, await row.blob.arrayBuffer()) });
    }
    for (const table of ['checkpoint_chunks', 'repair_chunks']) {
        for (const row of rows[table]) {
            if (!(row.bytes instanceof ArrayBuffer)) continue;
            updates.push({ table, key: row.key, next: await sealChunkRow(sealer, row, await digestOf(row.bytes)) });
        }
    }
    if (!updates.length) return true;
    await directFileTransaction(dbApi, tables, 'readwrite', (stores, done) => {
        let left = updates.length;
        for (const u of updates) {
            const request = stores[u.table].get(u.key);
            request.onsuccess = () => {
                const now = request.result;
                const stillPlain = u.table === 'sources' ? now?.blob instanceof Blob : now?.bytes instanceof ArrayBuffer;
                if (stillPlain) stores[u.table].put(u.next);
                if (!--left) done(true);
            };
        }
    });
    return true;
}
