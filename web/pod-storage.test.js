import { describe, it, expect, vi } from 'vitest';
import { createPodStorage, isStorageRefusal } from './pod-storage.js';
import { createPodHealth } from './podhealth.js';
import { createRoomAttachments } from './room-attachments.js';
import { createPodIo } from './podio.js';

const root = 'https://pod.example/alice/', peer = 'https://pod.example/bob/';
function fixture(store = null) {
    let actor = 'alice', session = 1, status = 507, text = '';
    const changes = [], fetch = vi.fn(async () => new Response(text, { status }));
    const guard = createPodStorage({ getContext: () => ({ actor, root, session }), store, onChange: rows => changes.push(rows) });
    return { guard, changes, fetch, wrapped: guard.wrap(fetch), set: (code, body = '') => { status = code; text = body; },
        switchAccount: () => { actor = 'bob'; session++; guard.sync(); },
        context: () => ({ actor, root, session }) };
}
describe('destination-scoped pod storage refusal', () => {
    it.each(['podDropDm', 'podDropJoin', 'podDropSignal'].flatMap(method => [413, 507].map(status => [method, status])))('keeps %s refused with status %s until explicit retry', async (method, status) => {
        const h = fixture(); h.set(status, 'Quota exceeded by 64 bytes');
        const io = createPodIo({ fetch: h.wrapped, isLoggedIn: () => true, storageRoot: () => root, webId: () => root + 'profile/card#me' });
        expect(await io[method](peer, { id: 'fixture' })).toBe(false);
        h.set(201);
        expect(await io[method](peer, { id: 'fixture' })).toBe(false);
        expect(h.fetch).toHaveBeenCalledTimes(1);
        expect(h.guard.snapshot()).toEqual([{ destination: peer, own: false }]);
        h.guard.retry(); expect(await io[method](peer, { id: 'fixture' })).toBe(true);
    });
    it.each(['rooms/r/', 'dm-inbox/', 'join-inbox/', 'call-inbox/'])('blocks further automatic writes to %s after storage exhaustion', async path => {
        const h = fixture(), target = peer + 'proxion/' + path;
        expect((await h.wrapped(target, { method: 'POST' })).status).toBe(507);
        h.set(200);
        await h.wrapped(peer, { method: 'HEAD' }); await h.wrapped(target);
        expect((await h.wrapped(target, { method: 'POST' })).status).toBe(507);
        expect(h.fetch).toHaveBeenCalledTimes(3);
        expect(h.guard.snapshot()).toEqual([{ destination: peer, own: false }]);
        expect((await h.wrapped(root + 'proxion/rooms/r/', { method: 'POST' })).ok).toBe(true);
        h.guard.retry(); expect((await h.wrapped(target, { method: 'POST' })).ok).toBe(true);
    });
    it('allows deletion and reads while writes are blocked', async () => {
        const h = fixture(); await h.wrapped(root + 'proxion/rooms/r/', { method: 'POST' }); h.set(200);
        expect((await h.wrapped(root + 'proxion/rooms/r/asset-a-0.json', { method: 'DELETE' })).ok).toBe(true);
        expect(h.guard.canWrite(root + 'proxion/presence.json')).toBe(false);
        expect(h.changes.at(-1)[0].own).toBe(true);
    });
    it.each([[413, 'Payload too large', false], [413, 'Quota exceeded by 10 bytes during write', true], [403, 'Forbidden', false], [503, 'Unavailable', false]])('distinguishes refusal %s %s', async (status, text, blocked) => {
        const h = fixture(); h.set(status, text);
        const response = await h.wrapped(root + 'proxion/rooms/r/', { method: 'POST' });
        expect(!h.guard.canWrite(root + 'proxion/rooms/r/')).toBe(blocked);
        expect(isStorageRefusal(response)).toBe(blocked);
        expect(await response.text()).toBe(text);
    });
    it('does not mistake a read failure for an account quota or a peer for ourselves', async () => {
        const h = fixture(); await h.wrapped(root);
        expect(h.guard.snapshot()).toEqual([]);
        await h.wrapped(peer + 'proxion/dm-inbox/', { method: 'POST' });
        expect(h.guard.canWrite(root + 'proxion/dm-inbox/')).toBe(true);
    });
    it('retains refusals across reload, scopes them to the account, and clears on manual retry', async () => {
        const data = new Map(), store = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
        const h = fixture(store); await h.wrapped(root + 'proxion/presence.json', { method: 'PUT' });
        const reloaded = fixture(store);
        expect(reloaded.guard.canWrite(root + 'proxion/presence.json')).toBe(false);
        reloaded.switchAccount(); expect(reloaded.guard.canWrite(root + 'proxion/presence.json')).toBe(true);
        h.guard.retry(); expect(fixture(store).guard.canWrite(root + 'proxion/presence.json')).toBe(true);
    });
    it('ignores a delayed refusal from a previous session', async () => {
        const h = fixture(); let finish;
        h.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const operation = h.wrapped(root + 'proxion/rooms/r/', { method: 'POST' });
        h.switchAccount(); finish(new Response(null, { status: 507 })); await operation;
        expect(h.guard.snapshot()).toEqual([]);
    });
    it('keeps storage refusals out of connection-failure and recovery callbacks', async () => {
        for (const status of [507, 413]) {
            const h = fixture(); h.set(status, 'Quota exceeded by 10 bytes');
            const recovered = vi.fn(), session = { info: { isLoggedIn: true, webId: 'alice' }, fetch: h.wrapped };
            const health = createPodHealth({ session, ownOrigins: () => [root], onRecovered: recovered, win: null });
            health.start(); health.markSignedIn();
            await session.fetch(root + 'proxion/rooms/r/', { method: 'POST' }); h.set(200);
            await session.fetch(root, { method: 'HEAD' });
            expect(health.state()).toBe('ok'); expect(recovered).not.toHaveBeenCalled();
            expect(h.guard.canWrite(root + 'proxion/rooms/r/')).toBe(false);
        }
    });
    it('does not confirm a refused room attachment or upload subsequent chunks', async () => {
        const h = fixture(), progress = vi.fn();
        const attachments = createRoomAttachments({ fetch: h.wrapped });
        const result = await attachments.upload(root + 'proxion/rooms/r/', new Blob([new Uint8Array(40000)]), { id: 'attachment', name: 'test.png', mime: 'image/png' }, progress);
        expect(result.ok).toBe(false); expect(progress).not.toHaveBeenCalled(); expect(h.fetch).toHaveBeenCalledTimes(1);
    });
});
