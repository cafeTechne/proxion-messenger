// The Solid sign-in library's session records, and whether a reload has a
// sign-in to finish before App Lock opens.
//
// The library keeps tokens and the WebID in memory only, so every reload goes to
// the provider and back. In the web app its records (provider address, public
// client id and the one-time PKCE values) stay in plain localStorage, so that
// round trip is done before the passphrase is asked for, once.
import { appStorage } from './sealed-local.js';
import { detectMode } from './transport.js';

export const SIGNIN_PREFIX = 'proxion_signin:';

export function createSignInStorage({
    mode = detectMode, sealed = appStorage, plain = () => globalThis.localStorage, keep = () => false,
} = {}) {
    const readPlain = key => { try { return plain().getItem(SIGNIN_PREFIX + key); } catch { return null; } };
    const dropPlain = key => { try { plain().removeItem(SIGNIN_PREFIX + key); } catch { /* storage off */ } };
    return {
        // A record sealed by an earlier version is read until it is next written.
        async get(key) { return readPlain(key) || sealed.getItem(key) || undefined; },
        async set(key, value) {
            if (mode() === 'web') {
                plain().setItem(SIGNIN_PREFIX + key, value);
                sealed.removeItem(key);
            } else {
                sealed.setItem(key, value);
            }
            // The library redirects next: finish storing first.
            await sealed.flush();
        },
        async delete(key) {
            if (keep()) return;
            dropPlain(key); sealed.removeItem(key); await sealed.flush();
        },
    };
}

/** Removes the plain records (sign-out). */
export function clearSignInRecords(store = globalThis.localStorage) {
    try {
        for (let i = store.length - 1; i >= 0; i--) {
            const k = store.key(i);
            if (k && k.startsWith(SIGNIN_PREFIX)) store.removeItem(k);
        }
    } catch { /* storage off */ }
}

/** True when this page load should finish or renew a sign-in before the lock screen. */
export function hasPendingSignIn({
    location = globalThis.location, store = globalThis.localStorage, mode = detectMode,
    online = globalThis.navigator?.onLine !== false,
} = {}) {
    try {
        if (mode() !== 'web' || !online) return false;
        const query = new URLSearchParams(location.search);
        // Back from the provider.
        if (query.has('state') && (query.has('code') || query.has('error'))) return true;
        // A plain reload. An invite or notification address is left as it is,
        // since the trip to the provider would drop it.
        if (location.search || location.hash) return false;
        if (!store.getItem('solidClientAuthn:currentSession')) return false;
        for (let i = 0; i < store.length; i++) {
            if (store.key(i)?.startsWith(SIGNIN_PREFIX)) return true;
        }
        return false;
    } catch { return false; }
}
