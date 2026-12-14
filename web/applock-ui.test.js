import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createAppLock } from './applock.js';
import { createAppLockUi } from './applock-ui.js';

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
        'applock-enable-form', 'applock-enable-passphrase', 'applock-enable-confirm', 'applock-enable-error',
        'applock-on-panel', 'applock-lock-now-btn', 'applock-add-device-btn', 'applock-device-slots',
        'applock-idle-select', 'applock-change-form', 'applock-change-passphrase', 'applock-change-confirm',
        'applock-change-error', 'applock-disable-btn',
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

describe('Round 618: app lock screen, settings, and idle/visibility relock', () => {
    let storage, dom, clock, timers, appLock, setAllSealers, resealAll, clearCaches, confirmCalls, showToast, onWiped;

    beforeEach(() => {
        storage = makeStorage();
        dom = makeDom();
        clock = 1000;
        timers = new Map();
        let tid = 1;
        setAllSealers = vi.fn(async () => {});
        resealAll = vi.fn(async () => {});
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

    function makeUi() {
        return createAppLockUi({
            appLock,
            setAllSealers,
            resealAll,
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
        });
    }

    it('skips lock screen at boot when no vault exists', async () => {
        const ui = makeUi();
        await ui.requireUnlockAtBoot();
        expect(setAllSealers).toHaveBeenCalledWith(null, { required: false });
        expect(dom.el('app-lock-screen').style.display).not.toBe('flex');
    });

    it('locks stores before boot unlock, shows device button first when enrolled, handles wrong passphrase, and unlocks', async () => {
        await appLock.enable('correct-horse');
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

        dom.el('app-lock-passphrase').value = 'correct-horse';
        await dom.el('app-lock-form').trigger('submit');
        await bootPromise;

        expect(resolved).toBe(true);
        expect(dom.el('app-lock-screen').style.display).toBe('none');
        expect(setAllSealers).toHaveBeenLastCalledWith(appLock.sealer(), { required: true });
    });

    it('wipes local data behind confirmation on lock screen', async () => {
        await appLock.enable('pass-1');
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

    it('wires settings enable, device unlock, passphrase change, idle timeout, and disable (unseal first)', async () => {
        const ui = makeUi();
        ui.wireSettings();

        dom.el('applock-enable-passphrase').value = 'pass-a';
        dom.el('applock-enable-confirm').value = 'pass-b';
        await dom.el('applock-enable-form').trigger('submit');
        expect(dom.el('applock-enable-error').textContent).toBe('applock.passphraseMismatch');
        expect(appLock.state().enabled).toBe(false);

        dom.el('applock-enable-confirm').value = 'pass-a';
        await dom.el('applock-enable-form').trigger('submit');
        expect(appLock.state().enabled).toBe(true);
        expect(resealAll).toHaveBeenCalledWith(null, appLock.sealer());
        expect(dom.el('applock-on-panel').hidden).toBe(false);

        await dom.el('applock-add-device-btn').trigger('click');
        expect(dom.el('applock-device-slots').children).toHaveLength(1);

        dom.el('applock-idle-select').value = '60000';
        await dom.el('applock-idle-select').trigger('change');
        expect(appLock.idleMs()).toBe(60000);

        dom.el('applock-change-passphrase').value = 'pass-new';
        dom.el('applock-change-confirm').value = 'pass-new';
        await dom.el('applock-change-form').trigger('submit');
        expect(showToast).toHaveBeenCalledWith('applock.passphraseChanged');

        const sealerBeforeDisable = appLock.sealer();
        await dom.el('applock-disable-btn').trigger('click');
        expect(confirmCalls).toHaveLength(1);
        await confirmCalls[0]();
        expect(resealAll).toHaveBeenCalledWith(sealerBeforeDisable, null);
        expect(setAllSealers).toHaveBeenLastCalledWith(null, { required: false });
        expect(appLock.state().enabled).toBe(false);
    });

    it('relocks on visibility hidden after idle time and clears in-memory caches', async () => {
        await appLock.enable('pass-1');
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
