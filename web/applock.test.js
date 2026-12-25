import { describe, it, expect } from 'vitest';
import { createAppLock, wipeThisDevice, passphraseProblem, APPLOCK_STORAGE_KEY, MIN_PASSPHRASE_CHARS } from './applock.js';
import { addPassphraseSlot, unlockWithPassphrase, addBothSlot, unlockWithBoth, toBothSlots, toEitherSlots } from './applock-vault.js';

const kdf = async (pw, salt) => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...pw, ...salt])));
const FAST = { m: 8 * 1024, t: 1, p: 1 };
const vaultOps = {
    addPassphraseSlot: (v, k, pw) => addPassphraseSlot(v, k, pw, { params: FAST, kdf }),
    unlockWithPassphrase: (v, pw) => unlockWithPassphrase(v, pw, { kdf }),
    addBothSlot: (v, k, o) => addBothSlot(v, k, o, { params: FAST, kdf }),
    unlockWithBoth: (v, c, pw, prf) => unlockWithBoth(v, c, pw, prf, { kdf }),
    toBothSlots: (v, k, pw, d) => toBothSlots(v, k, pw, d, { params: FAST, kdf }),
    toEitherSlots: (v, k, pw, d) => toEitherSlots(v, k, pw, d, { params: FAST, kdf }),
};
// A fake platform authenticator: one PRF output per credential, and a switch
// for the user cancelling the prompt.
function fakeDevice() {
    const outputs = new Map();
    let n = 0;
    const dev = {
        cancel: false, prompts: 0,
        enroll: async () => { const credentialId = 'cred-' + (++n); const prfOutput = new Uint8Array(32).fill(n + 10); outputs.set(credentialId, prfOutput); return { credentialId, salt: new Uint8Array(48), prfOutput }; },
        evaluate: async ({ credentialId }) => { dev.prompts++; return dev.cancel ? null : outputs.get(credentialId) || null; },
    };
    return dev;
}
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
        await lock.enable('north gate extra');
        const sealed = await lock.sealer().seal('secret', 'dm', 'x');
        lock.lock();
        expect(lock.sealer()).toBeNull();
        expect(lock.state()).toMatchObject({ enabled: true, unlocked: false });
        // A new page load reads the same vault.
        const again = createAppLock({ storage, vaultOps, setTimer: t.set, clearTimer: t.clear });
        expect(await again.unlockPassphrase('wrong')).toBe(false);
        expect(await again.unlockPassphrase('north gate extra')).toBe(true);
        expect(await again.sealer().open(sealed, 'dm', 'x')).toBe('secret');
    });

    it('relocks when idle, and activity pushes the deadline out', async () => {
        const storage = memStorage(), t = timers();
        const lock = createAppLock({ storage, vaultOps, setTimer: t.set, clearTimer: t.clear });
        const seen = [];
        lock.onChange(s => seen.push(s.unlocked));
        await lock.enable('pass-word extra');
        lock.setIdleMs(1000);
        expect(t.fns.size).toBe(1);
        lock.touch();
        expect(t.fns.size).toBe(1);
        t.fire();
        expect(lock.sealer()).toBeNull();
        expect(seen).toEqual([true, false]);
        lock.setIdleMs(0);
        await lock.unlockPassphrase('pass-word extra');
        expect(t.fns.size).toBe(0);
    });

    it('slows guessing after five wrong passphrases', async () => {
        let clock = 1000;
        const lock = createAppLock({ storage: memStorage(), vaultOps, now: () => clock, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('pass-word extra');
        lock.lock();
        for (let i = 0; i < 5; i++) expect(await lock.unlockPassphrase('no-no-no')).toBe(false);
        expect(lock.state().retryAt).toBe(2000);
        expect(await lock.unlockPassphrase('pass-word extra')).toBe(false);
        clock = 2000;
        expect(await lock.unlockPassphrase('pass-word extra')).toBe(true);
    });

    it('adds the device unlock and opens with it; the passphrase fallback cannot be removed', async () => {
        const prf = new Uint8Array(32).fill(9);
        const device = { enroll: async ({ vaultId }) => ({ credentialId: 'c1', salt: new Uint8Array(48).fill(1), prfOutput: prf, vaultId }),
            evaluate: async ({ credentialId }) => (credentialId === 'c1' ? prf : null) };
        const lock = createAppLock({ storage: memStorage(), vaultOps, device, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('pass-word extra');
        expect(await lock.addDeviceUnlock()).toBe(true);
        expect(lock.state().methods.map(m => m.kind).sort()).toEqual(['passphrase', 'prf']);
        expect(() => lock.removeMethod(lock.state().methods.find(m => m.kind === 'passphrase').id)).toThrow();
        lock.lock();
        expect(await lock.unlockDevice()).toBe(true);
        lock.removeMethod(lock.state().methods.find(m => m.kind === 'prf').id);
        lock.lock();
        expect(await lock.unlockDevice()).toBe(false);
    });

    it('refuses short passphrases and has no way to turn the lock off', async () => {
        expect(MIN_PASSPHRASE_CHARS).toBe(12);
        expect(passphraseProblem('')).toBe('applock.passphraseRequired');
        expect(passphraseProblem('12345678901')).toBe('applock.passphraseTooShort');
        expect(passphraseProblem('123456789012')).toBeNull();
        const storage = memStorage();
        const lock = createAppLock({ storage, vaultOps, setTimer: () => 0, clearTimer: () => {} });
        await expect(lock.enable('short')).rejects.toThrow('applock.passphraseTooShort');
        expect(storage.m.has(APPLOCK_STORAGE_KEY)).toBe(false);
        await lock.enable('pass-word extra');
        await expect(lock.changePassphrase('short')).rejects.toThrow('applock.passphraseTooShort');
        expect(lock.disable).toBeUndefined();
        await expect(lock.enable('pass-word-2 extra')).rejects.toThrow();
    });

    it('sets up with the device unlock alone and never removes the last method', async () => {
        const prf = new Uint8Array(32).fill(4);
        const device = { enroll: async () => ({ credentialId: 'c9', salt: new Uint8Array(48).fill(2), prfOutput: prf }),
            evaluate: async ({ credentialId }) => (credentialId === 'c9' ? prf : null) };
        const storage = memStorage();
        const lock = createAppLock({ storage, vaultOps, device, setTimer: () => 0, clearTimer: () => {} });
        expect(await lock.enableWithDevice()).toBe(true);
        expect(lock.state()).toMatchObject({ enabled: true, unlocked: true });
        expect(lock.state().methods.map(m => m.kind)).toEqual(['prf']);
        const sealed = await lock.sealer().seal('kept', 'dm', '1');
        expect(() => lock.removeMethod(lock.state().methods[0].id)).toThrow();
        lock.lock();
        expect(await lock.unlockPassphrase('anything-at-all')).toBe(false);
        expect(await lock.unlockDevice()).toBe(true);
        expect(await lock.sealer().open(sealed, 'dm', '1')).toBe('kept');
        // A passphrase can be added later.
        await lock.changePassphrase('added-later-on');
        lock.lock();
        expect(await lock.unlockPassphrase('added-later-on')).toBe(true);

        const unsupported = createAppLock({ storage: memStorage(), vaultOps, device: { enroll: async () => null, evaluate: async () => null }, setTimer: () => 0, clearTimer: () => {} });
        expect(await unsupported.enableWithDevice()).toBe(false);
        expect(unsupported.state().enabled).toBe(false);
    });

    it('requires both after the switch, keeps the data key, and switches back only with both', async () => {
        const storage = memStorage(), device = fakeDevice();
        const lock = createAppLock({ storage, vaultOps, device, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('pass-word extra');
        expect(lock.state()).toMatchObject({ mode: 'either', bothAvailable: false });
        await expect(lock.requireBoth('pass-word extra')).rejects.toThrow('applock.bothUnavailable');
        await lock.addDeviceUnlock();
        expect(lock.state().bothAvailable).toBe(true);
        const kek = await lock.gatewayKek();
        const sealed = await lock.sealer().seal('kept', 'dm', '1');

        // Wrong passphrase: nothing changes and the device is not even asked.
        expect(await lock.requireBoth('wrong-pass extra')).toEqual({ ok: false });
        expect(device.prompts).toBe(0);
        // Right passphrase but the device prompt is cancelled: nothing changes.
        device.cancel = true;
        expect(await lock.requireBoth('pass-word extra')).toEqual({ ok: false });
        expect(lock.state().mode).toBe('either');
        device.cancel = false;
        expect(await lock.requireBoth('pass-word extra')).toEqual({ ok: true, dropped: 0 });
        expect(lock.state()).toMatchObject({ mode: 'both', bothAvailable: true });
        expect(lock.state().methods.map(m => m.kind)).toEqual(['both']);
        // No single-factor method can be added back while both are required.
        await expect(lock.addDeviceUnlock()).rejects.toThrow();
        await expect(lock.changePassphrase('another-pass extra')).rejects.toThrow();
        expect(() => lock.removeMethod(lock.state().methods[0].id)).toThrow();

        lock.lock();
        expect(await lock.unlockPassphrase('pass-word extra')).toBe(false);
        expect(await lock.unlockDevice()).toBe(false);
        expect(await lock.unlockBoth('wrong-pass extra')).toBe(false);
        device.cancel = true;
        expect(await lock.unlockBoth('pass-word extra')).toBe(false);
        device.cancel = false;
        expect(await lock.unlockBoth('pass-word extra')).toBe(true);
        expect(await lock.gatewayKek()).toEqual(kek);
        expect(await lock.sealer().open(sealed, 'dm', '1')).toBe('kept');

        // Adding a second device unlock needs both, then the new one works alone with the passphrase.
        expect(await lock.addDeviceUnlockBoth('wrong-pass extra')).toEqual({ ok: false });
        expect(await lock.addDeviceUnlockBoth('pass-word extra')).toEqual({ ok: true });
        expect(lock.state().methods.map(m => m.kind)).toEqual(['both', 'both']);

        // Back to either: needs both; a device not confirmed is dropped.
        expect(await lock.allowEither('wrong-pass extra')).toEqual({ ok: false });
        expect(lock.state().mode).toBe('both');
        expect(await lock.allowEither('pass-word extra')).toEqual({ ok: true, dropped: 0 });
        expect(lock.state().methods.map(m => m.kind).sort()).toEqual(['passphrase', 'prf', 'prf']);
        lock.lock();
        expect(await lock.unlockPassphrase('pass-word extra')).toBe(true);
        expect(await lock.gatewayKek()).toEqual(kek);
    });

    it('wrong tries in both mode count toward the same backoff', async () => {
        let clock = 1000;
        const device = fakeDevice();
        const lock = createAppLock({ storage: memStorage(), vaultOps, device, now: () => clock, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('pass-word extra');
        await lock.addDeviceUnlock();
        await lock.requireBoth('pass-word extra');
        lock.lock();
        // A cancelled device prompt tests nothing and does not count.
        device.cancel = true;
        for (let i = 0; i < 6; i++) await lock.unlockBoth('pass-word extra');
        expect(lock.state().retryAt).toBe(0);
        device.cancel = false;
        for (let i = 0; i < 5; i++) expect(await lock.unlockBoth('no-no-no')).toBe(false);
        expect(lock.state().retryAt).toBe(2000);
        const before = device.prompts;
        expect(await lock.unlockBoth('pass-word extra')).toBe(false);
        expect(device.prompts).toBe(before);
        clock = 2000;
        expect(await lock.unlockBoth('pass-word extra')).toBe(true);
    });

    it('wipe erases the device and the vault', async () => {
        const storage = memStorage();
        let wiped = 0;
        const lock = createAppLock({ storage, vaultOps, wipeDevice: async () => { wiped++; }, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('pass-word extra');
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
