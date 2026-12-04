// Shared additive schema for sources, protected controls and receive checkpoints.
export const DIRECT_FILE_DATABASE = 'proxion-direct-files-v1';
export const DIRECT_FILE_DB_VERSION = 6;
export const DIRECT_CONTROL_LIMIT = 128;
export const DIRECT_SOURCE_REPORT_LIMIT = 16;
export async function directFileTransaction(dbApi, tables, mode, work, current = () => true) {
    if (!current() || !dbApi) throw Error('Direct file storage unavailable');
    const db = await new Promise((resolve, reject) => {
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
    try {
        if (!current()) throw Error('Direct file context changed');
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(tables, mode), stores = Array.isArray(tables)
                ? Object.fromEntries(tables.map(name => [name, tx.objectStore(name)])) : tx.objectStore(tables);
            let result, problem;
            const fail = error => { problem = error; try { tx.abort(); } catch { /* Already settled. */ } };
            tx.oncomplete = () => current() ? resolve(result) : reject(Error('Direct file context changed'));
            tx.onerror = tx.onabort = () => reject(problem || tx.error || Error('Direct file storage failed'));
            try { work(stores, value => { result = value; }, fail, current); } catch (error) { fail(error); }
        });
    } finally { db.close(); }
}
