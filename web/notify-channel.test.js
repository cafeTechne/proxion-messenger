// notify-channel.test.js: the closed-app sender probe, against recorded storage
// descriptions (test-vectors/notify) and failure cases.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseNotifyChannels, probePodChannel, probeGatewayChannel, createNotifyChannel, WEBPUSH_CHANNEL, NOTIFY } from './notify-channel.js';

const vector = (name) => JSON.parse(readFileSync(new URL(`./test-vectors/notify/${name}.json`, import.meta.url), 'utf8'));
const CSS = vector('css-7.3.1'), JSS = vector('jss'), WEBPUSH = vector('webpush');

function response(body, { status = 200, headers = {} } = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Response(status === 204 || status === 304 ? null : text, { status, headers });
}

// A pod serving one fixture: HEAD on the root returns its Link header, GET on
// the linked description returns the JSON-LD. Records every request.
function pod(fixture, overrides = {}) {
    const calls = [];
    const describedBy = /<([^>]+)>;\s*rel="http:\/\/www\.w3\.org\/ns\/solid\/terms#storageDescription"/.exec(fixture.link)?.[1];
    const fetch = vi.fn(async (url, init = {}) => {
        calls.push({ url, method: init.method || 'GET', init });
        if (overrides[url]) return overrides[url](init);
        if (url === fixture.root && init.method === 'HEAD') return response('', { headers: { link: fixture.link } });
        if (url === describedBy) return response(fixture.description, { headers: { 'content-type': 'application/ld+json' } });
        return response('nope', { status: 404 });
    });
    return { fetch, calls };
}

describe('parseNotifyChannels', () => {
    it('reads the channel types a CSS 7.3.1 pod advertises', () => {
        expect(parseNotifyChannels(CSS.description, CSS.root, CSS.root + '.well-known/solid').sort())
            .toEqual([NOTIFY + 'WebSocketChannel2023', NOTIFY + 'WebhookChannel2023']);
    });
    it('expands compact JSON-LD with an inline context (JSS-style description)', () => {
        expect(parseNotifyChannels(JSS.description, JSS.root, JSS.root + '.well-known/solid'))
            .toEqual([NOTIFY + 'WebSocketChannel2023']);
    });
    it('finds a WebPushChannel2023 subscription service', () => {
        expect(parseNotifyChannels(WEBPUSH.description, WEBPUSH.root)).toContain(WEBPUSH_CHANNEL);
    });
    it('ignores channels not attached to the storage root or served from another origin', () => {
        const doc = structuredClone(WEBPUSH.description);
        expect(parseNotifyChannels(doc, 'https://pod.example/other/')).toBeNull();
        doc[0]['http://www.w3.org/ns/solid/notifications#subscription'] = [{ '@id': 'https://evil.example/.notifications/WebPushChannel2023/' }];
        doc[2]['@id'] = 'https://evil.example/.notifications/WebPushChannel2023/';
        expect(parseNotifyChannels(doc, WEBPUSH.root)).not.toContain(WEBPUSH_CHANNEL);
        // A channel node nobody subscribes to does not count.
        const unsubscribed = structuredClone(WEBPUSH.description);
        unsubscribed[0]['http://www.w3.org/ns/solid/notifications#subscription'].pop();
        expect(parseNotifyChannels(unsubscribed, WEBPUSH.root)).toEqual([NOTIFY + 'WebSocketChannel2023']);
    });
    it('rejects non-descriptions and oversized graphs', () => {
        expect(parseNotifyChannels(null, CSS.root)).toBeNull();
        expect(parseNotifyChannels('text', CSS.root)).toBeNull();
        expect(parseNotifyChannels(Array.from({ length: 1001 }, () => ({})), CSS.root)).toBeNull();
    });
});

describe('probePodChannel', () => {
    it("reports 'none' for the recorded CSS and JSS pods (no WebPushChannel2023)", async () => {
        for (const fixture of [CSS, JSS]) {
            const { fetch } = pod(fixture);
            await expect(probePodChannel({ root: fixture.root, fetch })).resolves.toBe('none');
        }
    });
    it("reports 'pod-webpush' only when the description advertises WebPushChannel2023", async () => {
        const { fetch, calls } = pod(WEBPUSH);
        await expect(probePodChannel({ root: WEBPUSH.root, fetch })).resolves.toBe('pod-webpush');
        expect(calls.map(c => c.method)).toEqual(['HEAD', 'GET']); // read-only, two requests
        expect(calls[1].init.headers.Accept).toBe('application/ld+json');
        expect(calls.every(c => c.init.signal instanceof AbortSignal)).toBe(true);
    });
    it("maps every failure to 'none'", async () => {
        const desc = 'https://pod.example/.well-known/solid';
        const cases = [
            { [WEBPUSH.root]: () => response('', { status: 401 }) },
            { [WEBPUSH.root]: () => { throw new TypeError('network'); } },
            { [WEBPUSH.root]: () => response('', { headers: { link: '<https://other.example/.well-known/solid>; rel="http://www.w3.org/ns/solid/terms#storageDescription"' } }) },
            { [WEBPUSH.root]: () => response('', { headers: { link: '<a>; rel="http://www.w3.org/ns/solid/terms#storageDescription", <b>; rel="http://www.w3.org/ns/solid/terms#storageDescription"' } }) },
            { [desc]: () => response('<> a <x>.', { headers: { 'content-type': 'text/turtle' } }) },
            { [desc]: () => response('{}', { status: 500 }) },
            { [desc]: () => response('x'.repeat(70000)) },
        ];
        for (const overrides of cases) {
            const { fetch } = pod(WEBPUSH, overrides);
            await expect(probePodChannel({ root: WEBPUSH.root, fetch })).resolves.toBe('none');
        }
        await expect(probePodChannel({ root: 'not a url', fetch: vi.fn() })).resolves.toBe('none');
        await expect(probePodChannel({ root: 'https://u:p@pod.example/', fetch: vi.fn() })).resolves.toBe('none');
    });
    it('gives up after the timeout', async () => {
        const fetch = vi.fn((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Error('aborted')))));
        await expect(probePodChannel({ root: WEBPUSH.root, fetch, timeoutMs: 10 })).resolves.toBe('none');
    });
    it("reports 'none' when the session changes mid-probe", async () => {
        let live = true;
        const { fetch } = pod(WEBPUSH, { [WEBPUSH.root]: () => { live = false; return response('', { headers: { link: WEBPUSH.link } }); } });
        await expect(probePodChannel({ root: WEBPUSH.root, fetch, current: () => live })).resolves.toBe('none');
    });
});

describe('probeGatewayChannel', () => {
    const vapidUrl = 'https://gw.example/vapid-public-key';
    const key = 'B' + 'A'.repeat(86);
    it("reports 'gateway' for a public gateway serving a VAPID key", async () => {
        const fetch = vi.fn(async () => response({ publicKey: key }));
        await expect(probeGatewayChannel({ origin: 'https://gw.example', vapidUrl, fetch })).resolves.toBe('gateway');
    });
    it("reports 'none' for a private origin, a missing key, or an error, without asking a private gateway", async () => {
        const fetch = vi.fn(async () => response({ publicKey: key }));
        await expect(probeGatewayChannel({ origin: 'http://127.0.0.1:8080', vapidUrl, fetch })).resolves.toBe('none');
        expect(fetch).not.toHaveBeenCalled();
        for (const res of [response({}), response({ publicKey: '' }), response('nope', { status: 404 }), response('not json')]) {
            await expect(probeGatewayChannel({ origin: 'https://gw.example', vapidUrl, fetch: async () => res })).resolves.toBe('none');
        }
        await expect(probeGatewayChannel({ origin: 'https://gw.example', vapidUrl, fetch: async () => { throw Error('x'); } })).resolves.toBe('none');
    });
});

describe('createNotifyChannel', () => {
    it('probes once per scope and reports the settled value', async () => {
        let ctx = { scope: 'a', mode: 'web' };
        const probe = vi.fn(async () => 'pod-webpush'), onChange = vi.fn();
        const nc = createNotifyChannel({ getContext: () => ctx, probe, onChange });
        expect(nc.get()).toBeNull();
        expect(nc.get()).toBeNull();
        await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith('pod-webpush'));
        expect(nc.get()).toBe('pod-webpush');
        expect(probe).toHaveBeenCalledOnce();
        ctx = { scope: 'b', mode: 'web' };
        expect(nc.get()).toBeNull();
        expect(probe).toHaveBeenCalledTimes(2);
    });
    it('drops a stale probe result and maps unknown values to none', async () => {
        let ctx = { scope: 'a' }, resolveA;
        const probe = vi.fn(({ scope }) => scope === 'a' ? new Promise(r => { resolveA = r; }) : Promise.resolve('bogus'));
        const onChange = vi.fn();
        const nc = createNotifyChannel({ getContext: () => ctx, probe, onChange });
        nc.get(); ctx = { scope: 'b' }; nc.get();
        resolveA('pod-webpush');
        await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
        expect(onChange).toHaveBeenCalledWith('none');
        expect(nc.get()).toBe('none');
    });
    it('returns null with no context and never probes', () => {
        const probe = vi.fn();
        expect(createNotifyChannel({ getContext: () => null, probe }).get()).toBeNull();
        expect(probe).not.toHaveBeenCalled();
    });
});
