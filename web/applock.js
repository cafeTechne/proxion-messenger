// App lock controller: holds the data key in memory while unlocked, forgets it
// on lock, relocks after idle time, and can wipe everything on this device.
// Every account has one: there is no way to turn it off, and the last unlock
// method cannot be removed.
//
// The vault record (wrapped slots only) lives in localStorage; it is useless
// without a passphrase or the device unlock.
import {
    isVault, newVault, addPassphraseSlot, addPrfSlot, removeSlot, unlockWithPassphrase, unlockWithPrf,
    createRecordSealer, enrollDeviceUnlock, evaluateDeviceUnlock, deriveGatewayKek,
} from './applock-vault.js';

export const APPLOCK_STORAGE_KEY = 'proxion_applock_vault';
export const APPLOCK_IDLE_KEY = 'proxion_applock_idle_ms';
export const DEFAULT_IDLE_MS = 5 * 60 * 1000;
// After this many wrong passphrases in a row each further try waits longer.
const FREE_TRIES = 5, MAX_DELAY_MS = 60 * 1000;
export const MIN_PASSPHRASE_CHARS = 12;

/** The locale key describing what is wrong with a new passphrase, or null when it is acceptable. */
export function passphraseProblem(passphrase) {
    if (typeof passphrase !== 'string' || !passphrase) return 'applock.passphraseRequired';
    if ([...passphrase.normalize('NFKC')].length < MIN_PASSPHRASE_CHARS) return 'applock.passphraseTooShort';
    return null;
}
const checkPassphrase = p => { const problem = passphraseProblem(p); if (problem) throw Error(problem); };

export function createAppLock({
    storage = globalThis.localStorage,
    vaultOps = { addPassphraseSlot, unlockWithPassphrase },
    device = { enroll: enrollDeviceUnlock, evaluate: evaluateDeviceUnlock },
    wipeDevice = async () => {},
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id),
} = {}) {
    let raw = null, sealer = null, idleTimer = null, failures = 0, notBefore = 0;
    const listeners = new Set();

    const readVault = () => {
        try { const v = JSON.parse(storage.getItem(APPLOCK_STORAGE_KEY) || 'null'); return isVault(v) ? v : null; } catch { return null; }
    };
    const writeVault = v => storage.setItem(APPLOCK_STORAGE_KEY, JSON.stringify(v));
    const emit = () => { for (const fn of listeners) { try { fn(state()); } catch { /* listener */ } } };
    const idleMs = () => {
        const n = Number(storage.getItem(APPLOCK_IDLE_KEY));
        return Number.isFinite(n) && n >= 0 ? n : DEFAULT_IDLE_MS;
    };

    function state() {
        const vault = readVault();
        return {
            enabled: !!vault,
            unlocked: !!sealer,
            methods: vault ? vault.slots.map(s => ({ id: s.id, kind: s.kind })) : [],
            retryAt: notBefore > now() ? notBefore : 0,
        };
    }

    async function opened(bytes) {
        raw = bytes;
        sealer = await createRecordSealer(bytes);
        failures = 0; notBefore = 0;
        touch();
        emit();
        return true;
    }

    function touch() {
        if (idleTimer != null) clearTimer(idleTimer);
        idleTimer = null;
        const ms = idleMs();
        if (sealer && ms > 0) idleTimer = setTimer(() => lock(), ms);
    }

    function lock() {
        if (idleTimer != null) clearTimer(idleTimer);
        idleTimer = null;
        if (raw) raw.fill(0);
        const was = !!sealer;
        raw = null; sealer = null;
        if (was) emit();
    }

    function requireUnlocked() {
        if (!raw) throw Error('App lock is locked');
    }

    return {
        state,
        onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        /** The record sealer (see createRecordSealer) while unlocked, else null. */
        sealer: () => sealer,
        touch,
        lock,
        /** The desktop gateway's App Lock KEK (deriveGatewayKek); the caller wipes it. */
        gatewayKek() {
            requireUnlocked();
            return deriveGatewayKek(raw);
        },
        setIdleMs(ms) { storage.setItem(APPLOCK_IDLE_KEY, String(Math.max(0, Math.floor(ms)))); touch(); },
        idleMs,

        /** Sets up the lock with a passphrase. */
        async enable(passphrase) {
            if (readVault()) throw Error('App lock is already on');
            checkPassphrase(passphrase);
            const { vault, dataKey } = newVault();
            writeVault(await vaultOps.addPassphraseSlot(vault, dataKey, passphrase));
            return opened(dataKey);
        },
        /** Sets up the lock with this device's own unlock only. False (and no vault) when the device has no PRF support. */
        async enableWithDevice() {
            if (readVault()) throw Error('App lock is already on');
            const { vault, dataKey } = newVault();
            const enrolled = await device.enroll({ vaultId: vault.id }).catch(() => null);
            if (!enrolled) { dataKey.fill(0); return false; }
            writeVault(await addPrfSlot(vault, dataKey, enrolled));
            return opened(dataKey);
        },
        /** Adds this device's own unlock (fingerprint, face, PIN). False when the device has no PRF support. */
        async addDeviceUnlock() {
            requireUnlocked();
            const vault = readVault();
            const enrolled = await device.enroll({ vaultId: vault.id });
            if (!enrolled) return false;
            writeVault(await addPrfSlot(vault, raw, enrolled));
            emit();
            return true;
        },
        /** Sets the passphrase, replacing the old one (or adding one to a device-only lock). */
        async changePassphrase(passphrase) {
            requireUnlocked();
            checkPassphrase(passphrase);
            writeVault(await vaultOps.addPassphraseSlot(readVault(), raw, passphrase));
            emit();
        },
        removeMethod(slotId) {
            requireUnlocked();
            const vault = readVault();
            if (vault.slots.find(s => s.id === slotId)?.kind === 'passphrase') throw Error('The passphrase is the fallback and stays');
            writeVault(removeSlot(vault, slotId));
            emit();
        },
        async unlockPassphrase(passphrase) {
            const vault = readVault();
            if (!vault) return false;
            if (notBefore > now()) return false;
            const bytes = await vaultOps.unlockWithPassphrase(vault, passphrase);
            if (bytes) return opened(bytes);
            failures++;
            if (failures >= FREE_TRIES) notBefore = now() + Math.min(MAX_DELAY_MS, 1000 * 2 ** (failures - FREE_TRIES));
            emit();
            return false;
        },
        async unlockDevice() {
            const vault = readVault();
            for (const slot of vault ? vault.slots.filter(s => s.kind === 'prf') : []) {
                const out = await device.evaluate({ vaultId: vault.id, credentialId: slot.cred }).catch(() => null);
                const bytes = out && await unlockWithPrf(vault, slot.cred, out);
                if (bytes) return opened(bytes);
            }
            return false;
        },
        /** Erases this app's data on this device, then forgets the vault. */
        async wipe() {
            lock();
            try { await wipeDevice(); } finally { storage.removeItem(APPLOCK_STORAGE_KEY); emit(); }
        },
    };
}

/** Deletes every IndexedDB database, Cache Storage entry, OPFS file and local setting of this origin. */
export async function wipeThisDevice({ g = globalThis } = {}) {
    const jobs = [];
    try {
        const dbs = await g.indexedDB?.databases?.() || [];
        for (const { name } of dbs) if (name) jobs.push(new Promise(res => { const r = g.indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
    } catch { /* not listable */ }
    try { for (const name of await g.caches?.keys?.() || []) jobs.push(g.caches.delete(name)); } catch { /* none */ }
    try {
        const root = await g.navigator?.storage?.getDirectory?.();
        if (root) for await (const name of root.keys()) jobs.push(root.removeEntry(name, { recursive: true }).catch(() => {}));
    } catch { /* no OPFS */ }
    await Promise.allSettled(jobs);
    try { g.localStorage?.clear(); } catch { /* private mode */ }
    try { g.sessionStorage?.clear(); } catch { /* private mode */ }
}
