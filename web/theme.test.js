import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
    THEME_KEY, readThemePref, writeThemePref, applyTheme, effectiveTheme, initThemePicker, syncThemeColor,
} from './theme.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function memStorage(init = {}) {
    const m = new Map(Object.entries(init));
    return {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => { m.set(k, String(v)); },
        removeItem: (k) => { m.delete(k); },
        _m: m,
    };
}
const throwing = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); },
};
function fakeRoot() {
    const attrs = new Map();
    return {
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    };
}
const mm = (light) => (q) => ({ matches: q === '(prefers-color-scheme: light)' ? light : false });

describe('readThemePref', () => {
    it('defaults to system when nothing is stored', () => {
        expect(readThemePref(memStorage())).toBe('system');
    });
    it('returns a stored dark or light choice', () => {
        expect(readThemePref(memStorage({ [THEME_KEY]: 'dark' }))).toBe('dark');
        expect(readThemePref(memStorage({ [THEME_KEY]: 'light' }))).toBe('light');
    });
    it('treats an unknown stored value as system', () => {
        expect(readThemePref(memStorage({ [THEME_KEY]: 'sepia' }))).toBe('system');
    });
    it('falls back to system when storage throws or is missing', () => {
        expect(readThemePref(throwing)).toBe('system');
        expect(readThemePref(undefined)).toBe('system');
    });
});

describe('writeThemePref', () => {
    it('stores dark and light, and clears the key for system', () => {
        const s = memStorage();
        expect(writeThemePref('light', s)).toBe(true);
        expect(s.getItem(THEME_KEY)).toBe('light');
        expect(writeThemePref('system', s)).toBe(true);
        expect(s._m.has(THEME_KEY)).toBe(false);
    });
    it('coerces an invalid value to system', () => {
        const s = memStorage({ [THEME_KEY]: 'dark' });
        writeThemePref('neon', s);
        expect(s._m.has(THEME_KEY)).toBe(false);
    });
    it('reports failure instead of throwing when storage refuses', () => {
        expect(writeThemePref('dark', throwing)).toBe(false);
        expect(writeThemePref('dark', undefined)).toBe(false);
    });
});

describe('applyTheme and effectiveTheme', () => {
    it('sets data-theme for dark and light, and removes it for system', () => {
        const root = fakeRoot();
        applyTheme('light', root);
        expect(root.getAttribute('data-theme')).toBe('light');
        applyTheme('dark', root);
        expect(root.getAttribute('data-theme')).toBe('dark');
        applyTheme('system', root);
        expect(root.getAttribute('data-theme')).toBe(null);
    });
    it('system follows the OS, a pinned theme ignores it', () => {
        expect(effectiveTheme('system', mm(true))).toBe('light');
        expect(effectiveTheme('system', mm(false))).toBe('dark');
        expect(effectiveTheme('dark', mm(true))).toBe('dark');
        expect(effectiveTheme('light', mm(false))).toBe('light');
    });
    it('system is dark when matchMedia is unavailable', () => {
        expect(effectiveTheme('system', undefined)).toBe('dark');
        expect(effectiveTheme('system', () => { throw new Error('nope'); })).toBe('dark');
    });
});

describe('initThemePicker', () => {
    function fakeSelect() {
        const handlers = {};
        return {
            value: '',
            addEventListener: (ev, fn) => { handlers[ev] = fn; },
            fire(v) { this.value = v; handlers.change(); },
        };
    }
    it('shows the stored choice and saves and applies a change', () => {
        const s = memStorage({ [THEME_KEY]: 'dark' });
        const root = fakeRoot();
        const sel = fakeSelect();
        initThemePicker(sel, { storage: s, root });
        expect(sel.value).toBe('dark');
        sel.fire('light');
        expect(s.getItem(THEME_KEY)).toBe('light');
        expect(root.getAttribute('data-theme')).toBe('light');
        sel.fire('system');
        expect(s._m.has(THEME_KEY)).toBe(false);
        expect(root.getAttribute('data-theme')).toBe(null);
    });
    it('still applies the theme for this session when storage fails', () => {
        const root = fakeRoot();
        const sel = fakeSelect();
        initThemePicker(sel, { storage: throwing, root });
        expect(sel.value).toBe('system');
        sel.fire('light');
        expect(root.getAttribute('data-theme')).toBe('light');
    });
});

describe('theme-boot.js (pre-paint)', () => {
    const src = readFileSync(join(HERE, 'theme-boot.js'), 'utf8');
    function boot(storage) {
        const root = fakeRoot();
        const window = {};
        Object.defineProperty(window, 'localStorage', {
            get() { if (storage === 'deny') throw new Error('SecurityError'); return storage; },
        });
        vm.runInNewContext(src, { window, document: { documentElement: root } });
        return root.getAttribute('data-theme');
    }
    it('agrees with readThemePref + applyTheme', () => {
        for (const v of [null, 'dark', 'light', 'system', 'bogus']) {
            const s = memStorage(v === null ? {} : { [THEME_KEY]: v });
            const root = fakeRoot();
            applyTheme(readThemePref(s), root);
            expect(boot(s)).toBe(root.getAttribute('data-theme'));
        }
    });
    it('does not throw when localStorage access is denied', () => {
        expect(boot('deny')).toBe(null);
        expect(boot(throwing)).toBe(null);
    });
});

describe('theme-color metas', () => {
    function fakeMeta(scheme, color) {
        const attrs = new Map([['name', 'theme-color'], ['data-scheme', scheme], ['data-color', color], ['content', color]]);
        return { getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null), setAttribute: (k, v) => attrs.set(k, String(v)) };
    }
    function fakeDoc() {
        const metas = [fakeMeta('dark', '#111111'), fakeMeta('light', '#eeeeee')];
        const root = fakeRoot();
        return { metas, root, documentElement: root, querySelectorAll: () => metas };
    }
    const contents = (d) => d.metas.map((m) => m.getAttribute('content'));

    it('a pinned theme puts its colour in both metas; system restores each', () => {
        const d = fakeDoc();
        d.root.ownerDocument = d;
        applyTheme('light', d.root);
        expect(contents(d)).toEqual(['#eeeeee', '#eeeeee']);
        applyTheme('dark', d.root);
        expect(contents(d)).toEqual(['#111111', '#111111']);
        applyTheme('system', d.root);
        expect(contents(d)).toEqual(['#111111', '#eeeeee']);
    });
    it('theme-boot.js sets the metas the same way before first paint', () => {
        const src = readFileSync(join(HERE, 'theme-boot.js'), 'utf8');
        for (const v of ['dark', 'light', null]) {
            const booted = fakeDoc();
            const window = { localStorage: memStorage(v ? { [THEME_KEY]: v } : {}) };
            vm.runInNewContext(src, { window, document: booted });
            const viaModule = fakeDoc();
            syncThemeColor(v || 'system', viaModule);
            expect(contents(booted)).toEqual(contents(viaModule));
        }
    });
    it("index.html has one meta per scheme, each matching that theme's --surface-0", () => {
        const html = readFileSync(join(HERE, 'index.html'), 'utf8');
        const css = readFileSync(join(HERE, 'style.css'), 'utf8');
        const meta = (scheme) => html.match(new RegExp(
            `<meta name="theme-color" media="\\(prefers-color-scheme: ${scheme}\\)" content="(#[0-9a-f]{6})" data-scheme="${scheme}" data-color="(#[0-9a-f]{6})">`));
        const dark = meta('dark');
        const light = meta('light');
        expect(dark && light).toBeTruthy();
        expect(dark[1]).toBe(dark[2]);
        expect(light[1]).toBe(light[2]);
        const surfaces = [...css.matchAll(/--surface-0:\s*(#[0-9a-f]{6})/g)].map((m) => m[1]);
        expect(surfaces[0]).toBe(dark[2]);   // :root (dark)
        expect(surfaces[1]).toBe(light[2]);  // :root[data-theme="light"]
        expect(html).not.toMatch(/<meta name="theme-color" content=/);
    });
});

it('reports refused theme persistence without claiming a synchronized preference', () => {
    const handlers=[]; const select={value:'',addEventListener:(_,fn)=>handlers.push(fn)};
    let failed=0,saved=0;initThemePicker(select,{storage:throwing,root:fakeRoot(),onPersisted:()=>saved++,onPersistenceFailure:()=>failed++});
    select.value='dark';handlers[0]();expect(failed).toBe(1);expect(saved).toBe(0);
});
it('reinitializing a theme picker does not stack change handlers', () => {
    const handlers=[];const select={value:'',addEventListener:(_,fn)=>handlers.push(fn)};const storage=memStorage();
    initThemePicker(select,{storage,root:fakeRoot()});initThemePicker(select,{storage,root:fakeRoot()});
    expect(handlers).toHaveLength(1);
});
it('calls the persistence hook with the normalized saved theme', () => {
    const handlers=[];const select={value:'',addEventListener:(_,fn)=>handlers.push(fn)};const saved=[];
    initThemePicker(select,{storage:memStorage(),root:fakeRoot(),onPersisted:theme=>saved.push(theme)});
    select.value='light';handlers[0]();expect(saved).toEqual(['light']);
});
