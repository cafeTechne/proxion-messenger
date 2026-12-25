// The boot gate opens the App Lock before main.js runs, in the order main.js used to.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls = [];
let finishUnlock, uiOptions;

vi.mock('./i18n.js', () => ({
    initI18n: vi.fn(async () => { calls.push('initI18n'); return 'en'; }),
    applyStaticI18n: vi.fn(() => { calls.push('applyStaticI18n'); }),
    t: key => key,
}));
vi.mock('./focus-trap.js', () => ({ installFocusTrap: vi.fn(() => { calls.push('installFocusTrap'); }) }));
vi.mock('./dialogs.js', () => ({ showConfirm: vi.fn(), installDialogDismiss: vi.fn(() => { calls.push('installDialogDismiss'); }) }));
vi.mock('./sealed-local.js', () => ({
    appStorage: { activate: vi.fn(() => { calls.push('activate'); }), setSealer: vi.fn(async () => {}), reset: vi.fn() },
}));
vi.mock('./sealed-store.js', () => ({ resetAccountDbNames: vi.fn() }));
vi.mock('./applock.js', () => ({
    createAppLock: vi.fn(() => { calls.push('createAppLock'); return { id: 'lock' }; }),
    wipeThisDevice: vi.fn(),
}));
vi.mock('./applock-ui.js', () => ({
    createAppLockUi: vi.fn(options => {
        uiOptions = options;
        return {
            requireUnlockAtBoot: vi.fn(opts => {
                calls.push('requireUnlockAtBoot:' + JSON.stringify(opts));
                return new Promise(resolve => { finishUnlock = resolve; });
            }),
        };
    }),
}));

function fakeWin(hash = '') {
    const win = { location: { hash, pathname: '/', search: '' }, history: { state: null, replaceState: vi.fn() } };
    return win;
}

async function load() {
    vi.resetModules();
    return import('./applock-gate.js');
}

beforeEach(() => { calls.length = 0; finishUnlock = null; uiOptions = null; });

describe('appLockGate', () => {
    it('loads the locale, then opens the lock with only the sealed localStorage', async () => {
        const { appLockGate } = await load();
        const win = fakeWin();
        const gate = appLockGate({ doc: {}, win });
        await gate.shown;
        expect(calls).toEqual(['initI18n', 'applyStaticI18n', 'installFocusTrap', 'installDialogDismiss', 'activate', 'createAppLock', 'requireUnlockAtBoot:{"openOnly":true}']);
        expect(win.proxionAppStorage).toBeTruthy();
        let opened = false;
        gate.opened.then(() => { opened = true; });
        await Promise.resolve();
        expect(opened).toBe(false);
        finishUnlock(true);
        const { appLock, appLockUi } = await gate.opened;
        expect(appLock).toEqual({ id: 'lock' });
        expect(typeof appLockUi.requireUnlockAtBoot).toBe('function');
    });

    it('starts once', async () => {
        const { appLockGate } = await load();
        const win = fakeWin();
        expect(appLockGate({ doc: {}, win })).toBe(appLockGate({ doc: {}, win }));
        await appLockGate().shown;
        expect(calls.filter(c => c === 'initI18n')).toHaveLength(1);
    });

    it('takes the claim code off the address before anything else', async () => {
        const { appLockGate } = await load();
        const win = fakeWin('#claim=' + 'a'.repeat(20));
        const gate = appLockGate({ doc: {}, win });
        expect(gate.claimCode).toBe('a'.repeat(20));
        expect(win.history.replaceState).toHaveBeenCalled();
        expect(calls).toEqual(['initI18n']);
    });

    it('holds store callbacks until main.js binds them, then calls them directly', async () => {
        const { appLockGate, bindAppLockHooks } = await load();
        await appLockGate({ doc: {}, win: fakeWin() }).shown;
        const setAllSealers = vi.fn(() => 'sealed');
        const pending = uiOptions.setAllSealers('s', { required: true });
        expect(setAllSealers).not.toHaveBeenCalled();
        bindAppLockHooks({ setAllSealers, sealLeftovers: vi.fn(), clearCaches: vi.fn(), showToast: vi.fn() });
        expect(await pending).toBe('sealed');
        expect(uiOptions.setAllSealers('t')).toBe('sealed');
        expect(setAllSealers).toHaveBeenLastCalledWith('t');
    });

    it('keeps the lock up until main.js has bound its hooks', async () => {
        const { appLockGate, bindAppLockHooks } = await load();
        await appLockGate({ doc: {}, win: fakeWin() }).shown;
        let opened = false;
        uiOptions.openStorage('sealer').then(() => { opened = true; });
        await new Promise(r => setTimeout(r, 0));
        const { appStorage } = await import('./sealed-local.js');
        expect(appStorage.setSealer).toHaveBeenCalledWith('sealer');
        expect(opened).toBe(false);
        bindAppLockHooks({ setAllSealers: vi.fn(), sealLeftovers: vi.fn(), clearCaches: vi.fn(), showToast: vi.fn() });
        await new Promise(r => setTimeout(r, 0));
        expect(opened).toBe(true);
    });
});
