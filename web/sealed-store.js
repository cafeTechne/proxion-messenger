// Shared IndexedDB sealing helpers for app-lock at-rest encryption.
// WebCrypto is async and IndexedDB transactions auto-commit when callbacks
// return, so sealed read-modify-write runs under an exclusive lock:
// read tx -> async crypto -> one atomic write tx.

const _queues = new Map();

/** Runs `work` exclusively for `lockName` (Web Locks across tabs, queue fallback in Node/tests). */
export function exclusive(lockName, work) {
    const locks = globalThis.navigator?.locks;
    if (locks?.request) return locks.request(lockName, () => work());
    const run = (_queues.get(lockName) || Promise.resolve()).then(() => work());
    const done = run.then(() => {}, () => {});
    _queues.set(lockName, done);
    done.then(() => { if (_queues.get(lockName) === done) _queues.delete(lockName); });
    return run;
}

/** Resolves when an IndexedDB transaction completes, or rejects on abort/error. */
export function settled(tx, errorLabel = 'storage-error') {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error || Error(errorLabel));
    });
}

/**
 * Low-level sealed store I/O for a single IndexedDB object store.
 * When `sealer` is null, rows are stored and read as plain objects.
 * When `sealer` is set, rows store `{ [keyField], ...clearFields, ...indexTags, sealed }`.
 */
export function createSealedIo(db, {
    store,
    purpose,
    keyField = 'id',
    clearFields = [],
    sealer = null,
    encodeKey = null,
    encodeIndexes = null,
    errorLabel = 'storage-error',
}) {
    async function encode(value) {
        if (!sealer) return value;
        const id = encodeKey ? await encodeKey(value, sealer) : value[keyField];
        const aadId = Array.isArray(id) ? JSON.stringify(id) : String(id);
        const row = {
            [keyField]: id,
            sealed: await sealer.seal(value, purpose, aadId),
        };
        for (const field of clearFields) {
            if (value[field] !== undefined) row[field] = value[field];
        }
        if (encodeIndexes) Object.assign(row, await encodeIndexes(value, sealer));
        return row;
    }

    async function decode(row) {
        if (!row) return null;
        if (row.sealed === undefined) return row;
        if (!sealer) return null;
        const rawKey = row[keyField];
        const aadId = Array.isArray(rawKey) ? JSON.stringify(rawKey) : String(rawKey);
        const value = await sealer.open(row.sealed, purpose, aadId);
        return value && typeof value === 'object' ? value : null;
    }

    async function read(start) {
        const tx = db.transaction(store, 'readonly');
        const request = start(tx.objectStore(store));
        await settled(tx, errorLabel);
        return request.result;
    }

    async function decodeAll(rows) {
        const list = rows || [], out = (await Promise.all(list.map(decode))).filter(Boolean);
        // Rows that do not open are left out; say so (a count, never content) so a
        // sealing fault never looks like an empty store.
        if (out.length < list.length) console.warn(`sealed store ${store}: ${list.length - out.length} row(s) could not be opened`);
        return out;
    }

    async function write(ops, { rethrow = false } = {}) {
        if (!ops.length) return true;
        const encoded = await Promise.all(ops.map(op => op.put ? encode(op.put) : null));
        let tx = null;
        try {
            tx = db.transaction(store, 'readwrite');
            const done = settled(tx, errorLabel);
            done.catch(() => {});
            ops.forEach((op, i) => {
                const os = tx.objectStore(store);
                if (op.put) os.put(encoded[i]);
                else if (op.clear) os.clear();
                else os.delete(op.del);
            });
            await done;
            return true;
        } catch (err) {
            try { tx?.abort(); } catch { /* already finished */ }
            if (rethrow) throw err;
            return false;
        }
    }

    return {
        encode,
        decode,
        read,
        get: async key => decode(await read(os => os.get(key))),
        all: async (keep = () => true) => decodeAll((await read(os => os.getAll())).filter(keep)),
        count: () => read(os => os.count()),
        write,
    };
}

/**
 * Rewrites every row in `store` from `from` sealer to `to` sealer in one
 * atomic write transaction. Throws if any row cannot be decoded.
 */
export async function resealSingleStore(db, opts, from, to) {
    const source = createSealedIo(db, { ...opts, sealer: from || null });
    const target = createSealedIo(db, { ...opts, sealer: to || null });
    const rows = await source.read(os => os.getAll());
    const ops = [{ clear: true }];
    for (const row of rows || []) {
        const value = await source.decode(row);
        if (!value) throw Error('reseal-unreadable');
        ops.push({ put: value });
    }
    if (!await target.write(ops)) throw Error('reseal-storage');
    return true;
}

/**
 * resealSingleStore for the database `name` (another account's), opened only
 * for this, under the lock `lockName`. A database without the store is left alone.
 */
export function resealNamedDatabase(name, opts, from, to, lockName) {
    return exclusive(lockName, async () => {
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(name);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || Error('IndexedDB open failed'));
            req.onblocked = () => reject(Error('IndexedDB open blocked'));
        });
        try {
            if (!db.objectStoreNames.contains(opts.store)) return true;
            return await resealSingleStore(db, opts, from, to);
        } finally { db.close(); }
    });
}

// ── Account database names ────────────────────────────────────────────────────
// Account-scoped IndexedDB names. A store whose rows belong to one signed-in
// account opens `<base>::~<tag>`, where the tag is an HMAC of the WebID under
// the App Lock index-tag key, so the browser's database list names no account.
// Databases from before were named `<base>::<WebID>`; at unlock they are copied
// to the tagged name and deleted (migrateAccountDbNames).
//
// Names are needed synchronously, so the tag of the signed-in WebID is computed
// when App Lock opens and when the account becomes known (accountDbReady). Until
// then a signed-in name ends in `~pending`, which names nothing either; every
// store refuses to read or write before unlock anyway.

export const ACCOUNT_DB_TAGGED = '::~';
const PENDING = 'pending';
const ACCOUNT_DB_PURPOSE = 'account-db:';

let _dbNameSealer = null;
let _webId = () => null;
const _tags = new Map();

/** Where the signed-in WebID comes from (auth.js sets this to boundWebId). */
export function setAccountWebIdSource(fn) { _webId = typeof fn === 'function' ? fn : () => null; }

/** Gives the naming the App Lock sealer (null when locked). Tags already computed stay: they only name what is on disk. */
export async function setAccountDbSealer(sealer) {
    _dbNameSealer = sealer || null;
    await accountDbReady();
}

/** Forgets computed tags (the device was erased; a new App Lock makes new ones). */
export function resetAccountDbNames() { _tags.clear(); _dbNameSealer = null; }

/** Computes the tag for `webId` (the signed-in one by default). True once its name is final. */
export async function accountDbReady(webId = _webId()) {
    if (!webId || _tags.has(webId)) return true;
    const sealer = _dbNameSealer;
    if (!sealer) return false;
    const tag = await sealer.tag(ACCOUNT_DB_PURPOSE + webId);
    if (sealer === _dbNameSealer) _tags.set(webId, tag);
    return true;
}

/** The IndexedDB name for `base` under the signed-in account; the bare base when none is signed in. */
export function accountDbName(base) {
    const webId = _webId();
    if (!webId) return base;
    return base + ACCOUNT_DB_TAGGED + (_tags.get(webId) || PENDING);
}

/**
 * `base` scoped to the signed-in WebID in clear, for names that are themselves
 * sealed (sealed-local.js keeps localStorage names as HMAC tags).
 */
export function accountScopedName(base) {
    const webId = _webId();
    return webId ? `${base}::${webId}` : base;
}

function reqResult(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || Error('IndexedDB request failed'));
    });
}

function openDb(idb, name, version, schema) {
    return new Promise((resolve, reject) => {
        let req;
        try { req = version ? idb.open(name, version) : idb.open(name); } catch (err) { reject(err); return; }
        req.onupgradeneeded = () => {
            if (!schema) return;
            const db = req.result, tx = req.transaction;
            for (const s of schema) {
                const os = db.objectStoreNames.contains(s.name) ? tx.objectStore(s.name)
                    : db.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement });
                for (const ix of s.indexes) {
                    if (!os.indexNames.contains(ix.name)) os.createIndex(ix.name, ix.keyPath, { unique: ix.unique, multiEntry: ix.multiEntry });
                }
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || Error('IndexedDB open failed'));
        req.onblocked = () => reject(Error('IndexedDB open blocked'));
    });
}

/** Copies every row of database `from` into `to` (same schema; rows already in `to` are kept). */
export async function copyDatabase(idb, from, to) {
    const src = await openDb(idb, from);
    const version = src.version, schema = [], data = [];
    try {
        const names = Array.from(src.objectStoreNames);
        if (names.length) {
            const tx = src.transaction(names, 'readonly');
            for (const name of names) {
                const os = tx.objectStore(name);
                schema.push({
                    name, keyPath: os.keyPath, autoIncrement: os.autoIncrement,
                    indexes: Array.from(os.indexNames).map(n => { const ix = os.index(n); return { name: n, keyPath: ix.keyPath, unique: ix.unique, multiEntry: ix.multiEntry }; }),
                });
                data.push({ name, inline: os.keyPath !== null, values: reqResult(os.getAll()), keys: reqResult(os.getAllKeys()) });
            }
            await settled(tx, 'IndexedDB transaction failed');
            for (const d of data) { d.values = await d.values; d.keys = await d.keys; }
        }
    } finally { src.close(); }
    let dst;
    try { dst = await openDb(idb, to, version, schema); }
    catch (err) { if (err?.name !== 'VersionError') throw err; dst = await openDb(idb, to, 0, null); }
    try {
        const present = data.filter(d => dst.objectStoreNames.contains(d.name));
        if (!present.length) return true;
        const tx = dst.transaction(present.map(d => d.name), 'readwrite');
        const done = settled(tx, 'IndexedDB transaction failed');
        for (const d of present) {
            const os = tx.objectStore(d.name), keys = d.keys;
            d.values.forEach((value, i) => {
                // A row the new database already holds is newer: keep it.
                const add = d.inline ? os.add(value) : os.add(value, keys[i]);
                add.onerror = e => { e.preventDefault(); e.stopPropagation(); };
            });
        }
        await done;
        return true;
    } finally { dst.close(); }
}

function deleteDb(idb, name) {
    return new Promise(resolve => {
        let req;
        try { req = idb.deleteDatabase(name); } catch { resolve(false); return; }
        req.onsuccess = () => resolve(true);
        req.onerror = () => resolve(false);
        // Another tab still has it open: the delete stays queued, and the next
        // unlock copies again (rows already copied are kept) and retries.
        req.onblocked = () => resolve(false);
    });
}

/**
 * Renames every `<base>::<WebID>` database to `<base>::~<tag>`: copies its rows,
 * then deletes it. Covers every account that was signed in on this browser, not
 * only the current one. True when nothing is left to rename.
 */
export async function migrateAccountDbNames({ bases, idb = globalThis.indexedDB, sealer = _dbNameSealer } = {}) {
    if (!sealer || !idb || typeof idb.databases !== 'function') return false;
    let list;
    try { list = await idb.databases(); } catch { return false; }
    let ok = true;
    for (const { name } of list || []) {
        if (typeof name !== 'string') continue;
        const base = bases.find(b => name.startsWith(b + '::') && !name.startsWith(b + ACCOUNT_DB_TAGGED));
        const webId = base ? name.slice(base.length + 2) : '';
        if (!webId) continue;
        try {
            const tag = await sealer.tag(ACCOUNT_DB_PURPOSE + webId);
            if (sealer === _dbNameSealer) _tags.set(webId, tag);
            await copyDatabase(idb, name, base + ACCOUNT_DB_TAGGED + tag);
            if (!await deleteDb(idb, name)) ok = false;
        } catch { ok = false; }
    }
    return ok;
}
