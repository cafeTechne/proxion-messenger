import { describe, it, expect } from 'vitest';
import { createSignInStorage, clearSignInRecords, hasPendingSignIn, SIGNIN_PREFIX } from './signin-storage.js';
import { isPlainKey } from './sealed-local.js';

function store(init = {}) {
    const m = new Map(Object.entries(init));
    return {
        get length() { return m.size; }, key: i => [...m.keys()][i] ?? null,
        getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k),
        flush: async () => {},
    };
}
const at = (search = '', hash = '') => ({ search, hash });
const signedIn = () => store({ 'solidClientAuthn:currentSession': 's1', [SIGNIN_PREFIX + 'solidClientAuthenticationUser:s1']: '{}' });

describe('sign-in records', () => {
    it('are plain in the web app and replace a sealed copy', async () => {
        const plain = store(), sealed = store({ k: 'old' });
        const s = createSignInStorage({ mode: () => 'web', sealed, plain: () => plain });
        expect(await s.get('k')).toBe('old');
        await s.set('k', 'new');
        expect(plain.getItem(SIGNIN_PREFIX + 'k')).toBe('new');
        expect(sealed.getItem('k')).toBe(null);
        expect(await s.get('k')).toBe('new');
        await s.delete('k');
        expect(await s.get('k')).toBeUndefined();
        expect(isPlainKey(SIGNIN_PREFIX + 'k')).toBe(true);
    });

    it('stay sealed with a gateway', async () => {
        const plain = store(), sealed = store();
        await createSignInStorage({ mode: () => 'gateway', sealed, plain: () => plain }).set('k', 'v');
        expect(plain.length).toBe(0);
        expect(sealed.getItem('k')).toBe('v');
    });

    it('are removed at sign-out', () => {
        const s = signedIn();
        clearSignInRecords(s);
        expect(s.getItem(SIGNIN_PREFIX + 'solidClientAuthenticationUser:s1')).toBe(null);
    });
});

describe('hasPendingSignIn', () => {
    const check = (location, s = signedIn(), extra = {}) =>
        hasPendingSignIn({ location, store: s, mode: () => 'web', online: true, ...extra });

    it('is true on a signed-in reload and on the way back from the provider', () => {
        expect(check(at())).toBe(true);
        expect(check(at('?code=a&state=b'), store())).toBe(true);
        expect(check(at('?error=interaction_required&state=b'), store())).toBe(true);
    });

    it('is false signed out, offline, with a gateway, or on an invite address', () => {
        expect(check(at(), store())).toBe(false);
        expect(check(at(), signedIn(), { online: false })).toBe(false);
        expect(check(at(), signedIn(), { mode: () => 'gateway' })).toBe(false);
        expect(check(at('?join=x'))).toBe(false);
        expect(check(at('', '#n'))).toBe(false);
    });
});
