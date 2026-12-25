import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createAppLock } from './applock.js';
import { createAppLockUi, appLockTestPassphrase } from './applock-ui.js';

function makeDom() {
    const elements = new Map();
    function makeEl(id, tag = 'div') {
        const listeners = new Map();
        const el = {
            id,
            tagName: tag.toUpperCase(),
            style: {},
            dataset: {},
            value: '',
            textContent: '',
            hidden: false,
            disabled: false,
            children: [],
            focused: false,
            focus() { this.focused = true; },
            select() {},
            attrs: {},
            setAttribute(name, value) { this.attrs[name] = String(value); },
            replaceChildren(...nodes) { this.children = nodes; },
            appendChild(n) { this.children.push(n); },
            addEventListener(type, fn) {
                const list = listeners.get(type) || [];
                list.push(fn);
                listeners.set(type, list);
            },
            async trigger(type, event = {}) {
                event.preventDefault ??= () => {};
                event.target ??= el;
                for (const fn of listeners.get(type) || []) await fn(event);
            },
        };
        if (id) elements.set(id, el);
        return el;
    }

    const ids = [
        'app-lock-screen', 'app-lock-device-btn', 'app-lock-form', 'app-lock-passphrase',
        'app-lock-error', 'app-lock-submit', 'app-lock-wipe-btn',
        'app-lock-setup-screen', 'app-lock-setup-form', 'app-lock-setup-passphrase', 'app-lock-setup-confirm',
        'app-lock-setup-rule', 'app-lock-setup-error', 'app-lock-setup-submit', 'app-lock-setup-device-btn',
        'applock-on-panel', 'applock-lock-now-btn', 'applock-add-device-btn', 'applock-device-slots',
        'applock-idle-select', 'applock-change-form', 'applock-change-passphrase', 'applock-change-confirm',
        'applock-change-error',
    ];
    for (const id of ids) makeEl(id);

    const docListeners = new Map();
    const doc = {
        visibilityState: 'visible',
        getElementById: id => elements.get(id) || null,
        createElement: tag => makeEl(null, tag),
        addEventListener(type, fn) {
            const list = docListeners.get(type) || [];
            list.push(fn);
            docListeners.set(type, list);
        },
        trigger(type) {
            for (const fn of docListeners.get(type) || []) fn();
        },
    };
    const winListeners = new Map();
    const win = {
        addEventListener(type, fn) {
            const list = winListeners.get(type) || [];
            list.push(fn);
            winListeners.set(type, list);
        },
        trigger(type) {
            for (const fn of winListeners.get(type) || []) fn();
        },
    };
    return { doc, win, el: id => elements.get(id) };
}

function makeStorage() {
    const m = new Map();
    return {
        getItem: k => m.get(k) ?? null,
        setItem: (k, v) => m.set(k, String(v)),
        removeItem: k => m.delete(k),
    };
}

const fastVaultOps = {
    async addPassphraseSlot(vault, _dk, pass) {
        return { ...vault, slots: [...vault.slots.filter(s => s.kind !== 'passphrase'), { id: 'p1', kind: 'passphrase', pass }] };
    },
    async unlockWithPassphrase(vault, pass) {
        const s = vault.slots.find(x => x.kind === 'passphrase');
        return s?.pass === pass ? new Uint8Array(32).fill(7) : null;
    },
};

describe('app lock screen, settings, and idle and visibility relock', () => {
    let storage, dom, clock, timers, appLock, setAllSealers, sealLeftovers, clearCaches, confirmCalls, showToast, onWiped;

    beforeEach(() => {
        storage = makeStorage();
        dom = makeDom();
        clock = 1000;
        timers = new Map();
        let tid = 1;
        setAllSealers = vi.fn(async () => {});
        sealLeftovers = vi.fn(async () => {});
        clearCaches = vi.fn();
        confirmCalls = [];
        showToast = vi.fn();
        onWiped = vi.fn();

        appLock = createAppLock({
            storage,
            vaultOps: fastVaultOps,
            device: {
                enroll: async () => ({ credentialId: 'cred-1', salt: new Uint8Array(48).fill(1), prfOutput: new Uint8Array(32).fill(2) }),
                evaluate: async () => new Uint8Array(32).fill(2),
            },
            wipeDevice: vi.fn(async () => {}),
            now: () => clock,
            setTimer: (fn, ms) => { const id = tid++; timers.set(id, { fn, at: clock + ms }); return id; },
            clearTimer: id => timers.delete(id),
        });
    });

    function makeUi(extra = {}) {
        return createAppLockUi({
            appLock,
            setAllSealers,
            sealLeftovers,
            clearCaches,
            showConfirm: (_body, onOk) => confirmCalls.push(onOk),
            showToast,
            t: (k, v) => v ? `${k}:${JSON.stringify(v)}` : k,
            onWiped,
            doc: dom.doc,
            win: dom.win,
            now: () => clock,
            setTimer: (fn, ms) => { timers.set(fn, { fn, at: clock + ms }); return fn; },
            clearTimer: id => timers.delete(id),
            ...extra,
        });
    }

    it('blocks the boot on a required setup screen when no vault exists, then seals what is stored', async () => {
        const ui = makeUi();
        let resolved = false;
        const boot = ui.requireUnlockAtBoot().then(() => { resolved = true; });
        await Promise.resolve(); await Promise.resolve();

        expect(setAllSealers).toHaveBeenCalledWith(null, { required: true });
        expect(setAllSealers).not.toHaveBeenCalledWith(null, { required: false });
        expect(dom.el('app-lock-setup-screen').style.display).toBe('flex');
        expect(dom.el('app-lock-setup-passphrase').focused).toBe(true);
        expect(dom.el('app-lock-setup-rule').textContent).toBe('applock.passphraseRule:{"min":12}');
        // No PublicKeyCredential in this window: no device option.
        expect(dom.el('app-lock-setup-device-btn').hidden).toBe(true);

        dom.el('app-lock-setup-passphrase').value = 'short';
        dom.el('app-lock-setup-confirm').value = 'short';
        await dom.el('app-lock-setup-form').trigger('submit');
        expect(dom.el('app-lock-setup-error').textContent).toBe('applock.passphraseTooShort:{"min":12}');
        expect(appLock.state().enabled).toBe(false);

        dom.el('app-lock-setup-passphrase').value = 'long enough one';
        dom.el('app-lock-setup-confirm').value = 'long enough two';
        await dom.el('app-lock-setup-form').trigger('submit');
        expect(dom.el('app-lock-setup-error').textContent).toBe('applock.passphraseMismatch');
        expect(appLock.state().enabled).toBe(false);
        expect(resolved).toBe(false);

        dom.el('app-lock-setup-confirm').value = 'long enough one';
        await dom.el('app-lock-setup-form').trigger('submit');
        await boot;
        expect(resolved).toBe(true);
        expect(appLock.state()).toMatchObject({ enabled: true, unlocked: true });
        expect(sealLeftovers).toHaveBeenCalledWith(appLock.sealer());
        // Leftovers are sealed before the stores get the sealer.
        expect(sealLeftovers.mock.invocationCallOrder[0]).toBeLessThan(setAllSealers.mock.invocationCallOrder.at(-1));
        expect(setAllSealers).toHaveBeenLastCalledWith(appLock.sealer(), { required: true });
        expect(dom.el('app-lock-setup-screen').style.display).toBe('none');
        expect(dom.el('app-lock-setup-passphrase').value).toBe('');
    });

    it('a setup whose last step failed can be retried without making a second vault', async () => {
        let fail = true;
        setAllSealers = vi.fn(async sealer => { if (sealer && fail) { fail = false; throw Error('disk'); } });
        const ui = makeUi({ setAllSealers });
        const boot = ui.requireUnlockAtBoot();
        await Promise.resolve(); await Promise.resolve();
        dom.el('app-lock-setup-passphrase').value = 'long enough one';
        dom.el('app-lock-setup-confirm').value = 'long enough one';
        await dom.el('app-lock-setup-form').trigger('submit');
        expect(dom.el('app-lock-setup-error').textContent).toBe('common.updateFailed');
        const vault = storage.getItem('proxion_applock_vault');
        expect(vault).toBeTruthy();
        await dom.el('app-lock-setup-form').trigger('submit');
        await boot;
        expect(storage.getItem('proxion_applock_vault')).toBe(vault);
        expect(dom.el('app-lock-setup-screen').style.display).toBe('none');
    });

    it('sets up with the device unlock where the browser has it, and says so when it does not', async () => {
        let enrollOk = false;
        appLock = createAppLock({
            storage,
            vaultOps: fastVaultOps,
            device: {
                enroll: async () => enrollOk ? ({ credentialId: 'cred-1', salt: new Uint8Array(48).fill(1), prfOutput: new Uint8Array(32).fill(2) }) : null,
                evaluate: async () => new Uint8Array(32).fill(2),
            },
            setTimer: () => 0, clearTimer: () => {},
        });
        dom.win.PublicKeyCredential = function PublicKeyCredential() {};
        const ui = makeUi();
        const boot = ui.requireUnlockAtBoot();
        await Promise.resolve(); await Promise.resolve();
        expect(dom.el('app-lock-setup-device-btn').hidden).toBe(false);

        await dom.el('app-lock-setup-device-btn').trigger('click');
        expect(dom.el('app-lock-setup-error').textContent).toBe('applock.deviceSetupUnsupported');
        expect(appLock.state().enabled).toBe(false);

        enrollOk = true;
        await dom.el('app-lock-setup-device-btn').trigger('click');
        await boot;
        expect(appLock.state().methods.map(m => m.kind)).toEqual(['prf']);

        // Device-only lock: the lock screen has no passphrase form, and the
        // only method has no Remove button.
        appLock.lock();
        ui.showLockScreen();
        expect(dom.el('app-lock-form').hidden).toBe(true);
        expect(dom.el('app-lock-device-btn').hidden).toBe(false);
        await appLock.unlockDevice();
        ui.renderSettings();
        expect(dom.el('applock-device-slots').children).toHaveLength(1);
        expect(dom.el('applock-device-slots').children[0].children).toHaveLength(1);
    });

    it('the smoke hook sets up and unlocks with its passphrase only on a loopback page', async () => {
        expect(appLockTestPassphrase({ __proxionAppLockTestPassphrase: 'smoke-pass-1', location: { hostname: '127.0.0.1' } })).toBe('smoke-pass-1');
        expect(appLockTestPassphrase({ __proxionAppLockTestPassphrase: 'smoke-pass-1', location: { hostname: 'proxion.example' } })).toBe('');
        expect(appLockTestPassphrase({ __proxionAppLockTestPassphrase: 'smoke-pass-1', location: { hostname: '127.0.0.2' } })).toBe('smoke-pass-1');
        expect(appLockTestPassphrase({ __proxionAppLockTestPassphrase: 'smoke-pass-1', location: { hostname: '127.0.0.1.example' } })).toBe('');
        expect(appLockTestPassphrase({ location: { hostname: 'localhost' } })).toBe('');
        expect(appLockTestPassphrase({ __proxionAppLockTestPassphrase: 7, location: { hostname: 'localhost' } })).toBe('');

        dom.win.__proxionAppLockTestPassphrase = 'smoke-pass-1';
        dom.win.location = { hostname: '127.0.0.1' };
        await makeUi().requireUnlockAtBoot();
        expect(appLock.state()).toMatchObject({ enabled: true, unlocked: true });
        expect(appLock.idleMs()).toBe(0);
        expect(dom.el('app-lock-setup-screen').style.display).not.toBe('flex');

        appLock.lock();
        await makeUi().requireUnlockAtBoot();
        expect(appLock.state().unlocked).toBe(true);
        expect(dom.el('app-lock-screen').style.display).not.toBe('flex');
    });

    it('locks stores before boot unlock, shows device button first when enrolled, handles wrong passphrase, and unlocks', async () => {
        await appLock.enable('correct-horse-1');
        await appLock.addDeviceUnlock();
        appLock.lock();

        const ui = makeUi();
        let resolved = false;
        const bootPromise = ui.requireUnlockAtBoot().then(() => { resolved = true; });
        await Promise.resolve();

        expect(setAllSealers).toHaveBeenCalledWith(null, { required: true });
        expect(dom.el('app-lock-screen').style.display).toBe('flex');
        expect(dom.el('app-lock-device-btn').hidden).toBe(false);
        expect(dom.el('app-lock-device-btn').focused).toBe(true);
        expect(resolved).toBe(false);

        dom.el('app-lock-passphrase').value = 'wrong';
        await dom.el('app-lock-form').trigger('submit');
        expect(dom.el('app-lock-error').textContent).toBe('applock.wrongPassphrase');
        expect(resolved).toBe(false);

        dom.el('app-lock-passphrase').value = 'correct-horse-1';
        await dom.el('app-lock-form').trigger('submit');
        await bootPromise;

        expect(resolved).toBe(true);
        expect(dom.el('app-lock-screen').style.display).toBe('none');
        expect(setAllSealers).toHaveBeenLastCalledWith(appLock.sealer(), { required: true });
    });

    it('wipes local data behind confirmation on lock screen', async () => {
        await appLock.enable('pass-word-1 extra');
        appLock.lock();
        const ui = makeUi();
        ui.requireUnlockAtBoot();
        await Promise.resolve();

        await dom.el('app-lock-wipe-btn').trigger('click');
        expect(confirmCalls).toHaveLength(1);
        await confirmCalls[0]();
        expect(appLock.state().enabled).toBe(false);
        expect(onWiped).toHaveBeenCalledOnce();
    });

    it('settings: device unlock, passphrase change rules, idle timeout, and no way to turn the lock off', async () => {
        await appLock.enable('pass-word-a extra');
        const ui = makeUi();
        ui.wireSettings();
        expect(dom.el('applock-on-panel').hidden).toBe(false);
        const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
        expect(html).not.toMatch(/applock-disable-btn|applock-enable-form/);
        // Escape cannot dismiss the setup or lock screen.
        for (const id of ['app-lock-setup-screen', 'app-lock-screen']) {
            expect(html).toMatch(new RegExp(`<div id="${id}"[^>]*data-modal-persistent`));
        }

        await dom.el('applock-add-device-btn').trigger('click');
        expect(dom.el('applock-device-slots').children).toHaveLength(1);
        // Passphrase plus device: the device slot can be removed.
        expect(dom.el('applock-device-slots').children[0].children).toHaveLength(2);

        dom.el('applock-idle-select').value = '60000';
        await dom.el('applock-idle-select').trigger('change');
        expect(appLock.idleMs()).toBe(60000);

        dom.el('applock-change-passphrase').value = 'short';
        dom.el('applock-change-confirm').value = 'short';
        await dom.el('applock-change-form').trigger('submit');
        expect(dom.el('applock-change-error').textContent).toBe('applock.passphraseTooShort:{"min":12}');

        dom.el('applock-change-passphrase').value = 'pass-word-new';
        dom.el('applock-change-confirm').value = 'pass-word-new';
        await dom.el('applock-change-form').trigger('submit');
        expect(showToast).toHaveBeenCalledWith('applock.passphraseChanged');
        appLock.lock();
        expect(await appLock.unlockPassphrase('pass-word-new')).toBe(true);
    });

    it('relocks on visibility hidden after idle time and clears in-memory caches', async () => {
        await appLock.enable('pass-word-1 extra');
        appLock.setIdleMs(60000);
        const ui = makeUi();
        ui.startActivityWatch();

        dom.doc.visibilityState = 'hidden';
        dom.doc.trigger('visibilitychange');
        clock += 60001;
        dom.doc.visibilityState = 'visible';
        dom.doc.trigger('visibilitychange');

        expect(appLock.state().unlocked).toBe(false);
        expect(clearCaches).toHaveBeenCalledOnce();
        expect(setAllSealers).toHaveBeenCalledWith(null, { required: true });
        expect(dom.el('app-lock-screen').style.display).toBe('flex');
    });
});
