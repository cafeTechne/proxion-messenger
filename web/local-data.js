import { removeAllStreamFiles } from './opfs-stream-sink.js';

// Reset ownership is deliberately narrower than the origin. Several apps can
// share a Pages host; their preferences, OIDC sessions and databases survive.
const LEGACY_KEYS = new Set(['soundEnabled', 'desktopNotifEnabled', 'dmHistoryEnabled', 'notifAskedInContext']);
export const LOCAL_DATABASES = [
    'proxion-identity', 'proxion-e2e-keys', 'proxion-dm-history',
    'proxion-saved-messages', 'proxion-gif-tray', 'proxion-send-queue',
    'proxion-pod-queue', 'proxion-i18n', 'proxion-native-media-v1',
    'proxion-native-reactions-v1',
    'proxion-room-media-v1', 'proxion-dm-media-v1', 'proxion-direct-files-v1',
    'proxion-dm-receipts-v1',
];
export const ownsLocalDatabase = name => typeof name === 'string' &&
    LOCAL_DATABASES.some(base => name === base || name.startsWith(base + '::'));

function clearKeys(storage) {
    try {
        for (let i = storage.length - 1; i >= 0; i--) {
            const key = storage.key(i);
            if (key && (key.startsWith('proxion_') || LEGACY_KEYS.has(key))) storage.removeItem(key);
        }
        return true;
    } catch { return false; }
}

function clearDatabase(api, name) {
    return new Promise(resolve => {
        let request, failed = false, absent = false;
        try { request = api.open(name); } catch { resolve(false); return; }
        request.onupgradeneeded = event => {
            // Nothing existed to erase. Abort creation so the owning module
            // can install its real schema on first use after this reset.
            if (event.oldVersion === 0) { absent = true; request.transaction.abort(); }
        };
        request.onerror = () => { failed = true; resolve(absent); };
        request.onblocked = () => { failed = true; resolve(false); };
        request.onsuccess = () => {
            const db = request.result;
            if (failed) { db.close(); return; }
            const done = ok => { db.close(); resolve(ok); };
            let tx;
            try {
                const stores = Array.from(db.objectStoreNames);
                if (!stores.length) {
                    // A previous reset may have left an empty version-1 DB.
                    // Remove that shell so first-use schema creation can run.
                    db.close();
                    const remove = api.deleteDatabase(name);
                    remove.onsuccess = () => resolve(true);
                    remove.onerror = remove.onblocked = () => resolve(false);
                    return;
                }
                // Clearing rows works with other live connections. No blocked
                // delete is misreported as a successful identity reset.
                tx = db.transaction(stores, 'readwrite');
                tx.oncomplete = () => done(true);
                tx.onerror = tx.onabort = () => done(false);
                for (const store of stores) tx.objectStore(store).clear();
            } catch { try { tx?.abort(); } catch { /* already settled */ } done(false); }
        };
    });
}

// All Proxion accounts on this browser, never all applications on the origin.
// Capture accountNames before signing out. Without enumeration we can clear
// known/current names, but cannot certify older account stores were removed.
export async function resetLocalData({ local, session, databases, accountNames = [], removeStreamFiles = removeAllStreamFiles } = {}) {
    let complete = true;
    try { local ??= globalThis.localStorage; } catch { complete = false; }
    try { session ??= globalThis.sessionStorage; } catch { complete = false; }
    try { databases ??= globalThis.indexedDB; } catch { complete = false; }
    const localCleared = clearKeys(local), sessionCleared = clearKeys(session);
    let names = [...LOCAL_DATABASES, ...accountNames.filter(ownsLocalDatabase)];
    try {
        if (!databases?.databases) complete = false;
        else names = (await databases.databases()).map(db => db.name).filter(ownsLocalDatabase);
    } catch { complete = false; }
    const results = await Promise.all([...new Set(names)].map(name => clearDatabase(databases, name)));
    // Received large files live in the origin private file system, not IndexedDB.
    let filesCleared = true;
    try { filesCleared = await removeStreamFiles(); } catch { filesCleared = false; }
    return complete && localCleared && sessionCleared && filesCleared && results.every(Boolean);
}
