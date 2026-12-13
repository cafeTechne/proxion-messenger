import { describe, it, expect } from 'vitest';
import { createAppLock, wipeThisDevice, APPLOCK_STORAGE_KEY } from './applock.js';
import { addPassphraseSlot, unlockWithPassphrase, sealRecord, openRecord } from './applock-vault.js';

const kdf = async (pw, salt) => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...pw, ...salt])));
const FAST = { m: 8 * 1024, t: 1, p: 1 };
const vaultOps = {
    addPassphraseSlot: (v, k, pw) => addPassphraseSlot(v, k, pw, { params: FAST, kdf }),
    unlockWithPassphrase: (v, pw) => unlockWithPassphrase(v, pw, { kdf }),
};
function memStorage() {
    const m = new Map();
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), m };
}
function timers() {
    const t = { fns: new Map(), n: 0 };
    t.set = (fn, ms) => { t.fns.set(++t.n, { fn, ms }); return t.n; };
    t.clear = id => t.fns.delete(id);
    t.fire = () => { for (const [id, { fn }] of [...t.fns]) { t.fns.delete(id); fn(); } };
    return t;
}

describe('app lock controller', () => {
    it('locks, forgets the key, and reopens sealed data with the passphrase', async () => {
        const storage = memStorage(), t = timers();
        const lock = createAppLock({ storage, vaultOps, setTimer: t.set, clearTimer: t.clear });
        await lock.enable('north gate');
        const sealed = await sealRecord(lock.dataKey(), 'secret', 'dm', 'x');
        lock.lock();
        expect(lock.dataKey()).toBeNull();
        expect(lock.state()).toMatchObject({ enabled: true, unlocked: false });
        // A new page load reads the same vault.
        const again = createAppLock({ storage, vaultOps, setTimer: t.set, clearTimer: t.clear });
        expect(await again.unlockPassphrase('wrong')).toBe(false);
        expect(await again.unlockPassphrase('north gate')).toBe(true);
        expect(await openRecord(again.dataKey(), sealed, 'dm', 'x')).toBe('secret');
    });

    it('relocks when idle, and activity pushes the deadline out', async () => {
        const storage = memStorage(), t = timers();
        const lock = createAppLock({ storage, vaultOps, setTimer: t.set, clearTimer: t.clear });
        const seen = [];
        lock.onChange(s => seen.push(s.unlocked));
        await lock.enable('pw');
        lock.setIdleMs(1000);
        expect(t.fns.size).toBe(1);
        lock.touch();
        expect(t.fns.size).toBe(1);
        t.fire();
        expect(lock.dataKey()).toBeNull();
        expect(seen).toEqual([true, false]);
        lock.setIdleMs(0);
        await lock.unlockPassphrase('pw');
        expect(t.fns.size).toBe(0);
    });

    it('slows guessing after five wrong passphrases', async () => {
        let clock = 1000;
        const lock = createAppLock({ storage: memStorage(), vaultOps, now: () => clock, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('pw');
        lock.lock();
        for (let i = 0; i < 5; i++) expect(await lock.unlockPassphrase('no')).toBe(false);
        expect(lock.state().retryAt).toBe(2000);
        expect(await lock.unlockPassphrase('pw')).toBe(false);
        clock = 2000;
        expect(await lock.unlockPassphrase('pw')).toBe(true);
    });

    it('adds the device unlock and opens with it; the passphrase fallback cannot be removed', async () => {
        const prf = new Uint8Array(32).fill(9);
        const device = { enroll: async ({ vaultId }) => ({ credentialId: 'c1', salt: new Uint8Array(48).fill(1), prfOutput: prf, vaultId }),
            evaluate: async ({ credentialId }) => (credentialId === 'c1' ? prf : null) };
        const lock = createAppLock({ storage: memStorage(), vaultOps, device, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('pw');
        expect(await lock.addDeviceUnlock()).toBe(true);
        expect(lock.state().methods.map(m => m.kind).sort()).toEqual(['passphrase', 'prf']);
        expect(() => lock.removeMethod(lock.state().methods.find(m => m.kind === 'passphrase').id)).toThrow();
        lock.lock();
        expect(await lock.unlockDevice()).toBe(true);
        lock.removeMethod(lock.state().methods.find(m => m.kind === 'prf').id);
        lock.lock();
        expect(await lock.unlockDevice()).toBe(false);
    });

    it('wipe erases the device and the vault', async () => {
        const storage = memStorage();
        let wiped = 0;
        const lock = createAppLock({ storage, vaultOps, wipeDevice: async () => { wiped++; }, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('pw');
        await lock.wipe();
        expect(wiped).toBe(1);
        expect(storage.m.has(APPLOCK_STORAGE_KEY)).toBe(false);
        expect(lock.state()).toMatchObject({ enabled: false, unlocked: false });
    });

    it('wipeThisDevice clears databases, caches, OPFS and storage', async () => {
        const gone = [];
        const g = {
            indexedDB: { databases: async () => [{ name: 'a' }, { name: 'b' }], deleteDatabase: (n) => { gone.push('db:' + n); const r = {}; queueMicrotask(() => r.onsuccess?.()); return r; } },
            caches: { keys: async () => ['shell'], delete: async n => { gone.push('cache:' + n); } },
            navigator: { storage: { getDirectory: async () => ({ async *keys() { yield 'f1'; }, removeEntry: async n => { gone.push('opfs:' + n); } }) } },
            localStorage: { clear: () => gone.push('local') }, sessionStorage: { clear: () => gone.push('session') },
        };
        await wipeThisDevice({ g });
        expect(gone.sort()).toEqual(['cache:shell', 'db:a', 'db:b', 'local', 'opfs:f1', 'session']);
    });
});
