import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isPrivatePodHost, isPeerPodRootAllowed } from './ssrf.js';

// Stub the browser auth bundle so auth.js imports with a controllable session in
// the node test env (its Session is otherwise the real solid-client-authn one).
vi.mock('./solid-authn.bundle.js', () => ({
    default: {
        Session: class {
            constructor() {
                this.info = { isLoggedIn: true, webId: null };
                const listeners = new Map();
                this.events = { on: (name, fn) => listeners.set(name, fn), emit: name => listeners.get(name)?.() };
            }
            async handleIncomingRedirect() {}
            async login() {}
            async logout() {}
            async fetch() { return { ok: false, status: 404 }; }
        },
    },
}));

import { solidSession, podStorageRoot, solidLogout, discoverStorageRoot, authContext } from './auth.js';

function memLocalStorage() {
    const s = {};
    return {
        getItem: (k) => (k in s ? s[k] : null),
        setItem: (k, v) => { s[k] = String(v); },
        removeItem: (k) => { delete s[k]; },
    };
}

describe('isPrivatePodHost', () => {
    it('flags loopback / private / link-local hosts', () => {
        for (const u of [
            'https://127.0.0.1/', 'http://localhost/', 'https://app.localhost/',
            'https://10.0.0.5/', 'https://192.168.1.9/', 'https://172.16.0.1/',
            'https://169.254.10.10/', 'https://0.0.0.0/',
            'https://[::1]/', 'https://[fe80::1]/', 'https://[fc00::1]/', 'https://[fd12::1]/',
            'https://[::ffff:127.0.0.1]/',
        ]) expect(isPrivatePodHost(u), u).toBe(true);
    });
    it('flags numeric / octal / hex IPv4 encodings of a private host', () => {
        // The URL parser normalizes each of these to a dotted-quad loopback before
        // we classify it, so a peer cannot smuggle 127.0.0.1 past the lexical check.
        for (const u of [
            'https://2130706433/',      // decimal 127.0.0.1
            'https://0177.0.0.1/',      // octal first octet
            'https://0x7f.1/',          // hex + short form
            'https://0x7f000001/',      // single hex dword
            'https://127.1/',           // short-form loopback
        ]) expect(isPrivatePodHost(u), u).toBe(true);
    });
    it('flags IPv4-mapped / IPv4-compatible IPv6 and bracketed loopback forms', () => {
        for (const u of [
            'https://[::ffff:7f00:1]/',                 // ::ffff:127.0.0.1 (hex form)
            'https://[::127.0.0.1]/',                   // deprecated IPv4-compatible ::a.b.c.d
            'https://[0:0:0:0:0:ffff:a9fe:a9fe]/',      // ::ffff:169.254.169.254 (link-local)
            'https://[::]/',                            // unspecified
        ]) expect(isPrivatePodHost(u), u).toBe(true);
    });
    it('rejects non-https schemes outright', () => {
        for (const u of [
            'http://pod.example.com/', 'ftp://pod.example.com/', 'file:///etc/passwd',
        ]) expect(isPrivatePodHost(u), u).toBe(true);
    });
    it('allows public hosts', () => {
        for (const u of [
            'https://pod.example.com/', 'https://storage.inrupt.com/abc/',
            'https://8.8.8.8/', 'https://172.15.0.1/', 'https://172.32.0.1/',
            'https://[2606:4700::1111]/',
        ]) expect(isPrivatePodHost(u), u).toBe(false);
    });
    it('treats an unparseable URL as unsafe', () => {
        expect(isPrivatePodHost('not a url')).toBe(true);
    });
});

describe('isPeerPodRootAllowed', () => {
    it('allows any public https peer (cross-pod federation)', () => {
        expect(isPeerPodRootAllowed('https://bob.pod.example/', 'https://me.pod.example/')).toBe(true);
    });
    it('blocks a private peer when it is not our own pod origin', () => {
        expect(isPeerPodRootAllowed('https://127.0.0.1/', 'https://me.pod.example/')).toBe(false);
        expect(isPeerPodRootAllowed('https://[::1]:3000/', null)).toBe(false);
    });
    it('allows a private peer that shares our own pod origin (local/dev)', () => {
        expect(isPeerPodRootAllowed('http://localhost:3000/bob/', 'http://localhost:3000/me/')).toBe(true);
    });
    it('refuses an empty root', () => {
        expect(isPeerPodRootAllowed('', 'https://me.pod.example/')).toBe(false);
    });
});

describe('persisted storage root is bound per-WebID (no same-origin cache poisoning)', () => {
    const ALICE = 'https://shared.pod.example/alice/profile/card#me';
    const BOB = 'https://shared.pod.example/bob/profile/card#me';
    const ALICE_ROOT = 'https://shared.pod.example/alice/';

    beforeEach(async () => {
        globalThis.localStorage = memLocalStorage();
        await solidLogout();                 // resets the in-memory root cache + clears storage
        globalThis.localStorage = memLocalStorage();
        solidSession.info = { isLoggedIn: true, webId: null };
        solidSession.events.emit('login');
    });

    it('does not return WebID A\'s cached root when signed in as WebID B on the same origin', () => {
        // Alice's root is cached; signing in as Bob (same origin, no logout) must not adopt it.
        localStorage.setItem('proxion_storage_root_v2', JSON.stringify({ webId: ALICE, root: ALICE_ROOT }));
        solidSession.info.webId = BOB;
        expect(podStorageRoot()).toBe('https://shared.pod.example/bob/');   // derived, not Alice's
        expect(localStorage.getItem('proxion_storage_root_v2')).toBe(null); // poisoned entry dropped
    });

    it('still returns a root cached for the same WebID', () => {
        localStorage.setItem('proxion_storage_root_v2', JSON.stringify({ webId: ALICE, root: ALICE_ROOT }));
        solidSession.info.webId = ALICE;
        expect(podStorageRoot()).toBe(ALICE_ROOT);
    });

    it('drops a legacy bare-string entry (no bound WebID)', () => {
        localStorage.setItem('proxion_storage_root_v2', ALICE_ROOT);
        solidSession.info.webId = ALICE;
        expect(podStorageRoot()).toBe(ALICE_ROOT);                         // re-derived, still correct
        expect(localStorage.getItem('proxion_storage_root_v2')).toBe(null); // untrusted legacy value dropped
    });
    it('clears an in-memory discovered root on a same-origin account switch', async () => {
        solidSession.info.webId = ALICE;
        solidSession.fetch = vi.fn(async () => ({ ok: true, text: async () => 'pim:storage <https://shared.pod.example/custom/> .' }));
        expect(await discoverStorageRoot()).toBe('https://shared.pod.example/custom/');
        solidSession.info.webId = BOB;
        expect(podStorageRoot()).toBe('https://shared.pod.example/bob/');
    });

    it.each(['resolve', 'reject'])('drops delayed discovery after a switch (%s)', async outcome => {
        solidSession.info.webId = ALICE;
        let resolve, reject;
        solidSession.fetch = vi.fn(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
        const pending = discoverStorageRoot();
        solidSession.info.webId = BOB;
        expect(podStorageRoot()).toBe('https://shared.pod.example/bob/');
        if (outcome === 'resolve') resolve({ ok: true, text: async () => 'pim:storage <https://shared.pod.example/custom/> .' });
        else reject(new Error('offline'));
        expect(await pending).toBeNull();
        expect(podStorageRoot()).toBe('https://shared.pod.example/bob/');
        expect(localStorage.getItem('proxion_storage_root_v2')).toBeNull();
    });

    it('invalidates delayed discovery when the same account receives a replacement session', async () => {
        solidSession.info.webId = ALICE;
        let resolve;
        solidSession.fetch = vi.fn(() => new Promise(yes => { resolve = yes; }));
        const pending = discoverStorageRoot(), before = authContext();
        solidSession.info = { ...solidSession.info };
        expect(authContext().epoch).toBeGreaterThan(before.epoch);
        resolve({ ok: true, text: async () => 'pim:storage <https://shared.pod.example/custom/> .' });
        expect(await pending).toBeNull();
        expect(podStorageRoot()).toBe(ALICE_ROOT);
    });

    it('keeps the account namespace during expiry and clears it on logout', () => {
        solidSession.info.webId = ALICE;
        const initial = authContext();
        solidSession.events.emit('sessionExpired');
        expect(authContext()).toMatchObject({ webId: ALICE, authenticated: false });
        expect(authContext().epoch).toBeGreaterThan(initial.epoch);
        expect(podStorageRoot()).toBe(ALICE_ROOT);
        solidSession.events.emit('sessionExtended');
        expect(authContext().authenticated).toBe(true);
        solidSession.events.emit('logout');
        expect(authContext()).toMatchObject({ webId: null, authenticated: false });
        expect(podStorageRoot()).toBeNull();
    });

    it('drops a delayed response body after switching away and back', async () => {
        solidSession.info.webId = ALICE;
        let resolve, started;
        const bodyStarted = new Promise(yes => { started = yes; });
        solidSession.fetch = vi.fn(async () => ({ ok: true, text: () => {
            started();
            return new Promise(yes => { resolve = yes; });
        } }));
        const pending = discoverStorageRoot();
        await bodyStarted;
        solidSession.info.webId = BOB; authContext();
        solidSession.info.webId = ALICE; authContext();
        resolve('pim:storage <https://shared.pod.example/custom/> .');
        expect(await pending).toBeNull();
        expect(podStorageRoot()).toBe(ALICE_ROOT);
    });

});

describe('public pod literal boundaries', () => {
    it.each(['https://[fe90::1]/','https://[fea0::1]/','https://[febf::1]/','https://[ff02::1]/',
        'https://0.1.2.3/','https://224.0.0.1/','https://240.1.2.3/','https://pod.local/'])('rejects non-public literal or local host %s', url => {
        expect(isPrivatePodHost(url)).toBe(true);
    });
    it.each([['file:///secret','file:///home'],['data:text/plain,a','data:text/plain,b'],
        ['https://user:pass@pod.example/','https://pod.example/'],['http://user:pass@localhost/','http://localhost/']])('never applies own-origin exemption to opaque/credentialed URL %s', (peer,self) => {
        expect(isPeerPodRootAllowed(peer,self)).toBe(false);
    });
});
