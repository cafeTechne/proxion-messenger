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
        return (await Promise.all((rows || []).map(decode))).filter(Boolean);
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
