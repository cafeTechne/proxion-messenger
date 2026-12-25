// sendqueue.js: the durable half of the offline send queue (connection.js).
//
// A message, edit, delete, pin or reaction made while the gateway is out of
// reach waits in connection.js's in-memory queue. This keeps a copy in
// IndexedDB so closing or reloading the tab before the connection comes back
// does not lose it: the next page load replays it after register. Rows carry
// the identity that queued them and are only replayed by that identity; the
// database is also namespaced per signed-in account (accountDbName) and
// cleared on logout. Best-effort: without IndexedDB the queue is memory-only,
// as before.

import { accountDbName } from './auth.js';
import { exclusive, createSealedIo, resealSingleStore, resealNamedDatabase } from './sealed-store.js';

const DB_NAME = 'proxion-send-queue';
export const SEND_QUEUE_STORE = 'frames';

let _sealer = null, _sealRequired = false;
export function sendQueueSetSealer(sealer, { required = !!sealer } = {}) {
    _sealer = sealer || null;
    _sealRequired = !!sealer || !!required;
}
const _ioOpts = sealer => ({
    store: SEND_QUEUE_STORE,
    purpose: 'sendqueue',
    keyField: 'key',
    clearFields: ['queued_at'],
    sealer,
    errorLabel: 'queue_transaction_aborted',
});

let _dbPromise = null;
let _openName = null;
function _open(name) {
    if (_dbPromise && _openName === name) return _dbPromise;
    _openName = name;
    let opening;
    opening = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('no-indexeddb')); return; }
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(SEND_QUEUE_STORE)) db.createObjectStore(SEND_QUEUE_STORE, { keyPath: 'key' });
        };
        req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => {
                db.close();
                if (_dbPromise === opening) { _dbPromise = null; _openName = null; }
            };
            resolve(db);
        };
        req.onerror = () => reject(req.error);
    }).catch((err) => {
        if (_dbPromise === opening) { _dbPromise = null; _openName = null; }
        throw err;
    });
    _dbPromise = opening;
    return _dbPromise;
}

async function _withSession(work, { keyless = false } = {}) {
    const name = accountDbName(DB_NAME);
    const current = () => name === accountDbName(DB_NAME);
    const sealer = _sealer;
    if (_sealRequired && !sealer && !keyless) throw new Error('queue_locked');
    const opening = _open(name);
    return exclusive('proxion-send-queue:' + name, async () => {
        const db = await opening;
        if (!current()) throw new Error('queue_account_changed');
        const result = await work(createSealedIo(db, _ioOpts(sealer)));
        if (!current()) throw new Error('queue_account_changed');
        return result;
    });
}

/** The reseal for the database `name` (another account's). */
export function sendQueueResealDatabase(name, from, to) {
    return resealNamedDatabase(name, _ioOpts(null), from, to, 'proxion-send-queue:' + name);
}

export async function sendQueueReseal(from, to) {
    const name = accountDbName(DB_NAME);
    const current = () => name === accountDbName(DB_NAME);
    return exclusive('proxion-send-queue:' + name, async () => {
        const db = await _open(name);
        if (!current()) throw new Error('queue_account_changed');
        await resealSingleStore(db, _ioOpts(null), from, to);
        if (!current()) throw new Error('queue_account_changed');
        return true;
    });
}

// { key, owner, payload, queued_at }
export function sendQueueSave(entry) {
    if (!entry || !entry.key) return Promise.resolve();
    return _withSession(async io => {
        await io.write([{ put: entry }], { rethrow: true });
    });
}

export function sendQueueRemove(key) {
    if (!key) return Promise.resolve();
    return _withSession(async io => {
        await io.write([{ del: key }], { rethrow: true });
    }, { keyless: true });
}

export function sendQueueLoad() {
    if (_sealRequired && !_sealer) return Promise.resolve([]);
    return _withSession(io => io.all()).then((rows) => rows || []);
}

export const sendQueueStore = { save: sendQueueSave, remove: sendQueueRemove, load: sendQueueLoad, setSealer: sendQueueSetSealer, reseal: sendQueueReseal };
