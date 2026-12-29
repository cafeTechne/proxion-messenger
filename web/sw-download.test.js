import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { saveFileCopy } from './direct-file-panel.js';
import { canStreamDownloadViaSW, streamDownloadViaSW } from './sw-download.js';
import { createEncryptedStreamSink, openStoredStream } from './direct-file-stream.js';

const SRC = readFileSync(fileURLToPath(new URL('./sw.js', import.meta.url)), 'utf8');
const ORIGIN = 'https://app.example.com';

function createSW({ origin = ORIGIN, scope = origin + '/', failCache = false } = {}) {
    const listeners = {};
    const cacheWrites = [];
    const idbOpens = [];
    const fetchCalls = [];
    const waitUntilPromises = [];
    const caches = {
        open: async () => ({
            put: async (req) => { cacheWrites.push(req); if (failCache) throw new Error('cache write'); },
            match: async () => undefined,
            add: async () => { cacheWrites.push('add'); },
        }),
        match: async () => undefined,
        keys: async () => [],
        delete: async () => true,
    };
    const indexedDB = {
        open: (name) => { idbOpens.push(name); throw new Error('indexedDB must not be used'); },
    };
    const self = {
        location: new URL(origin + '/'),
        addEventListener: (type, fn) => { listeners[type] = fn; },
        skipWaiting: () => {},
        clients: { claim: async () => {}, matchAll: async () => [], openWindow: vi.fn() },
        registration: { scope, showNotification: async () => {} },
    };
    const fetchStub = async (req) => {
        fetchCalls.push(req.url);
        return new Response('network', { status: 200 });
    };
    new Function('self', 'caches', 'fetch', 'URL', 'Request', 'Response', 'Headers', 'indexedDB', SRC)(
        self, caches, fetchStub, URL, Request, Response, Headers, indexedDB,
    );

    const controller = {
        postMessage(data, transfer) {
            const event = {
                data,
                ports: Array.isArray(transfer) ? transfer : [],
                waitUntil: (p) => { waitUntilPromises.push(p); },
            };
            listeners.message(event);
        },
    };

    async function fetchUrl(url, { method = 'GET', mode = 'navigate' } = {}) {
        let responded = null;
        const event = {
            request: { url, method, mode, clone: () => ({}) },
            clientId: 'client-1',
            resultingClientId: 'client-1',
            respondWith: (p) => { responded = p; },
            waitUntil: (p) => { waitUntilPromises.push(p); },
        };
        listeners.fetch(event);
        if (responded === null) return null;
        return await responded;
    }

    return { listeners, controller, fetchUrl, cacheWrites, idbOpens, fetchCalls, waitUntilPromises };
}

function createFakeDoc({ onIframeSrc = null } = {}) {
    const iframes = [];
    const anchors = [];
    const body = {
        append(el) {
            if (el.tagName === 'IFRAME') {
                iframes.push(el);
                if (onIframeSrc) onIframeSrc(el.src, el);
            } else if (el.tagName === 'A') {
                anchors.push(el);
            }
        },
    };
    const doc = {
        body,
        createElement(tag) {
            const upper = tag.toUpperCase();
            if (upper === 'IFRAME') {
                const attrs = {};
                const el = {
                    tagName: 'IFRAME',
                    hidden: false,
                    tabIndex: 0,
                    src: '',
                    removed: false,
                    attrs,
                    setAttribute(k, v) { attrs[k] = v; },
                    remove() { el.removed = true; },
                };
                return el;
            }
            if (upper === 'A') {
                const el = {
                    tagName: 'A',
                    href: '',
                    download: '',
                    clicked: false,
                    removed: false,
                    click() { el.clicked = true; },
                    remove() { el.removed = true; },
                };
                return el;
            }
            return { tagName: upper, remove() {} };
        },
    };
    return { doc, iframes, anchors };
}

function createFakeWin({ origin = ORIGIN, href = origin + '/', standalone = false } = {}) {
    const listeners = new Map();
    return {
        location: new URL(href),
        matchMedia: (q) => ({ matches: standalone && q === '(display-mode: standalone)' }),
        addEventListener: (t, fn) => {
            if (!listeners.has(t)) listeners.set(t, new Set());
            listeners.get(t).add(fn);
        },
        removeEventListener: (t, fn) => { listeners.get(t)?.delete(fn); },
        emit: (t) => { for (const fn of listeners.get(t) || []) fn(); },
        listenerCount: (t) => listeners.get(t)?.size || 0,
    };
}

function concatBytes(chunks) {
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
    return out;
}

function makeLazyFile(blocks, { type = 'application/octet-stream', onPull = () => {}, onCancel = () => {}, failAt = -1, failError = new Error('decrypt failed') } = {}) {
    const size = blocks.reduce((sum, b) => sum + b.byteLength, 0);
    let pulled = 0;
    let cancelled = false;
    return {
        size,
        type,
        lazyStored: true,
        get pulled() { return pulled; },
        get cancelled() { return cancelled; },
        stream() {
            let index = 0;
            return new ReadableStream({
                async pull(controller) {
                    if (index >= blocks.length) { controller.close(); return; }
                    if (index === failAt) throw failError;
                    pulled++;
                    onPull(index);
                    controller.enqueue(blocks[index].slice());
                    index++;
                    if (index >= blocks.length) controller.close();
                },
                cancel() {
                    cancelled = true;
                    onCancel();
                },
            }, { highWaterMark: 0 });
        },
        toBlob: vi.fn(async () => new Blob(blocks, { type })),
    };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('service worker streamed downloads', () => {
    it('streams a multi-block lazy file with strict 1-block-per-pull backpressure and zero persistence', async () => {
        const sw = createSW();
        const blocks = [
            new Uint8Array([1, 2, 3, 4]),
            new Uint8Array([5, 6, 7, 8]),
            new Uint8Array([9, 10]),
        ];
        const pullOrder = [];
        const file = makeLazyFile(blocks, {
            type: 'application/pdf',
            onPull: (i) => pullOrder.push(i),
        });

        let responsePromise = null;
        const { doc, iframes, anchors } = createFakeDoc({
            onIframeSrc: (src) => { responsePromise = sw.fetchUrl(src, { mode: 'navigate' }); },
        });
        const win = createFakeWin();
        const nav = { serviceWorker: { controller: sw.controller }, userAgent: 'Mozilla/5.0 Firefox/135.0' };
        const progress = [];

        const savePromise = saveFileCopy(file, 'report.pdf', {
            picker: undefined,
            doc,
            win,
            nav,
            onProgress: (p) => progress.push(p),
        });

        await vi.waitFor(() => expect(responsePromise).not.toBeNull());
        const response = await responsePromise;
        expect(iframes).toHaveLength(1);
        expect(iframes[0].hidden).toBe(true);
        expect(iframes[0].tabIndex).toBe(-1);
        expect(iframes[0].attrs['aria-hidden']).toBe('true');
        expect(new URL(iframes[0].src).origin).toBe(ORIGIN);
        expect(new URL(iframes[0].src).pathname.startsWith('/__proxion_download__/')).toBe(true);

        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Length')).toBe('10');
        expect(response.headers.get('Content-Type')).toBe('application/pdf');
        expect(response.headers.get('Content-Disposition')).toBe("attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf");
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
        expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");

        // No block has been pulled before the consumer reads.
        expect(file.pulled).toBe(0);

        const reader = response.body.getReader();
        const received = [];

        const c1 = await reader.read();
        expect(c1.done).toBe(false);
        received.push(c1.value);
        expect(pullOrder).toEqual([0]);

        const c2 = await reader.read();
        expect(c2.done).toBe(false);
        received.push(c2.value);
        expect(pullOrder).toEqual([0, 1]);

        const c3 = await reader.read();
        expect(c3.done).toBe(false);
        received.push(c3.value);
        expect(pullOrder).toEqual([0, 1, 2]);

        const c4 = await reader.read();
        expect(c4.done).toBe(true);

        const result = await savePromise;
        expect(result).toEqual({ ok: true, picked: false, streamed: true });
        expect(concatBytes(received)).toEqual(concatBytes(blocks));
        expect(file.toBlob).not.toHaveBeenCalled();
        expect(anchors).toEqual([]);
        expect(progress.at(-1)).toBe(100);
        expect(iframes[0].removed).toBe(true);
        expect(win.listenerCount('pagehide')).toBe(0);
        expect(sw.cacheWrites).toEqual([]);
        expect(sw.idbOpens).toEqual([]);
        expect(sw.fetchCalls).toEqual([]);
    });

    it('streams an encrypted openStoredStream file without calling toBlob()', async () => {
        const sw = createSW();
        const key = crypto.getRandomValues(new Uint8Array(32));
        const plaintext = new Uint8Array(5 * 1024 * 1024 + 123);
        for (let i = 0; i < plaintext.length; i++) plaintext[i] = i & 0xff;

        let disk = new Uint8Array(0);
        const inner = {
            isOpfs: true,
            inPlace: true,
            fileName: 'enc-test',
            async write(offset, bytes) {
                const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
                if (offset + src.byteLength > disk.byteLength) {
                    const grown = new Uint8Array(offset + src.byteLength);
                    grown.set(disk, 0);
                    disk = grown;
                }
                disk.set(src, offset);
            },
            async close() {},
            async committed() {
                return {
                    size: disk.byteLength,
                    async readSlice(offset, length) { return disk.subarray(offset, offset + length).slice(); },
                };
            },
        };
        const sink = createEncryptedStreamSink(inner, { rawKey: key, fileId: 'file-1', expectedSize: plaintext.length });
        await sink.write(0, plaintext);
        await sink.close();

        const diskFile = await inner.committed();
        const lazy = await openStoredStream(diskFile, { fileKey: key, fileId: 'file-1', size: plaintext.length, type: 'application/octet-stream' });
        const toBlobSpy = vi.spyOn(lazy, 'toBlob');

        let responsePromise = null;
        const { doc, iframes } = createFakeDoc({
            onIframeSrc: (src) => { responsePromise = sw.fetchUrl(src, { mode: 'navigate' }); },
        });
        const win = createFakeWin();
        const nav = { serviceWorker: { controller: sw.controller }, userAgent: 'Mozilla/5.0 Firefox/135.0' };

        const savePromise = saveFileCopy(lazy, 'big.bin', { picker: undefined, doc, win, nav });
        await vi.waitFor(() => expect(responsePromise).not.toBeNull());
        const response = await responsePromise;
        expect(response.headers.get('Content-Length')).toBe(String(plaintext.length));

        const reader = response.body.getReader();
        const chunks = [];
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
        }
        expect(await savePromise).toEqual({ ok: true, picked: false, streamed: true });
        expect(concatBytes(chunks)).toEqual(plaintext);
        expect(toBlobSpy).not.toHaveBeenCalled();
        expect(iframes[0].removed).toBe(true);
    });

    it('works under a subpath service worker scope and on localhost', async () => {
        for (const cfg of [
            { origin: 'https://app.example.com', scope: 'https://app.example.com/chat/' },
            { origin: 'http://localhost:8080', scope: 'http://localhost:8080/' },
        ]) {
            const sw = createSW(cfg);
            const file = makeLazyFile([new Uint8Array([42, 43])]);
            let responsePromise = null;
            const { doc } = createFakeDoc({
                onIframeSrc: (src) => { responsePromise = sw.fetchUrl(src, { mode: 'navigate' }); },
            });
            const win = createFakeWin({ origin: cfg.origin, href: cfg.scope });
            const nav = { serviceWorker: { controller: sw.controller }, userAgent: 'Mozilla/5.0 Firefox/135.0' };
            const savePromise = saveFileCopy(file, 'a.bin', { picker: undefined, doc, win, nav });
            await vi.waitFor(() => expect(responsePromise).not.toBeNull());
            const response = await responsePromise;
            expect(response.status).toBe(200);
            const data = new Uint8Array(await response.arrayBuffer());
            expect(data).toEqual(new Uint8Array([42, 43]));
            expect(await savePromise).toEqual({ ok: true, picked: false, streamed: true });
        }
    });

    it('serves a URL only once and returns 404 for unknown URLs or query strings', async () => {
        const sw = createSW();
        const file = makeLazyFile([new Uint8Array([1, 2, 3])]);
        let firstUrl = null;
        let responsePromise = null;
        const { doc } = createFakeDoc({
            onIframeSrc: (src) => {
                firstUrl = src;
                responsePromise = sw.fetchUrl(src, { mode: 'navigate' });
            },
        });
        const win = createFakeWin();
        const nav = { serviceWorker: { controller: sw.controller }, userAgent: 'Mozilla/5.0 Firefox/135.0' };
        const savePromise = saveFileCopy(file, 'once.bin', { picker: undefined, doc, win, nav });
        await vi.waitFor(() => expect(responsePromise).not.toBeNull());
        const first = await responsePromise;
        expect(first.status).toBe(200);
        await first.arrayBuffer();
        await savePromise;

        const replay = await sw.fetchUrl(firstUrl, { mode: 'navigate' });
        expect(replay.status).toBe(404);
        expect(replay.headers.get('Cache-Control')).toBe('no-store');

        const unknown = await sw.fetchUrl(ORIGIN + '/__proxion_download__/guess', { mode: 'navigate' });
        expect(unknown.status).toBe(404);
        expect(unknown.headers.get('Cache-Control')).toBe('no-store');

        const ch = new MessageChannel();
        const ready = new Promise((resolve) => { ch.port1.onmessage = (e) => resolve(e.data); });
        sw.controller.postMessage({ type: 'stream-download-register', name: 'q.bin', mime: 'application/octet-stream', size: 1 }, [ch.port2]);
        const { url } = await ready;
        const withQuery = await sw.fetchUrl(url + '?x=1', { mode: 'navigate' });
        expect(withQuery.status).toBe(404);
        ch.port1.postMessage({ type: 'cancel' });
        ch.port1.close();
        expect(sw.fetchCalls).toEqual([]);
    });

    it('expires an unused registration after TTL', async () => {
        vi.useFakeTimers();
        const sw = createSW();
        const ch = new MessageChannel();
        const msgs = [];
        ch.port1.onmessage = (e) => msgs.push(e.data);
        sw.controller.postMessage({
            type: 'stream-download-register',
            name: 'unused.bin',
            mime: 'application/octet-stream',
            size: 10,
        }, [ch.port2]);
        await vi.waitFor(() => expect(msgs.length).toBeGreaterThanOrEqual(1));
        expect(msgs[0].type).toBe('ready');
        const url = msgs[0].url;

        await vi.advanceTimersByTimeAsync(30001);
        expect(msgs.some((m) => m.type === 'expired')).toBe(true);
        const res = await sw.fetchUrl(url, { mode: 'navigate' });
        expect(res.status).toBe(404);
        ch.port1.close();
    });

    it('encodes RFC 5987 filenames safely and prevents header/MIME injection', async () => {
        async function headersFor(name, mime) {
            const sw = createSW();
            const ch = new MessageChannel();
            const ready = new Promise((resolve) => { ch.port1.onmessage = (e) => resolve(e.data); });
            sw.controller.postMessage({ type: 'stream-download-register', name, mime, size: 0 }, [ch.port2]);
            const { url } = await ready;
            const res = await sw.fetchUrl(url, { mode: 'navigate' });
            ch.port1.close();
            return res.headers;
        }

        const h1 = await headersFor("日本語 (1)'s*file.pdf", 'application/pdf; charset=utf-8');
        expect(h1.get('Content-Type')).toBe('application/pdf');
        const disp1 = h1.get('Content-Disposition');
        expect(disp1).toContain("filename*=UTF-8''%E6%97%A5%E6%9C%AC%E8%AA%9E%20%281%29%27s%2Afile.pdf");
        expect(disp1).toMatch(/^attachment; filename="[^"\r\n;]+"; filename\*=UTF-8''[A-Za-z0-9!#$&+\-.^_`|~%]+$/);

        const h2 = await headersFor('bad"\r\nX-Evil: 1; filename="x\n../y', 'text/html');
        expect(h2.get('Content-Type')).toBe('application/octet-stream');
        expect(h2.get('X-Evil')).toBeNull();
        const disp2 = h2.get('Content-Disposition');
        expect(disp2).not.toMatch(/[\r\n]/);
        expect(disp2).toMatch(/^attachment; filename="[^"\r\n;]+"; filename\*=UTF-8''[A-Za-z0-9!#$&+\-.^_`|~%]+$/);

        const h3 = await headersFor('icon.svg', 'image/svg+xml');
        expect(h3.get('Content-Type')).toBe('application/octet-stream');

        const h4 = await headersFor('x.txt', 'text/plain\r\nX-Bad: 1');
        expect(h4.get('Content-Type')).toBe('application/octet-stream');

        const h5 = await headersFor('bad\uD800name.bin', 'application/octet-stream');
        expect(h5.get('Content-Disposition')).toContain('attachment;');
        expect(h5.get('Content-Disposition')).toContain('%EF%BF%BD');
    });

    it('stops decrypting and cleans up when the response stream is cancelled', async () => {
        const sw = createSW();
        const blocks = [
            new Uint8Array([1, 2, 3]),
            new Uint8Array([4, 5, 6]),
            new Uint8Array([7, 8, 9]),
        ];
        const file = makeLazyFile(blocks);
        let responsePromise = null;
        const { doc, iframes } = createFakeDoc({
            onIframeSrc: (src) => { responsePromise = sw.fetchUrl(src, { mode: 'navigate' }); },
        });
        const win = createFakeWin();
        const nav = { serviceWorker: { controller: sw.controller }, userAgent: 'Mozilla/5.0 Firefox/135.0' };
        const savePromise = saveFileCopy(file, 'cancel.bin', { picker: undefined, doc, win, nav });

        await vi.waitFor(() => expect(responsePromise).not.toBeNull());
        const response = await responsePromise;
        const reader = response.body.getReader();
        const first = await reader.read();
        expect(first.value).toEqual(new Uint8Array([1, 2, 3]));
        expect(file.pulled).toBe(1);

        await reader.cancel('user aborted');
        expect(await savePromise).toEqual({ ok: false, cancelled: true });
        expect(file.pulled).toBe(1);
        expect(file.cancelled).toBe(true);
        expect(file.toBlob).not.toHaveBeenCalled();
        expect(iframes[0].removed).toBe(true);
    });

    it('errors the response stream and rejects without Blob fallback when decryption fails', async () => {
        const sw = createSW();
        const blocks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
        const file = makeLazyFile(blocks, { failAt: 1, failError: new Error('decrypt boom') });
        let responsePromise = null;
        const { doc, iframes } = createFakeDoc({
            onIframeSrc: (src) => { responsePromise = sw.fetchUrl(src, { mode: 'navigate' }); },
        });
        const win = createFakeWin();
        const nav = { serviceWorker: { controller: sw.controller }, userAgent: 'Mozilla/5.0 Firefox/135.0' };
        const savePromise = saveFileCopy(file, 'broken.bin', { picker: undefined, doc, win, nav });
        savePromise.catch(() => {});

        await vi.waitFor(() => expect(responsePromise).not.toBeNull());
        const response = await responsePromise;
        const reader = response.body.getReader();
        await reader.read();
        await expect(reader.read()).rejects.toThrow('decrypt boom');
        await expect(savePromise).rejects.toThrow('decrypt boom');
        expect(file.toBlob).not.toHaveBeenCalled();
        expect(iframes[0].removed).toBe(true);
    });

    it('falls back to toBlob when there is no controlling service worker', async () => {
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fallback');
        const file = makeLazyFile([new Uint8Array([1, 2, 3])]);
        const { doc, iframes, anchors } = createFakeDoc();
        const win = createFakeWin();
        const nav = { serviceWorker: { controller: null }, userAgent: 'Mozilla/5.0 Firefox/135.0' };
        const res = await saveFileCopy(file, 'no-sw.bin', { picker: undefined, doc, win, nav });
        expect(res).toEqual({ ok: true, picked: false });
        expect(file.toBlob).toHaveBeenCalledOnce();
        expect(file.pulled).toBe(0);
        expect(iframes).toEqual([]);
        expect(anchors[0].download).toBe('no-sw.bin');
        create.mockRestore();
    });

    it('falls back to toBlob on handshake timeout without decrypting any block', async () => {
        vi.useFakeTimers();
        const file = makeLazyFile([new Uint8Array([1, 2, 3])]);
        const { doc, iframes } = createFakeDoc();
        const win = createFakeWin();
        const nav = {
            serviceWorker: { controller: { postMessage: () => {} } },
            userAgent: 'Mozilla/5.0 Firefox/135.0',
        };
        const p = streamDownloadViaSW(file, 'slow.bin', { doc, win, nav, handshakeTimeoutMs: 50 });
        await vi.advanceTimersByTimeAsync(60);
        expect(await p).toEqual({ ok: false, fallback: true });
        expect(file.pulled).toBe(0);
        expect(iframes).toEqual([]);
    });

    it('falls back to toBlob when registered URL is never fetched before start timeout', async () => {
        vi.useFakeTimers();
        const sw = createSW();
        const file = makeLazyFile([new Uint8Array([1, 2, 3])]);
        const { doc, iframes } = createFakeDoc();
        const win = createFakeWin();
        const nav = { serviceWorker: { controller: sw.controller }, userAgent: 'Mozilla/5.0 Firefox/135.0' };
        const p = streamDownloadViaSW(file, 'unfetched.bin', { doc, win, nav, startTimeoutMs: 50 });
        await vi.waitFor(() => expect(iframes).toHaveLength(1));
        const url = iframes[0].src;
        await vi.advanceTimersByTimeAsync(60);
        expect(await p).toEqual({ ok: false, fallback: true });
        expect(file.pulled).toBe(0);
        expect(iframes[0].removed).toBe(true);
        const late = await sw.fetchUrl(url, { mode: 'navigate' });
        expect(late.status).toBe(404);
    });

    it('skips SW streaming for iOS standalone apps and uses it for iOS Safari tabs', async () => {
        const sw = createSW();
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ios');
        const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
        const ipad = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

        // iPhone Home Screen standalone
        const navIphoneStandalone = { userAgent: iphone, platform: 'iPhone', maxTouchPoints: 5, standalone: true, serviceWorker: { controller: sw.controller } };
        expect(canStreamDownloadViaSW({ win: createFakeWin({ standalone: false }), nav: navIphoneStandalone })).toBe(false);
        const file1 = makeLazyFile([new Uint8Array([1])]);
        const d1 = createFakeDoc();
        expect(await saveFileCopy(file1, 'ios.bin', { picker: undefined, doc: d1.doc, win: createFakeWin(), nav: navIphoneStandalone }))
            .toEqual({ ok: true, picked: false });
        expect(file1.toBlob).toHaveBeenCalledOnce();
        expect(d1.iframes).toEqual([]);

        // iPadOS standalone via display-mode media query
        const navIpadStandalone = { userAgent: ipad, platform: 'MacIntel', maxTouchPoints: 5, serviceWorker: { controller: sw.controller } };
        expect(canStreamDownloadViaSW({ win: createFakeWin({ standalone: true }), nav: navIpadStandalone })).toBe(false);

        // iOS Safari tab (not standalone) uses SW streaming
        const navIphoneTab = { userAgent: iphone, platform: 'iPhone', maxTouchPoints: 5, standalone: false, serviceWorker: { controller: sw.controller } };
        expect(canStreamDownloadViaSW({ win: createFakeWin({ standalone: false }), nav: navIphoneTab })).toBe(true);
        const file2 = makeLazyFile([new Uint8Array([9, 8, 7])]);
        let responsePromise = null;
        const d2 = createFakeDoc({ onIframeSrc: (src) => { responsePromise = sw.fetchUrl(src, { mode: 'navigate' }); } });
        const savePromise = saveFileCopy(file2, 'tab.bin', { picker: undefined, doc: d2.doc, win: createFakeWin(), nav: navIphoneTab });
        await vi.waitFor(() => expect(responsePromise).not.toBeNull());
        const response = await responsePromise;
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));
        expect(await savePromise).toEqual({ ok: true, picked: false, streamed: true });
        expect(file2.toBlob).not.toHaveBeenCalled();

        create.mockRestore();
    });

    it('streams a zero-byte lazy file cleanly', async () => {
        const sw = createSW();
        const file = makeLazyFile([]);
        let responsePromise = null;
        const { doc, iframes } = createFakeDoc({
            onIframeSrc: (src) => { responsePromise = sw.fetchUrl(src, { mode: 'navigate' }); },
        });
        const win = createFakeWin();
        const nav = { serviceWorker: { controller: sw.controller }, userAgent: 'Mozilla/5.0 Firefox/135.0' };
        const progress = [];
        const savePromise = saveFileCopy(file, 'empty.bin', { picker: undefined, doc, win, nav, onProgress: (p) => progress.push(p) });
        await vi.waitFor(() => expect(responsePromise).not.toBeNull());
        const response = await responsePromise;
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Length')).toBe('0');
        expect((await response.arrayBuffer()).byteLength).toBe(0);
        expect(await savePromise).toEqual({ ok: true, picked: false, streamed: true });
        expect(progress).toContain(100);
        expect(iframes[0].removed).toBe(true);
    });
});
