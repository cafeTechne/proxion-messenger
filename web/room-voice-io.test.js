import { describe, expect, it, vi } from 'vitest';
import { signRoomVoice, verifyRoomVoice } from './dmsig.js';
import { ed25519PubToDid } from './callsec.js';
import { createRoomVoiceIo, validVoicePresence, roomVoiceUrls } from './room-voice-io.js';
import { sha256Hex } from './podio.js';

const owner = 'https://alice.example/profile/card#me';
const room = { roomId: 'games', owner, container: 'https://alice.example/proxion/rooms/games/' };
describe('room voice record proofs', () => {
    it.each(['roster', 'presence', 'signal'])('covers every field and nested payload in a %s record', async kind => {
        const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
        const did = ed25519PubToDid(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey)));
        const doc = { v: 1, kind, roomId: 'games', owner, payload: { candidate: 'one', nested: { a: 1, b: 2 } } };
        const proof = await signRoomVoice(doc, key.privateKey, did);
        expect(await verifyRoomVoice({ ...doc, proof })).toBe(did);
        expect(await verifyRoomVoice({ ...doc, roomId: 'other', proof })).toBeNull();
        expect(await verifyRoomVoice({ ...doc, payload: { ...doc.payload, candidate: 'two' }, proof })).toBeNull();
        expect(await verifyRoomVoice({ proof, ...doc, payload: { nested: { b: 2, a: 1 }, candidate: 'one' } })).toBe(did);
    });
});

async function storageFixture() {
    const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const did = ed25519PubToDid(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey)));
    let id = 'session-1';
    const fetch = vi.fn(), published = vi.fn(async () => ({ signer: did }));
    const io = createRoomVoiceIo({ fetch, getSession: () => ({ webId: owner, root: 'https://alice.example/', id, ready: true }),
        getSigner: () => ({ privKey: key.privateKey, signerDid: did }), fetchPeerSigner: published });
    const signed = async doc => ({ ...doc, proof: await signRoomVoice(doc, key.privateKey, did) });
    return { io, fetch, published, signed, switchAccount: () => { id = 'session-2'; } };
}
const response = (doc, status = 200, etag = '"v1"') => new Response(JSON.stringify(doc), { status, headers: { 'Content-Type': 'application/json', ETag: etag } });
const beacon = () => ({ v: 1, kind: 'presence', roomId: 'games', owner, webid: owner, session: 'first', started: Date.now(), updated: Date.now(), active: true });

it('requires the roster signature to match the owner publication', async () => {
    const h = await storageFixture(), doc = await h.signed({ v: 1, kind: 'roster', roomId: room.roomId, owner, members: [owner], closed: false });
    h.fetch.mockImplementation(async () => response(doc));
    expect((await h.io.readRoster(room)).ok).toBe(true);
    h.published.mockResolvedValue({ signer: 'did:key:other' });
    expect((await h.io.readRoster(room)).ok).toBe(false);
});
it('does not fetch an arbitrary room address or accept a late old-account body', async () => {
    const h = await storageFixture();
    expect((await h.io.readRoster({ ...room, container: 'https://elsewhere.example/' })).ok).toBe(false);
    expect(h.fetch).not.toHaveBeenCalled();
    let finish;
    h.fetch.mockResolvedValue({ ok: true, status: 200, headers: new Headers(), text: () => new Promise(resolve => { finish = resolve; }) });
    const pending = h.io.readRoster(room); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    h.switchAccount(); finish('{}'); expect((await pending).ok).toBe(false); expect(h.published).not.toHaveBeenCalled();
});
it('cancels an oversized streaming roster instead of buffering the entire body', async () => {
    const h = await storageFixture(), cancel = vi.fn();
    h.fetch.mockResolvedValue(new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(65537)); }, cancel })));
    expect((await h.io.readRoster(room)).ok).toBe(false); expect(cancel).toHaveBeenCalledOnce();
});
it('retained and fabricated beacon files do not consume a current member read budget', async () => {
    const h = await storageFixture(), doc = await h.signed(beacon()), slot = room.container + 'voice/' + await sha256Hex(owner) + '.json';
    const urls = Array.from({ length: 520 }, (_, n) => room.container + 'voice/' + n.toString(16).padStart(64, '0') + '.json').concat(slot);
    h.fetch.mockImplementation(async url => url.endsWith('/') ? response({ 'http://www.w3.org/ns/ldp#contains': urls.map(u => ({ '@id': u })) }) : response(doc));
    const result = await h.io.readPeers(room, { members: [owner] });
    expect(result.peers).toHaveLength(1); expect(h.fetch).toHaveBeenCalledTimes(2);
});
it.each([true, false])('does not overwrite a newer device beacon with active=%s', async active => {
    const h = await storageFixture(), old = beacon();
    h.fetch.mockResolvedValue(response({ ...old, session: 'newer', started: old.started + 1 }));
    expect(await h.io.writePresence(room, { ...old, active })).toBe(false);
    expect(h.fetch.mock.calls.every(([, opts]) => opts.method !== 'PUT')).toBe(true);
});
it('does not keep publishing after another device replaces the account signer', async () => {
    const h = await storageFixture(); h.published.mockResolvedValue({ signer: 'did:key:replacement' });
    expect(await h.io.writePresence(room, beacon())).toBe(false); expect(h.fetch).not.toHaveBeenCalled();
});
it('uses conditional creation and replacement and preserves a conflicting newer write', async () => {
    const h = await storageFixture(), doc = beacon();
    h.fetch.mockImplementation(async (_url, opts) => opts.method === 'PUT' ? response({}, 201) : response({}, 404));
    expect(await h.io.writePresence(room, doc)).toBe(true);
    expect(h.fetch.mock.calls.at(-1)[1].headers['If-None-Match']).toBe('*');
    h.fetch.mockImplementation(async (_url, opts) => opts.method === 'PUT' ? response({}, 412) : response(doc, 200, '"before"'));
    expect(await h.io.writePresence(room, doc)).toBe(false);
    expect(h.fetch.mock.calls.at(-1)[1].headers['If-Match']).toBe('"before"');
});
it('rejoins over a leave beacon that lands between its read and write', async () => {
    const h = await storageFixture(), old = beacon(), next = { ...old, session: 'second', started: old.started + 1, updated: old.started + 1 };
    let stored = { doc: old, etag: '"live"' };
    h.fetch.mockImplementation(async (_url, opts) => {
        if (opts.method !== 'PUT') {
            const seen = response(stored.doc, 200, stored.etag);
            // The old session's leave is saved right after this read.
            if (stored.etag === '"live"') stored = { doc: { ...old, active: false }, etag: '"left"' };
            return seen;
        }
        if (opts.headers['If-Match'] !== stored.etag) return response({}, 412);
        stored = { doc: JSON.parse(opts.body), etag: '"joined"' }; return response({}, 200);
    });
    expect(await h.io.writePresence(room, next)).toBe(true);
    expect(stored.doc.session).toBe('second');
    expect(h.fetch.mock.calls.filter(([, opts]) => opts.method === 'PUT').map(([, opts]) => opts.headers['If-Match'])).toEqual(['"live"', '"left"']);
    // The leave that lost the race re-reads and leaves the new session alone.
    expect(await h.io.writePresence(room, { ...old, active: false })).toBe(false);
    expect(stored.doc.session).toBe('second');
});
it('a delayed heartbeat does not revive its own session after leaving', async () => {
    const h = await storageFixture(), doc = beacon();
    h.fetch.mockImplementation(async (_url, opts) => opts.method === 'PUT' ? response({}, 200) : response({ ...doc, active: false }));
    expect(await h.io.writePresence(room, doc)).toBe(false);
    expect(h.fetch.mock.calls.every(([, opts]) => opts.method !== 'PUT')).toBe(true);
});
it('derives only the expected owner room URLs', () => {
    expect(roomVoiceUrls(room)).toEqual({ roster: 'https://alice.example/rooms/games/voice.json', beacons: room.container + 'voice/' });
    expect(roomVoiceUrls({ ...room, roomId: '../other' })).toBeNull();
    expect(roomVoiceUrls({ ...room, container: 'https://other.example/' })).toBeNull();
});
it.each([
    { session: '' }, { webid: 'did:key:other' }, { roomId: 'other' }, { owner: 'https://other.example/#me' },
    { updated: 1 }, { updated: 106000 }, { started: 100001 }, { active: false },
])('rejects unusable presence %j', change => {
    const doc = { v: 1, kind: 'presence', roomId: 'games', owner, webid: owner, session: 'session', started: 90000, updated: 100000, active: true };
    expect(validVoicePresence({ ...doc, ...change }, room, 100000)).toBe(false);
    expect(validVoicePresence(doc, room, 100000)).toBe(true);
});
