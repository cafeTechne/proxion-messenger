// A page of the previous release stays open while a new one is deployed. Its
// lazy imports (and the hashed chunks of the bundled build) are gone from the
// server and absent from the new cache, so they used to 404 mid-session.
// sw.js is a classic worker script, so it runs here under a mocked scope.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = readFileSync(fileURLToPath(new URL('./sw.js', import.meta.url)), 'utf8');
const ORIGIN = 'https://app.example.com';
const CURRENT = /const CACHE = "([^"]+)"/.exec(SRC)[1];
const n = Number(/v(\d+)/.exec(CURRENT)[1]);
const OLD = `proxion-shell-v${n - 1}`;

// Named caches over a Map, with the Cache Storage match order: creation order.
function load({ stores, server }) {
    const listeners = {};
    const text = (body) => ({ ok: true, status: 200, type: 'basic', body: null, text: async () => body, clone() { return this; } });
    const caches = {
        keys: async () => [...stores.keys()],
        delete: async (k) => stores.delete(k),
        open: async (name) => {
            if (!stores.has(name)) stores.set(name, new Map());
            const m = stores.get(name);
            return {
                match: async (r) => m.get(typeof r === 'string' ? new URL(r, ORIGIN + '/').href : r.url),
                put: async (r, resp) => { if (server.putFails) throw new Error('quota'); m.set(r.url, resp); },
            };
        },
        match: async (r, opts) => {
            const url = typeof r === 'string' ? new URL(r, ORIGIN + '/').href : r.url;
            for (const [name, m] of stores) if ((!opts?.cacheName || opts.cacheName === name) && m.has(url)) return m.get(url);
        },
    };
    const self = {
        location: new URL(ORIGIN + '/'),
        addEventListener: (t, fn) => { listeners[t] = fn; },
        skipWaiting: () => { }, clients: { claim: async () => { }, matchAll: async () => [] },
        registration: { scope: ORIGIN + '/' },
    };
    const fetchStub = async (req) => { if (server.down) throw new TypeError('Failed to fetch'); return server.get(req.url) || { ok: false, status: 404, type: 'basic', clone() { return this; } }; };
    new Function('self', 'caches', 'fetch', 'URL', 'Request', 'Response', 'Headers', 'indexedDB', SRC)(
        self, caches, fetchStub, URL, Request, class { constructor(b, init) { Object.assign(this, init, { ok: true, type: 'basic' }); this.body = b; } }, Headers, undefined);
    return listeners;
}

async function get(listeners, path) {
    let p;
    listeners.fetch({ request: { url: ORIGIN + '/' + path, method: 'GET', mode: 'same-origin', clone: () => ({}) }, clientId: 'c1', respondWith: (x) => { p = x; } });
    return p;
}
async function activate(listeners) {
    let p; listeners.activate({ waitUntil: (x) => { p = x; } }); await p;
}

describe('page of the previous release after a deploy', () => {
    const setup = () => {
        const stores = new Map([
            [OLD, new Map([[ORIGIN + '/chunk-old.js', { ok: true, tag: 'old chunk' }], [ORIGIN + '/main.js', { ok: true, tag: 'old main' }]])],
            ['proxion-shell-v1', new Map()],
        ]);
        stores.set(CURRENT, new Map([[ORIGIN + '/main.js', { ok: true, tag: 'new main' }]]));
        const server = new Map([[ORIGIN + '/chunk-new.js', { ok: true, tag: 'new chunk', clone() { return this; } }]]);
        return { stores, server, listeners: load({ stores, server }) };
    };

    it('still gets a chunk the release removed from the server', async () => {
        const { listeners, stores } = setup();
        await activate(listeners);
        const r = await get(listeners, 'chunk-old.js');
        expect(r.tag).toBe('old chunk');
        expect(stores.has(OLD)).toBe(true);
    });

    it('drops older generations but never serves the old copy of a file the new cache has', async () => {
        const { listeners, stores } = setup();
        await activate(listeners);
        expect([...stores.keys()].sort()).toEqual([CURRENT, OLD].sort());
        expect((await get(listeners, 'main.js')).tag).toBe('new main');
        expect((await get(listeners, 'chunk-new.js')).tag).toBe('new chunk');
    });

    it('a file nobody has is still a 404', async () => {
        const { listeners } = setup();
        await activate(listeners);
        expect((await get(listeners, 'chunk-never.js')).status).toBe(404);
    });

    it('serves the old copy when the network is down for a file only it has', async () => {
        const { listeners, server } = setup();
        await activate(listeners);
        server.down = true;
        expect((await get(listeners, 'chunk-old.js')).tag).toBe('old chunk');
    });

    it('fails as a network error, once, when nothing has the file offline', async () => {
        const { listeners, server } = setup();
        await activate(listeners);
        server.down = true;
        await expect(get(listeners, 'chunk-never.js')).rejects.toThrow('Failed to fetch');
    });

    it('does not leave an unhandled rejection when the cache write fails', async () => {
        const { listeners, server } = setup();
        await activate(listeners);
        const seen = []; const on = (e) => seen.push(e); process.on('unhandledRejection', on);
        server.putFails = true;
        expect((await get(listeners, 'chunk-new.js')).tag).toBe('new chunk');
        await new Promise((r) => setTimeout(r, 20));
        process.off('unhandledRejection', on);
        expect(seen).toEqual([]);
    });
});
