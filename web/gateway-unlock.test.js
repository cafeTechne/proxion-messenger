import { describe, it, expect } from 'vitest';
import { createGatewayUnlock, gatewayStateMessage } from './gateway-unlock.js';
import { deriveGatewayKek, b64u, unb64u, GATEWAY_KEK_SALT, GATEWAY_KEK_INFO } from './applock-vault.js';
import { createAppLock } from './applock.js';
import { addPassphraseSlot, unlockWithPassphrase } from './applock-vault.js';

const seq = (n, start = 0) => Uint8Array.from({ length: n }, (_, i) => start + i);
const kdf = async (pw, salt) => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...pw, ...salt])));
const FAST = { m: 8 * 1024, t: 1, p: 1 };
function memStorage() {
    const m = new Map();
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}

function fakeTauri(answer) {
    const calls = [], handlers = {};
    return {
        calls, handlers,
        core: { invoke: async (cmd, args) => { calls.push([cmd, args]); return answer(cmd, args); } },
        event: { listen: async (name, fn) => { handlers[name] = fn; return () => {}; } },
    };
}

describe('gateway KEK derivation', () => {
    it('is HKDF-SHA-384 over the data key with the fixed salt and info', async () => {
        const raw = seq(32);
        const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits']);
        const te = new TextEncoder();
        const want = new Uint8Array(await crypto.subtle.deriveBits(
            { name: 'HKDF', hash: 'SHA-384', salt: te.encode('proxion-gateway-kek-v1-salt'), info: te.encode('proxion-gateway-kek-v1') }, base, 256));
        expect(GATEWAY_KEK_SALT).toBe('proxion-gateway-kek-v1-salt');
        expect(GATEWAY_KEK_INFO).toBe('proxion-gateway-kek-v1');
        const got = await deriveGatewayKek(raw);
        expect(got.length).toBe(32);
        expect([...got]).toEqual([...want]);
        expect([...await deriveGatewayKek(seq(32, 1))]).not.toEqual([...got]);
        await expect(deriveGatewayKek(seq(31))).rejects.toThrow();
    });

    it('stays the same when the App Lock passphrase changes', async () => {
        const vaultOps = {
            addPassphraseSlot: (v, k, pw) => addPassphraseSlot(v, k, pw, { params: FAST, kdf }),
            unlockWithPassphrase: (v, pw) => unlockWithPassphrase(v, pw, { kdf }),
        };
        const lock = createAppLock({ storage: memStorage(), vaultOps, setTimer: () => 0, clearTimer: () => {} });
        await lock.enable('first long passphrase');
        const before = await lock.gatewayKek();
        await lock.changePassphrase('second long passphrase');
        lock.lock();
        await expect(async () => lock.gatewayKek()).rejects.toThrow();
        expect(await lock.unlockPassphrase('second long passphrase')).toBe(true);
        expect([...await lock.gatewayKek()]).toEqual([...before]);
    });
});

describe('gateway unlock flow', () => {
    const appLock = (kek = seq(32, 7)) => ({ gatewayKek: async () => kek.slice(), state: () => ({ unlocked: true }), kek });

    it('invokes unlock_gateway with the derived key and waits for ready', async () => {
        const tauri = fakeTauri(cmd => (cmd === 'gateway_status' ? { phase: 'locked' } : 'ready'));
        const lock = appLock();
        const states = [];
        const gw = createGatewayUnlock({ tauri, appLock: lock, onState: s => states.push(s) });
        expect(gw.available()).toBe(true);
        await gw.start();
        const ready = gw.whenReady();
        expect(await gw.unlock()).toBe('ready');
        await ready;
        const [cmd, args] = tauri.calls.find(c => c[0] === 'unlock_gateway');
        expect(cmd).toBe('unlock_gateway');
        expect([...unb64u(args.appLockKek, 32)]).toEqual([...lock.kek]);
        expect(states.at(-1).phase).toBe('ready');
    });

    it('carries the set-aside count when the delivery key was swapped', async () => {
        const tauri = fakeTauri(cmd => (cmd === 'gateway_status' ? { phase: 'starting', spoolTampered: null } : 'pending'));
        const gw = createGatewayUnlock({ tauri, appLock: appLock() });
        await gw.start();
        expect(gw.state().spoolTampered).toBeNull();
        tauri.handlers['gateway-status']({ payload: { phase: 'ready', spoolTampered: 3 } });
        expect(gw.state().spoolTampered).toBe(3);
        tauri.handlers['gateway-status']({ payload: { phase: 'ready', spoolTampered: 'x' } });
        expect(gw.state().spoolTampered).toBeNull();
    });

    it('wipes the key it derived', async () => {
        let handed = null;
        const tauri = fakeTauri(() => 'pending');
        const gw = createGatewayUnlock({ tauri, appLock: { gatewayKek: async () => (handed = seq(32, 9)), state: () => ({ unlocked: true }) } });
        await gw.unlock();
        expect([...handed]).toEqual(new Array(32).fill(0));
    });

    it('follows status events: pending, migrating, then ready', async () => {
        const tauri = fakeTauri(cmd => (cmd === 'gateway_status' ? { phase: 'starting' } : 'pending'));
        const states = [];
        const gw = createGatewayUnlock({ tauri, appLock: appLock(), onState: s => states.push(s) });
        await gw.start();
        let done = false;
        gw.whenReady().then(() => { done = true; });
        expect(await gw.unlock()).toBe('pending');
        tauri.handlers['gateway-status']({ payload: { phase: 'migrating', fdeOff: true } });
        expect(gw.state()).toMatchObject({ phase: 'migrating', fdeOff: true });
        expect(gatewayStateMessage(gw.state())).toBe('gateway.migrating');
        await Promise.resolve();
        expect(done).toBe(false);
        tauri.handlers['gateway-status']({ payload: { phase: 'ready' } });
        await Promise.resolve();
        expect(done).toBe(true);
    });

    it('reports a refusal as an error state and does not reject', async () => {
        const tauri = fakeTauri(cmd => { if (cmd === 'unlock_gateway') throw 'keychain_unavailable'; return { phase: 'locked_init' }; });
        const gw = createGatewayUnlock({ tauri, appLock: appLock() });
        await gw.start();
        expect(await gw.unlock()).toBe('failed');
        expect(gw.state().error).toBe('keychain_unavailable');
        expect(gatewayStateMessage(gw.state())).toBe('gateway.error.keychainUnavailable');
        tauri.handlers['gateway-unlock-error']({ payload: 'unlock_failed' });
        expect(gatewayStateMessage(gw.state())).toBe('gateway.error.unlockFailed');
        expect(gatewayStateMessage({ error: 'init_needs_vault_id' })).toBe('gateway.error.other');
        expect(gatewayStateMessage({ error: '__proto__' })).toBe('gateway.error.other');
    });

    it('retries after the App Lock reopens only while the gateway is locked', async () => {
        let phase = 'locked';
        const tauri = fakeTauri(cmd => (cmd === 'gateway_status' ? { phase } : 'ready'));
        const gw = createGatewayUnlock({ tauri, appLock: appLock() });
        await gw.start();
        await gw.retryIfLocked();
        expect(tauri.calls.filter(c => c[0] === 'unlock_gateway').length).toBe(1);
        await gw.retryIfLocked();
        expect(tauri.calls.filter(c => c[0] === 'unlock_gateway').length).toBe(1);
    });

    it('outside the desktop app it is a no-op that is always ready', async () => {
        const gw = createGatewayUnlock({ tauri: undefined, appLock: appLock() });
        expect(gw.available()).toBe(false);
        await gw.start();
        await gw.whenReady();
        expect(await gw.unlock()).toBe('ready');
        expect(b64u(seq(3))).toBe('AAEC');
    });
});
