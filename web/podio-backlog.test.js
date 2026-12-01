import { expect, it, vi } from 'vitest';
import { createPodIo } from './podio.js';

const ROOT = 'https://pod.example/alice/';
const SELF = ROOT + 'profile/card#me';
const response = (status, text = '') => ({ ok: status >= 200 && status < 300, status,
    headers: { get: () => null }, text: async () => text });
const inboxes = [
    ['DM', 'dm-inbox', 'podReadDmDrops', 'envelope'],
    ['call', 'call-inbox', 'podReadSignals', 'signal'],
    ['join', 'join-inbox', 'podReadJoins', 'msg'],
    ['friend', 'friend-inbox', 'podReadFriendDrops', 'snapshot'],
];

it.each(inboxes)('eventually reads a later valid %s entry without deleting retained empty objects', async (_kind, path, method, field) => {
    const inbox = ROOT + `proxion/${path}/`;
    const urls = [...Array.from({ length: 220 }, (_, n) => inbox + `old-${String(n).padStart(3, '0')}`), inbox + 'zz-valid'];
    const fetch = vi.fn(async url => url === inbox
        ? response(200, JSON.stringify({ contains: urls.map(url => ({ '@id': url })) }))
        : response(200, url.endsWith('zz-valid') ? JSON.stringify({ id: 'later-valid' }) : ''));
    const io = createPodIo({ fetch, isLoggedIn: () => true, storageRoot: () => ROOT, webId: () => SELF });
    const delivered = [];
    for (let attempt = 0; attempt < 3; attempt++) {
        fetch.mockClear();
        delivered.push(...await io[method]());
        expect(fetch.mock.calls.filter(([url]) => url !== inbox).length).toBeLessThanOrEqual(200);
        expect(fetch.mock.calls.every(([, options]) => !options.method || options.method === 'GET')).toBe(true);
    }
    expect(delivered.some(row => row[field]?.id === 'later-valid')).toBe(true);
});

function backlog({ count = 401, item = url => url.endsWith('zz-valid') ? { id: 'later-valid' } : null } = {}) {
    let owner = SELF, listed = Array.from({ length: count }, (_, n) => `old-${String(n).padStart(3, '0')}`).concat('zz-valid');
    let listingFailure = false, reversed = false, hold = null;
    const fetch = vi.fn(async url => {
        const match = url.match(/\/proxion\/([^/]+)\/(.*)$/), [, , name] = match;
        if (!name) {
            if (listingFailure) return response(503);
            const names = reversed ? [...listed].reverse() : listed;
            return response(200, JSON.stringify({ contains: names.map(id => url + id) }));
        }
        if (hold) { const handler = hold; hold = null; await handler(); }
        const data = item(url);
        return response(200, data ? JSON.stringify(data) : '');
    });
    const io = createPodIo({ fetch, isLoggedIn: () => true, storageRoot: () => ROOT, webId: () => owner });
    return { io, fetch, setNames: names => { listed = names; }, reverse: () => { reversed = true; },
        switchAccount: () => { owner = 'https://pod.example/bob/profile/card#me'; },
        failListing: value => { listingFailure = value; }, holdNext: handler => { hold = handler; } };
}

it('continues past a removed prefix without skipping surviving resources', async () => {
    const h = backlog({ item: url => /old-250$/.test(url) ? { id: 'survivor' } : null });
    await h.io.podReadDmDrops();
    h.setNames(Array.from({ length: 201 }, (_, n) => `old-${String(n + 200).padStart(3, '0')}`));
    expect((await h.io.podReadDmDrops()).some(row => row.envelope.id === 'survivor')).toBe(true);
});

it('keeps progress when the provider reverses listing order', async () => {
    const h = backlog({ count: 220 }); await h.io.podReadDmDrops(); h.reverse();
    expect((await h.io.podReadDmDrops()).some(row => row.envelope.id === 'later-valid')).toBe(true);
});

it('keeps independent read progress for DM and call inboxes', async () => {
    const h = backlog({ count: 220 }); await h.io.podReadDmDrops();
    h.fetch.mockClear(); await h.io.podReadSignals();
    expect(h.fetch.mock.calls[1][0]).toBe(ROOT + 'proxion/call-inbox/old-000');
    expect((await h.io.podReadDmDrops()).some(row => row.envelope.id === 'later-valid')).toBe(true);
});

it('resets read progress for another account even when the pod root is unchanged', async () => {
    const h = backlog({ count: 220 }); await h.io.podReadDmDrops(); h.switchAccount(); h.fetch.mockClear();
    await h.io.podReadDmDrops();
    expect(h.fetch.mock.calls[1][0]).toBe(ROOT + 'proxion/dm-inbox/old-000');
});

it('does not advance the read window on an unavailable listing', async () => {
    const h = backlog({ count: 220 }); await h.io.podReadDmDrops(); h.failListing(true);
    expect(await h.io.podReadDmDrops()).toEqual([]);
    h.failListing(false);
    expect((await h.io.podReadDmDrops()).some(row => row.envelope.id === 'later-valid')).toBe(true);
});

it('does not return an old account’s rows or rewind a new account’s cursor after a delayed read', async () => {
    const h = backlog({ count: 220 }); let finish;
    h.holdNext(() => new Promise(resolve => { finish = resolve; }));
    const old = h.io.podReadDmDrops(); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    h.switchAccount(); await h.io.podReadDmDrops(); finish();
    expect(await old).toEqual([]);
    expect((await h.io.podReadDmDrops()).some(row => row.envelope.id === 'later-valid')).toBe(true);
});

it('discards earlier rows if the last item fails after the account changes', async () => {
    const h = backlog({ item: () => ({ id: 'previous-account' }) }); h.setNames(['old-000', 'old-001']);
    const fetch = h.fetch.getMockImplementation(); let rejectLast;
    h.fetch.mockImplementation((url, ...args) => url.endsWith('old-001')
        ? new Promise((_resolve, reject) => { rejectLast = reject; }) : fetch(url, ...args));
    const pending = h.io.podReadDmDrops();
    await vi.waitFor(() => expect(rejectLast).toBeTypeOf('function'));
    h.switchAccount(); rejectLast(Error('interrupted read'));
    expect(await pending).toEqual([]);
});

it('reserves different windows for overlapping reads of a large inbox', async () => {
    const h = backlog({ count: 599, item: url => ({ id: url.split('/').pop() }) });
    const [first, second] = await Promise.all([h.io.podReadDmDrops(), h.io.podReadDmDrops()]);
    expect(first).toHaveLength(200); expect(second).toHaveLength(200);
    expect(new Set([...first, ...second].map(row => row.url)).size).toBe(400);
});

it.each(['invalid JSON', 'denied', 'unavailable', 'oversize'])('still reaches later data after %s entries', async failure => {
    const h = backlog({ count: 220 });
    const fetch = h.fetch.getMockImplementation();
    h.fetch.mockImplementation(async (url, ...args) => {
        if (/old-\d+$/.test(url)) {
            if (failure === 'denied') return response(403);
            if (failure === 'unavailable') return response(503);
            if (failure === 'oversize') return { ...response(200), headers: { get: () => '65537' } };
            return response(200, '{broken');
        }
        return fetch(url, ...args);
    });
    await h.io.podReadDmDrops();
    expect((await h.io.podReadDmDrops()).some(row => row.envelope.id === 'later-valid')).toBe(true);
});
