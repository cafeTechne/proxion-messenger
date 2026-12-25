import { describe, it, expect, vi } from 'vitest';
import { isIos, isStandalone, isIosSafariTab, installState, createInstallController, renderInstallRow } from './install-prompt.js';

const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari', platform: 'iPhone', maxTouchPoints: 5, standalone: false };
const ipadDesktopUa = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5, standalone: false };
const mac = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 };
const android = { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome', platform: 'Linux armv8l', maxTouchPoints: 5 };
const win = (standalone = false) => ({ matchMedia: () => ({ matches: standalone }), addEventListener: vi.fn() });

describe('detection', () => {
    it('recognises iPhone and iPadOS with a desktop user agent', () => {
        expect(isIos(iphone)).toBe(true);
        expect(isIos(ipadDesktopUa)).toBe(true);
        expect(isIos(mac)).toBe(false);
        expect(isIos(android)).toBe(false);
        expect(isIos(null)).toBe(false);
    });
    it('standalone from display-mode or navigator.standalone', () => {
        expect(isStandalone(win(true), android)).toBe(true);
        expect(isStandalone(win(false), { ...iphone, standalone: true })).toBe(true);
        expect(isStandalone(win(false), iphone)).toBe(false);
        expect(isStandalone({ matchMedia() { throw new Error('x'); } }, android)).toBe(false);
    });
    it('iOS Safari tab needs navigator.standalone === false', () => {
        expect(isIosSafariTab(win(), iphone)).toBe(true);
        expect(isIosSafariTab(win(), { ...iphone, standalone: undefined })).toBe(false); // other iOS browsers
        expect(isIosSafariTab(win(true), iphone)).toBe(false);
        expect(isIosSafariTab(win(), android)).toBe(false);
    });
});

describe('installState', () => {
    it('installed beats everything', () => {
        expect(installState({ win: win(true), nav: iphone, deferred: {} })).toBe('installed');
    });
    it('prompt when the event fired', () => {
        expect(installState({ win: win(), nav: android, deferred: {} })).toBe('prompt');
    });
    it('hint on iOS Safari, none elsewhere without the event', () => {
        expect(installState({ win: win(), nav: iphone })).toBe('ios-hint');
        expect(installState({ win: win(), nav: android })).toBe('none');
        expect(installState({ win: win(), nav: mac })).toBe('none');
    });
});

describe('controller', () => {
    function setup(nav = android) {
        const handlers = {};
        const w = { matchMedia: () => ({ matches: false }), addEventListener: (n, f) => { handlers[n] = f; } };
        return { handlers, c: createInstallController({ win: w, nav }) };
    }
    it('captures the event, prompts once, and clears it', async () => {
        const { handlers, c } = setup();
        expect(c.state()).toBe('none');
        const seen = vi.fn(); c.subscribe(seen);
        const ev = { preventDefault: vi.fn(), prompt: vi.fn(async () => {}), userChoice: Promise.resolve({ outcome: 'accepted' }) };
        handlers.beforeinstallprompt(ev);
        expect(ev.preventDefault).toHaveBeenCalled();
        expect(c.state()).toBe('prompt');
        expect(await c.install()).toBe('accepted');
        expect(ev.prompt).toHaveBeenCalledTimes(1);
        expect(c.state()).toBe('none');
        expect(await c.install()).toBeNull();
        expect(seen).toHaveBeenCalled();
    });
    it('appinstalled clears the event', () => {
        const { handlers, c } = setup();
        handlers.beforeinstallprompt({ preventDefault() {}, prompt() {} });
        handlers.appinstalled();
        expect(c.state()).toBe('none');
    });
    it('a failing prompt resolves null', async () => {
        const { handlers, c } = setup();
        handlers.beforeinstallprompt({ preventDefault() {}, prompt: async () => { throw new Error('x'); } });
        expect(await c.install()).toBeNull();
    });
});

describe('renderInstallRow', () => {
    const doc = () => {
        const els = Object.fromEntries(['settings-install-row', 'settings-install-btn', 'settings-install-ios'].map((k) => [k, { hidden: true }]));
        return { els, getElementById: (id) => els[id] };
    };
    it('shows only what the state calls for', () => {
        const d = doc();
        renderInstallRow(d, 'prompt');
        expect([d.els['settings-install-row'].hidden, d.els['settings-install-btn'].hidden, d.els['settings-install-ios'].hidden]).toEqual([false, false, true]);
        renderInstallRow(d, 'ios-hint');
        expect([d.els['settings-install-row'].hidden, d.els['settings-install-btn'].hidden, d.els['settings-install-ios'].hidden]).toEqual([false, true, false]);
        renderInstallRow(d, 'installed');
        expect(d.els['settings-install-row'].hidden).toBe(true);
    });
});
