// Sealed localStorage. Everything the app keeps in localStorage lives here,
// sealed under the App Lock data key, except the few names in PLAIN_KEYS that
// the boot path reads before App Lock opens. Each value is stored as
// `proxion_sl:<tag>`, where the tag is an HMAC of its name, so neither names
// (peer ids, WebIDs, room ids) nor values are readable without the App Lock
// secret. docs/SECURITY-MODEL.md lists every name and its class.
//
// Reads and writes stay synchronous: when App Lock opens, values are opened
// into memory once, and writes are sealed and stored in the background. While
// locked, the open tab keeps what it already read and holds new writes in
// memory until the next unlock seals them. Until activate() is called (unit
// tests, pages that are not the app) it passes straight through to localStorage.

export const SEALED_LOCAL_PREFIX = 'proxion_sl:';
const PURPOSE = 'sealed-local';

/** Class (a): stays readable before unlock. Each one's reason is in docs/SECURITY-MODEL.md. */
export const PLAIN_KEYS = Object.freeze([
    'proxion_applock_vault', 'proxion_applock_idle_ms', 'proxion_applock_swept',
    'proxion_theme', 'proxion_locale', 'proxion_i18n_push', 'proxion_mode',
]);
/** Records sealed by their own store (room-e2e-keys.js, native-room-keys.js) or by this one. */
export const OWN_STORE_PREFIXES = Object.freeze([
    SEALED_LOCAL_PREFIX, 'proxion_room_e2e:', 'proxion_room_e2e_s:', 'proxion_nroom_e2e:', 'proxion_nroom_e2e_s:',
]);
// The Solid sign-in library writes these itself: the PKCE state of a sign-in
// in progress and a random session id.
// signin-storage.js keeps the web app's sign-in records plain for the same reason.
const LIBRARY_PREFIXES = ['oidc.', 'solidClientAuthn:', 'proxion_signin:'];
// Settings named before the proxion_ prefix, and the sign-in library's session
// records, which reach it through this store (auth.js).
const LEGACY_KEYS = new Set(['soundEnabled', 'desktopNotifEnabled', 'dmHistoryEnabled', 'notifAskedInContext', 'theme']);
const SEALED_FAMILIES = ['solidClientAuthenticationUser:', 'issuerConfig:'];

const plainSet = new Set(PLAIN_KEYS);
/** True for a name that stays in plain localStorage. */
export function isPlainKey(name) {
    const key = String(name);
    return plainSet.has(key) || OWN_STORE_PREFIXES.some(p => key.startsWith(p)) || LIBRARY_PREFIXES.some(p => key.startsWith(p));
}
/** True for a plain localStorage name this store takes over (sealed at the first unlock, then removed). */
export function isSealedName(name) {
    const key = String(name);
    if (isPlainKey(key)) return false;
    return key.startsWith('proxion_') || LEGACY_KEYS.has(key) || SEALED_FAMILIES.some(p => key.startsWith(p));
}

export function createSealedLocalStorage({ backing = () => globalThis.localStorage, win = globalThis } = {}) {
    let active = false, sealer = null, hydrated = false, writing = null, keysCache = null;
    const values = new Map();       // name -> value, while active
    const dirty = new Set();        // names whose stored copy is out of date
    const tagOf = new Map(), nameOfTag = new Map();
    const raw = () => { try { return backing() || null; } catch { return null; } };
    const routed = name => active && !isPlainKey(name);
    const rawKeys = store => {
        const out = [];
        try { for (let i = 0; i < store.length; i++) { const k = store.key(i); if (k != null) out.push(k); } } catch { /* storage off */ }
        return out;
    };

    async function tagFor(s, name) {
        if (tagOf.has(name)) return tagOf.get(name);
        const tag = await s.tag('sealed-local:' + name);
        tagOf.set(name, tag); nameOfTag.set(tag, name);
        return tag;
    }

    async function openRecord(s, tag, value) {
        let rec;
        try { rec = await s.open(value, PURPOSE, tag); } catch { return null; }
        if (!Array.isArray(rec) || rec.length !== 2 || typeof rec[0] !== 'string' || typeof rec[1] !== 'string') return null;
        tagOf.set(rec[0], tag); nameOfTag.set(tag, rec[0]);
        return rec;
    }

    async function hydrate(s) {
        const store = raw();
        if (!store) return;
        const found = new Set();
        for (const k of rawKeys(store)) {
            if (!k.startsWith(SEALED_LOCAL_PREFIX)) continue;
            const rec = await openRecord(s, k.slice(SEALED_LOCAL_PREFIX.length), store.getItem(k));
            if (!rec) continue;
            found.add(rec[0]);
            if (!dirty.has(rec[0])) values.set(rec[0], rec[1]);
        }
        // Plain originals from before this store: taken over once, then removed.
        for (const k of rawKeys(store)) {
            if (!isSealedName(k)) continue;
            if (!found.has(k) && !dirty.has(k)) { const v = store.getItem(k); if (v !== null) values.set(k, v); }
            dirty.add(k);
        }
        keysCache = null;
    }

    async function writeOne(s, name) {
        const store = raw();
        if (!store) return;
        const tag = await tagFor(s, name);
        if (values.has(name)) {
            const value = values.get(name);
            const sealed = await s.seal([name, value], PURPOSE, tag);
            if (sealer !== s) { dirty.add(name); return; }
            if (values.get(name) !== value) return;   // a newer write is queued
            store.setItem(SEALED_LOCAL_PREFIX + tag, sealed);
        } else {
            store.removeItem(SEALED_LOCAL_PREFIX + tag);
        }
        if (isSealedName(name)) store.removeItem(name);
    }

    function schedule() {
        if (writing) return writing;
        if (!active || !sealer || !hydrated || !dirty.size) return Promise.resolve();
        writing = (async () => {
            const failed = new Set();
            try {
                while (dirty.size && sealer) {
                    const s = sealer;
                    const names = [...dirty];
                    dirty.clear();
                    for (const name of names) {
                        try { await writeOne(s, name); } catch { failed.add(name); }
                    }
                }
            } finally {
                for (const name of failed) dirty.add(name);
                writing = null;
            }
        })();
        return writing;
    }
    const changed = name => { keysCache = null; dirty.add(name); schedule(); };

    async function onRemoteChange(event) {
        const s = sealer;
        if (!active || !s || !hydrated || typeof event?.key !== 'string' || !event.key.startsWith(SEALED_LOCAL_PREFIX)) return;
        const tag = event.key.slice(SEALED_LOCAL_PREFIX.length);
        if (event.newValue == null) {
            const name = nameOfTag.get(tag);
            if (name && !dirty.has(name)) { values.delete(name); keysCache = null; }
            return;
        }
        const rec = await openRecord(s, tag, event.newValue);
        if (rec && !dirty.has(rec[0])) { values.set(rec[0], rec[1]); keysCache = null; }
    }

    const api = {
        /** Takes over sealed names: from now on they are read from and written to sealed records. */
        activate() {
            if (active) return;
            active = true;
            keysCache = null;
            try { win?.addEventListener?.('storage', e => { onRemoteChange(e).catch(() => {}); }); } catch { /* no window */ }
        },
        isActive: () => active,
        /** Gives the store the App Lock sealer (null when locked). The first one opens what is stored and takes over plain originals. */
        async setSealer(next) {
            sealer = next || null;
            if (!active || !sealer) return;
            if (!hydrated) {
                const s = sealer;
                await hydrate(s);
                if (sealer !== s) return;
                hydrated = true;
            }
            await schedule();
        },
        /** True once stored values have been opened into memory. */
        isOpen: () => !active || hydrated,
        /**
         * Stores one value now and rejects when that fails, leaving the old value
         * in place, like a localStorage.setItem that throws. For records whose
         * loss would matter (ratchet state, prepared sends).
         */
        async setItemDurable(name, value) {
            name = String(name);
            if (!routed(name)) { api.setItem(name, value); return; }
            const s = sealer;
            if (!s || !hydrated) throw Error('App lock is locked');
            const had = values.has(name), prev = values.get(name), next = String(value);
            values.set(name, next); keysCache = null;
            try {
                await writeOne(s, name);
                if (sealer !== s) throw Error('App lock is locked');
            } catch (err) {
                if (values.get(name) === next) { if (had) values.set(name, prev); else values.delete(name); keysCache = null; }
                throw err;
            }
        },
        /** Reopens every stored value from disk (this tab is taking over from another). */
        async refresh() {
            const s = sealer, store = raw();
            if (!active || !s || !hydrated || !store) return;
            const seen = new Set();
            for (const k of rawKeys(store)) {
                if (!k.startsWith(SEALED_LOCAL_PREFIX)) continue;
                const rec = await openRecord(s, k.slice(SEALED_LOCAL_PREFIX.length), store.getItem(k));
                if (!rec || sealer !== s) continue;
                seen.add(rec[0]);
                if (!dirty.has(rec[0])) values.set(rec[0], rec[1]);
            }
            if (sealer !== s) return;
            for (const name of [...values.keys()]) if (!seen.has(name) && !dirty.has(name)) values.delete(name);
            keysCache = null;
        },
        /** Resolves once every write made so far is stored (at once while locked). */
        async flush() {
            for (;;) {
                if (writing) { await writing; continue; }
                if (dirty.size && sealer && hydrated && active) { await schedule(); continue; }
                return;
            }
        },
        /** Forgets everything in memory (the device is being erased). */
        reset() {
            values.clear(); dirty.clear(); tagOf.clear(); nameOfTag.clear();
            sealer = null; hydrated = false; keysCache = null;
        },
        getItem(name) {
            name = String(name);
            if (!routed(name)) { const store = raw(); return store ? store.getItem(name) : null; }
            return values.has(name) ? values.get(name) : null;
        },
        setItem(name, value) {
            name = String(name);
            if (!routed(name)) { const store = raw(); if (!store) throw Error('storage unavailable'); store.setItem(name, String(value)); return; }
            const next = String(value);
            if (values.get(name) === next) return;
            values.set(name, next);
            changed(name);
        },
        removeItem(name) {
            name = String(name);
            if (!routed(name)) { raw()?.removeItem(name); return; }
            if (!values.has(name) && hydrated) return;
            values.delete(name);
            changed(name);
        },
        /** Removes every sealed value (plain names are left to their owners). */
        clear() {
            if (!active) { raw()?.clear(); return; }
            for (const name of [...values.keys()]) api.removeItem(name);
            keysCache = null;
        },
        key(index) {
            if (!active) { const store = raw(); return store ? store.key(index) : null; }
            if (!keysCache) {
                const store = raw();
                keysCache = [...values.keys(), ...(store ? rawKeys(store).filter(k => isPlainKey(k) && !k.startsWith(SEALED_LOCAL_PREFIX)) : [])];
            }
            return index >= 0 && index < keysCache.length ? keysCache[index] : null;
        },
        get length() {
            if (!active) { const store = raw(); return store ? store.length : 0; }
            api.key(0);
            return keysCache.length;
        },
    };
    return api;
}

/** The app's storage: use it wherever the app would use localStorage. */
export const appStorage = createSealedLocalStorage();
