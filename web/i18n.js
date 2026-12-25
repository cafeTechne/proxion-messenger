// i18n.js — internationalization core.
//
// Vanilla, dependency-free, factory-free (like a11y.js). Loads a flat dot-key
// locale JSON from locales/<code>.json resolved RELATIVE to this module, so it
// works both at / (gateway) and under a sub-path (GitHub Pages /app/), with
// per-key fallback to English.
//
// Exports:
//   initI18n()               resolve+load the active locale; call once at boot
//   t(key, params?)          plain-text lookup with {name} interpolation
//   tn(key, count, params?)  Intl.PluralRules plural selection (key.one/.other)
//   applyStaticI18n(root?)   translate [data-i18n] / [data-i18n-attr] in the DOM
//   getLocale() / isRTL()    active locale + direction
//   setLocale(code)          persist + reload (honest, cheap re-render)
//   onLocaleChange(cb)       subscribe (for a future live re-render)
//
// Escaping contract: t()/tn() return PLAIN TEXT. Callers keep escaping at the
// HTML sink exactly as before (escHtml). Locale VALUES must never contain markup
// (enforced by scripts/i18n_check.mjs) so a translated string can't open an
// injection path.

// Shippable locales (qps is a test-only generated pseudo-locale, never listed
// here so it's not auto-selected from navigator.languages). Each carries its
// endonym (name in its own language) and a draft flag for the picker.
export const LOCALE_META = {
    en: { name: 'English', draft: false },
    ja: { name: '日本語', draft: true },
    'zh-hans': { name: '中文（简体）', draft: true },
    'zh-hant': { name: '中文（繁體）', draft: true },
    ko: { name: '한국어', draft: true },
    de: { name: 'Deutsch', draft: true },
    fr: { name: 'Français', draft: true },
    es: { name: 'Español', draft: true },
    pt: { name: 'Português', draft: true },
    uk: { name: 'Українська', draft: true },
    it: { name: 'Italiano', draft: true },
    pl: { name: 'Polski', draft: true },
    tr: { name: 'Türkçe', draft: true },
    vi: { name: 'Tiếng Việt', draft: true },
    id: { name: 'Bahasa Indonesia', draft: true },
    ar: { name: 'العربية', draft: true },
};
export const SUPPORTED_LOCALES = Object.keys(LOCALE_META);
const RTL_LANGS = ['ar', 'he', 'fa', 'ur'];

// Chinese has no single base tag: map region/script variants to our two files.
// zh, zh-CN, zh-SG, zh-Hans* → Simplified; zh-TW, zh-HK, zh-MO, zh-Hant* → Traditional.
function _zhScript(lc) {
    if (!lc.startsWith('zh')) return null;
    if (lc.includes('hant') || /-(tw|hk|mo)\b/.test(lc)) return 'zh-hant';
    return 'zh-hans';
}

let _locale = 'en';
let _messages = {};     // active-locale flat map
let _fallback = {};     // en flat map (always loaded)
let _plural = null;
const _listeners = [];

function _navLocales() {
    if (typeof navigator === 'undefined') return ['en'];
    return navigator.languages && navigator.languages.length
        ? navigator.languages : [navigator.language || 'en'];
}

function supportedLocale(value, { pseudo = false } = {}) {
    const code = String(value || '').trim().toLowerCase().replace(/_/g, '-');
    if (pseudo && ['qps', 'qps-ploc'].includes(code)) return 'qps';
    if (SUPPORTED_LOCALES.includes(code)) return code;
    const chinese = _zhScript(code);
    if (chinese) return chinese;
    const base = code.split('-')[0];
    return SUPPORTED_LOCALES.includes(base) ? base : null;
}

// localStorage override → navigator best-match (exact then base) → en. A test-
// only pseudo-locale (qps / qps-ploc) is honored ONLY via the explicit override.
function _resolveLocale() {
    try {
        const saved = localStorage.getItem('proxion_locale');
        const supported = supportedLocale(saved, { pseudo: true });
        if (supported) return supported;
    } catch { /* private mode */ }
    for (const cand of _navLocales()) {
        const supported = supportedLocale(cand);
        if (supported) return supported;
    }
    return 'en';
}

async function _fetchLocale(code) {
    if (typeof fetch !== 'function') return {};
    try {
        // Resolve relative to this module's URL, not root-absolute: import.meta.url
        // is <app-base>/i18n.js, so the locale sits next to the app files whether
        // served at / or at /proxion-messenger/app/. A bare /locales/<code>.json
        // resolves to the domain root and 404s under a sub-path deploy.
        const url = new URL(`locales/${encodeURIComponent(code)}.json`, import.meta.url);
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) return {};
        const data = await res.json();
        if (data && typeof data === 'object') { delete data._meta; return data; }
        return {};
    } catch { return {}; }
}

function _safePluralRules(code) {
    try { return new Intl.PluralRules(code); } catch { return new Intl.PluralRules('en'); }
}

export async function initI18n() {
    _locale = _resolveLocale();
    _fallback = await _fetchLocale('en');
    _messages = _locale === 'en' ? _fallback : await _fetchLocale(_locale);
    _plural = _safePluralRules(_locale);
    _mirrorForServiceWorker();
    _announceLocale();
    return _locale;
}

export function getLocale() { return _locale; }
export function isRTL() { return RTL_LANGS.includes(_locale.split('-')[0]); }

function _lookup(key) {
    if (Object.prototype.hasOwnProperty.call(_messages, key)) return _messages[key];
    if (Object.prototype.hasOwnProperty.call(_fallback, key)) return _fallback[key];
    return null;
}

// Wrap user-supplied text in Unicode isolates (FSI ... PDI) so a name written
// right to left cannot reorder the words around it ("From محمد 2" stays in
// order, in an LTR or an RTL locale). Invisible, and ignored by screen readers.
export function bidiIsolate(s) {
    const v = String(s ?? '');
    return v ? `\u2068${v}\u2069` : v;
}

// Interpolation params that carry peer-chosen text (names, room names,
// message excerpts) and get isolated. Counts, times and sizes do not.
const BIDI_PARAMS = new Set(['name', 'names', 'sender', 'peer', 'user', 'room', 'thread', 'content', 'filename']);

function _interp(str, params) {
    if (!params) return str;
    return str.replace(/\{(\w+)\}/g, (m, k) => {
        if (!Object.prototype.hasOwnProperty.call(params, k)) return m;
        return BIDI_PARAMS.has(k) ? bidiIsolate(params[k]) : String(params[k]);
    });
}

export function t(key, params) {
    const v = _lookup(key);
    // Missing key → return the key itself: visible in the UI and greppable, and
    // never throws mid-render.
    if (v == null) return key;
    return _interp(v, params);
}

export function tn(key, count, params) {
    const n = Number(count) || 0;
    const cat = (_plural || _safePluralRules('en')).select(n);
    const v = _lookup(`${key}.${cat}`) ?? _lookup(`${key}.other`);
    if (v == null) return key;
    return _interp(v, { ...(params || {}), count: n });
}

// Walk the static DOM: text nodes tagged data-i18n, attributes tagged
// data-i18n-attr="title:key;placeholder:key2". English stays in index.html as
// fallback content, so a fetch failure (or `en`) renders unchanged.
export function applyStaticI18n(root) {
    if (typeof document === 'undefined') return;
    const scope = root || document;
    scope.querySelectorAll('[data-i18n]').forEach((el) => {
        const v = _lookup(el.getAttribute('data-i18n'));
        if (v != null) el.textContent = v;
    });
    scope.querySelectorAll('[data-i18n-attr]').forEach((el) => {
        el.getAttribute('data-i18n-attr').split(';').forEach((pair) => {
            const idx = pair.indexOf(':');
            if (idx < 0) return;
            const attr = pair.slice(0, idx).trim();
            const key = pair.slice(idx + 1).trim();
            if (!attr || !key) return;
            const v = _lookup(key);
            if (v != null) el.setAttribute(attr, v);
        });
    });
    try {
        document.documentElement.lang = _locale;
        document.documentElement.dir = isRTL() ? 'rtl' : 'ltr';
    } catch { /* no documentElement in tests */ }
}

export function onLocaleChange(cb) { if (typeof cb === 'function') _listeners.push(cb); }

export function setLocale(code, { reload = true } = {}) {
    const supported = supportedLocale(code, { pseudo: true });
    if (!supported) return false;
    try {
        localStorage.setItem('proxion_locale', supported);
        if (localStorage.getItem('proxion_locale') !== supported) return false;
    } catch { return false; }
    _listeners.forEach(cb => { try { cb(supported); } catch { /* optional listener */ } });
    if (reload) try { location.reload(); } catch { /* non-browser */ }
    return true;
}

// The service worker can't import this module — and can't read localStorage
// (unavailable in the SW scope) — so mirror the locale + the tiny push string
// set into IndexedDB, which the SW push handler CAN read at notify time (G4).
// A localStorage copy is kept too for any same-context reader.
// The worker precaches only English; tell it which locale this page runs in so
// that file is cached for offline boots. Harmless without a worker.
function _announceLocale() {
    try {
        const sw = typeof navigator !== 'undefined' && navigator.serviceWorker;
        if (!sw || _locale === 'en' || !SUPPORTED_LOCALES.includes(_locale)) return;
        sw.ready.then(reg => reg.active?.postMessage({ type: 'cache-locale', code: _locale })).catch(() => { });
    } catch { /* ignore */ }
}

function _mirrorForServiceWorker() {
    const payload = {
        locale: _locale,
        newMessage: _lookup('push.newMessage') || 'New message',
        newMessageFrom: _lookup('push.newMessageFrom') || 'New message from {name}',
        newInvite: _lookup('push.newInvite') || 'New chat invitation',
        missedCall: _lookup('push.missedCall') || 'Missed call',
    };
    try { localStorage.setItem('proxion_i18n_push', JSON.stringify(payload)); } catch { /* ignore */ }
    try {
        if (typeof indexedDB === 'undefined') return;
        const req = indexedDB.open('proxion-i18n', 1);
        req.onupgradeneeded = () => { try { req.result.createObjectStore('kv'); } catch { /* exists */ } };
        req.onsuccess = () => {
            try {
                const tx = req.result.transaction('kv', 'readwrite');
                tx.objectStore('kv').put(payload, 'push');
            } catch { /* ignore */ }
        };
    } catch { /* ignore */ }
}
