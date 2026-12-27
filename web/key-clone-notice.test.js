// The "Keys were restored on another device" banner (key-clone-notice.js):
// shown while the published epoch is ahead, dismissed for the session only,
// and the published epoch read again on focus, visibility and a slow timer.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createKeyCloneNotice, RECHECK_MS, MIN_GAP_MS } from './key-clone-notice.js';

function target() {
    const handlers = {};
    return {
        addEventListener: (type, fn) => { (handlers[type] ||= new Set()).add(fn); },
        removeEventListener: (type, fn) => { handlers[type]?.delete(fn); },
        fire: (type) => { for (const fn of handlers[type] || []) fn({ type }); },
        count: (type) => handlers[type]?.size || 0,
    };
}
function element() {
    const classes = new Set();
    return Object.assign(target(), {
        classList: {
            contains: (c) => classes.has(c),
            toggle: (c, on) => { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
        },
    });
}
function makeDoc() {
    const els = { 'key-clone-banner': element(), 'key-clone-settings': element(), 'key-clone-dismiss': element() };
    return Object.assign(target(), { visibilityState: 'visible', getElementById: (id) => els[id] || null, els });
}
function memorySession() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m };
}

function fixture({ ahead = false } = {}) {
    const doc = makeDoc(), win = target(), session = memorySession();
    let status = { local: 0, published: 0, ahead };
    let clock = 1_000_000;
    const listeners = new Set();
    const timers = [];
    const refresh = vi.fn(async () => status);
    const openSettings = vi.fn();
    const notice = createKeyCloneNotice({
        doc, win, session, getStatus: () => status, refresh, openSettings,
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        now: () => clock,
        setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: vi.fn(),
    });
    return {
        doc, win, session, notice, refresh, openSettings, timers, listeners,
        shown: () => doc.els['key-clone-banner'].classList.contains('visible'),
        setStatus: (next) => { status = { ...status, ...next }; },
        publish: (next) => { status = { ...status, ...next }; for (const fn of listeners) fn(status); },
        advance: (ms) => { clock += ms; },
    };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('restored-elsewhere notice', () => {
    it('stays hidden while this browser holds the newest epoch', () => {
        const h = fixture();
        h.notice.start();
        expect(h.shown()).toBe(false);
    });

    it('shows when the published epoch is ahead, and when an update says so', () => {
        const h = fixture({ ahead: true });
        h.notice.start();
        expect(h.shown()).toBe(true);
        h.publish({ ahead: false });
        expect(h.shown()).toBe(false);
        h.publish({ ahead: true, published: 3 });
        expect(h.shown()).toBe(true);
    });

    it('says "replaced" when the higher epoch names another key, and "restored" when it names this one', () => {
        const h = fixture({ ahead: true });
        const textEl = () => {
            const attrs = {};
            return { textContent: '', setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: (k) => attrs[k] ?? null };
        };
        h.doc.els['key-clone-title'] = textEl();
        h.doc.els['key-clone-body'] = textEl();
        h.setStatus({ published: 2, replaced: true });
        h.notice.start();
        expect(h.shown()).toBe(true);
        expect(h.doc.els['key-clone-title'].textContent).toBe('keyClone.replacedTitle');
        expect(h.doc.els['key-clone-body'].getAttribute('data-i18n')).toBe('keyClone.replacedBody');
        h.publish({ ahead: true, published: 3, replaced: false });
        expect(h.doc.els['key-clone-title'].textContent).toBe('keyClone.title');
        expect(h.doc.els['key-clone-body'].textContent).toBe('keyClone.body');
    });

    it('opens Settings from the banner', () => {
        const h = fixture({ ahead: true });
        h.notice.start();
        h.doc.els['key-clone-settings'].fire('click');
        expect(h.openSettings).toHaveBeenCalledTimes(1);
        expect(h.shown()).toBe(true);
    });

    it('is dismissed for this browser session only, until a later restore', () => {
        const h = fixture({ ahead: true });
        h.setStatus({ published: 3 });
        h.notice.start();
        h.doc.els['key-clone-dismiss'].fire('click');
        expect(h.shown()).toBe(false);
        // Only the epoch is kept: no account name in session storage.
        expect([...h.session.map.entries()]).toEqual([['proxion_key_clone_dismissed', '3']]);
        h.publish({ ahead: true, published: 3 });
        expect(h.shown()).toBe(false);
        // Restored again elsewhere: a higher epoch shows it again.
        h.publish({ ahead: true, published: 4 });
        expect(h.shown()).toBe(true);
        // A new session (fresh sessionStorage) shows it again.
        const next = fixture({ ahead: true });
        next.notice.start();
        expect(next.shown()).toBe(true);
    });

    it('still dismisses when session storage is unavailable', () => {
        const h = fixture({ ahead: true });
        h.session.setItem = () => { throw new Error('denied'); };
        h.notice.start();
        h.notice.dismiss();
        expect(h.shown()).toBe(false);
    });

    it('reads the published epoch again on focus and when the page becomes visible, at most once per gap', async () => {
        const h = fixture();
        h.notice.start();
        h.setStatus({ ahead: true, published: 2 });
        h.win.fire('focus');
        h.doc.fire('visibilitychange');   // same return to the app: joined
        await settle();
        expect(h.refresh).toHaveBeenCalledTimes(1);
        expect(h.shown()).toBe(true);
        h.advance(MIN_GAP_MS - 1);
        h.win.fire('focus');
        await settle();
        expect(h.refresh).toHaveBeenCalledTimes(1);
        h.advance(1);
        h.doc.fire('visibilitychange');
        await settle();
        expect(h.refresh).toHaveBeenCalledTimes(2);
        // Hidden: nothing is read.
        h.advance(MIN_GAP_MS);
        h.doc.visibilityState = 'hidden';
        h.doc.fire('visibilitychange');
        await settle();
        expect(h.refresh).toHaveBeenCalledTimes(2);
    });

    it('checks every 15 minutes while visible, and not while hidden', async () => {
        const h = fixture();
        h.notice.start();
        expect(h.timers).toHaveLength(1);
        expect(h.timers[0].ms).toBe(RECHECK_MS);
        expect(RECHECK_MS).toBe(15 * 60 * 1000);
        h.advance(RECHECK_MS);
        h.timers[0].fn();
        await settle();
        expect(h.refresh).toHaveBeenCalledTimes(1);
        h.advance(RECHECK_MS);
        h.doc.visibilityState = 'hidden';
        h.timers[0].fn();
        await settle();
        expect(h.refresh).toHaveBeenCalledTimes(1);
    });

    it('keeps the last state when a read fails', async () => {
        const h = fixture({ ahead: true });
        h.refresh.mockRejectedValueOnce(new Error('offline'));
        h.notice.start();
        await h.notice.check({ force: true });
        expect(h.shown()).toBe(true);
    });

    it('stops listening after stop()', async () => {
        const h = fixture();
        h.notice.start();
        h.notice.stop();
        expect(h.listeners.size).toBe(0);
        expect(h.win.count('focus')).toBe(0);
        expect(h.doc.count('visibilitychange')).toBe(0);
        h.advance(MIN_GAP_MS);
        h.win.fire('focus');
        await settle();
        expect(h.refresh).not.toHaveBeenCalled();
    });

    it('uses role="alert" and puts Key backup settings before danger-styled Replace my keys in index.html', () => {
        const html = readFileSync(fileURLToPath(new URL('./index.html', import.meta.url)), 'utf8');
        const banner = html.match(/<div id="key-clone-banner"[\s\S]*?id="key-clone-dismiss"[\s\S]*?<\/div>/)?.[0] || '';
        expect(banner).toContain('role="alert"');
        expect(banner).not.toContain('role="status"');
        const settingsIdx = banner.indexOf('id="key-clone-settings"');
        const replaceIdx = banner.indexOf('id="key-clone-replace"');
        expect(settingsIdx).toBeGreaterThan(-1);
        expect(replaceIdx).toBeGreaterThan(settingsIdx);
        expect(banner).toMatch(/id="key-clone-replace"[^>]*banner__action--danger/);
    });
});
