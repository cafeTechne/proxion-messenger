import { expect, it, vi } from 'vitest';
import { createPodIo } from './podio.js';

const ALICE = { root: 'https://pod.example/alice/', webId: 'https://pod.example/alice/profile/card#me' };
const BOB = { root: 'https://pod.example/bob/', webId: 'https://pod.example/bob/profile/card#me' };
const response = (status = 201, headers = {}) => ({ ok: status >= 200 && status < 300, status,
    headers: { get: key => headers[key.toLowerCase()] || null } });
function fixture(model) {
    let actor = ALICE, failBob = false;
    const suffix = model === 'acp' ? '.acr' : '.acl';
    const fetch = vi.fn(async (url, options) => {
        if (options.method === 'HEAD') return response(200, { link: `<${url + suffix}>; rel="acl"` });
        if (failBob && url === BOB.root + 'proxion/presence.json' + suffix) return response(503);
        return response();
    });
    const io = createPodIo({ fetch, isLoggedIn: () => true, storageRoot: () => actor.root, webId: () => actor.webId });
    return { io, fetch, suffix, switchTo: next => { actor = next; }, failBob: value => { failBob = value; },
        policies: root => fetch.mock.calls.filter(([url, options]) => options.method === 'PUT' && url === root + 'proxion/presence.json' + suffix) };
}

it.each(['wac', 'acp'])('publishes the %s policy for a replacement pod instead of reusing another account’s success', async model => {
    const h = fixture(model);
    expect(await h.io.podWritePresence('online')).toBe(true);
    h.switchTo(BOB);
    expect(await h.io.podWritePresence('online')).toBe(true);
    expect(h.policies(ALICE.root)).toHaveLength(1);
    expect(h.policies(BOB.root)).toHaveLength(1);
    expect(h.policies(BOB.root)[0][1].body).toContain(BOB.webId);
});

it.each(['wac', 'acp'])('publishes the %s policy when the same WebID moves to a new pod', async model => {
    const h = fixture(model); await h.io.podWritePresence('online');
    h.switchTo({ root: BOB.root, webId: ALICE.webId });
    await h.io.podWritePresence('away');
    expect(h.policies(BOB.root)).toHaveLength(1);
    expect(h.policies(BOB.root)[0][1].body).toContain(ALICE.webId);
});

it.each(['wac', 'acp'])('does not reuse another WebID’s %s publication state on a shared pod root', async model => {
    const h = fixture(model); await h.io.podWritePresence('online');
    h.switchTo({ root: ALICE.root, webId: BOB.webId }); await h.io.podWritePresence('away');
    expect(h.policies(ALICE.root)).toHaveLength(2);
    expect(h.policies(ALICE.root)[1][1].body).toContain(BOB.webId);
});

it.each(['wac', 'acp'])('retries failed %s publication on the new pod, then reuses only its successful policy', async model => {
    const h = fixture(model); await h.io.podWritePresence('online');
    h.switchTo(BOB); h.failBob(true); await h.io.podWritePresence('online');
    h.failBob(false); await h.io.podWritePresence('online'); await h.io.podWritePresence('away');
    expect(h.policies(BOB.root)).toHaveLength(2);
});

it('does not let a late old policy write mark failed publication on the new pod as complete', async () => {
    const h = fixture('wac'), fetch = h.fetch.getMockImplementation(); let finish;
    h.fetch.mockImplementation((url, options) => url === ALICE.root + 'proxion/presence.json.acl'
        ? new Promise(resolve => { finish = resolve; }) : fetch(url, options));
    const old = h.io.podWritePresence('online'); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    h.switchTo(BOB); h.failBob(true); await h.io.podWritePresence('online');
    finish(response()); expect(await old).toBe(false);
    h.failBob(false); await h.io.podWritePresence('online');
    expect(h.policies(BOB.root)).toHaveLength(2);
});

it('does not publish an old policy after account replacement during discovery', async () => {
    const h = fixture('wac'), fetch = h.fetch.getMockImplementation(); let finish;
    h.fetch.mockImplementation((url, options) => options.method === 'HEAD' && url.startsWith(ALICE.root)
        ? new Promise(resolve => { finish = resolve; }) : fetch(url, options));
    const old = h.io.podWritePresence('online'); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    h.switchTo(BOB); await h.io.podWritePresence('online');
    finish(response(200, { link: '<presence.json.acl>; rel="acl"' }));
    expect(await old).toBe(false); expect(h.policies(ALICE.root)).toHaveLength(0);
    await h.io.podWritePresence('away'); expect(h.policies(BOB.root)).toHaveLength(1);
});

it('discards a delayed heartbeat completion after its account changes', async () => {
    const h = fixture('wac'), fetch = h.fetch.getMockImplementation(); let finish;
    h.fetch.mockImplementation((url, options) => options.method === 'PUT' && url === ALICE.root + 'proxion/presence.json'
        ? new Promise(resolve => { finish = resolve; }) : fetch(url, options));
    const old = h.io.podWritePresence('online'); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    h.switchTo(BOB); await h.io.podWritePresence('online'); finish(response());
    expect(await old).toBe(false); expect(h.policies(ALICE.root)).toHaveLength(0);
});
