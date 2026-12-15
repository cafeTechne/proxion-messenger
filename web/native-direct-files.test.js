import { describe, it, expect, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createNativeDirectLink, createNativeDirectFiles, NATIVE_DIRECT_FRAME_KEYS } from './native-direct-files.js';
import { createDirectFileStore } from './direct-file-store.js';
import { ed25519PubToDid } from './callsec.js';

const did = n => ed25519PubToDid(new Uint8Array(32).fill(n));
const ACCOUNT = did(1), DEVICE = did(2), PEER = did(3), PEER_DEVICE = did(4), PUB = 'A'.repeat(43), PEER_PUB = 'B'.repeat(43);

describe('native direct gateway link', () => {
    it('pairs capability answers and control results with their requests', async () => {
        const sent = [], link = createNativeDirectLink({ send: frame => { sent.push(frame); return true; }, now: () => 1 });
        const asking = link.capability('thread', PEER_PUB);
        expect(sent[0]).toMatchObject({ cmd: 'native_media_capability', cert_id: 'thread', expected_pub: PEER_PUB, native_direct_v: 1 });
        expect(link.handle({ type: 'native_media_capability_result', request_id: sent[0].request_id })).toBe(false); // not the direct query
        expect(link.handle({ type: 'native_media_capability_result', native_direct_v: 1, request_id: sent[0].request_id, supported: true })).toBe(true);
        expect((await asking).supported).toBe(true);
        const relaying = link.control('thread', PEER_DEVICE, 'evt', { content: 'x' });
        expect(sent[1]).toEqual({ cmd: 'native_direct_control', cert_id: 'thread', message_id: 'evt', to_device_id: PEER_DEVICE, frame: { content: 'x' } });
        link.handle({ type: 'native_direct_control_result', message_id: 'evt', delivered: true });
        expect((await relaying).delivered).toBe(true);
    });
    it('answers null when the socket is closed, on timeout and on reset', async () => {
        expect(await createNativeDirectLink({ send: () => false }).capability('t', PEER_PUB)).toBeNull();
        vi.useFakeTimers();
        try {
            const link = createNativeDirectLink({ send: () => true, timeoutMs: 50 });
            const pending = link.control('t', PEER_DEVICE, 'e', {}); vi.advanceTimersByTime(60);
            expect(await pending).toBeNull();
            const reset = link.control('t', PEER_DEVICE, 'f', {}); link.reset();
            expect(await reset).toBeNull();
        } finally { vi.useRealTimers(); }
    });
});

function adapter(overrides = {}) {
    const link = { capability: vi.fn(async () => ({ supported: true, peer_pub: PEER_PUB, peer_device: PEER_DEVICE })),
        control: vi.fn(async () => ({ delivered: true })), reset: vi.fn() };
    const saved = [];
    const history = { get: vi.fn(async () => ({ message_id: 'm', thread_id: 'thread-1', from_webid: 'local-me' })),
        save: vi.fn(async message => { saved.push(message); return true; }), saveFile: vi.fn(async () => true) };
    const files = createNativeDirectFiles({ link, getAccount: () => ACCOUNT, getClientDid: () => DEVICE, getMyPub: () => PUB,
        getThreadId: peer => peer === PEER ? 'thread-1' : null, peerForThread: thread => thread === 'thread-1' ? PEER : null,
        getLocalSelf: () => 'local-me', peerPub: peer => peer === PEER ? PEER_PUB : null,
        e2e: {}, history, store: createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange }), PC: class {}, ...overrides });
    return { files, link, history, saved };
}

describe('native direct-files adapter', () => {
    it('uses the gateway DID as account and this client as device', () => {
        const { files } = adapter();
        expect(files.service.ready()).toBe(true);
        expect(adapter({ getAccount: () => 'not-a-did' }).files.service.ready()).toBe(false);
    });
    it('names the peer device the gateway reported and refuses unknown or unkeyed peers', async () => {
        const { files, link } = adapter();
        expect(await files.resolvePeer(PEER)).toMatchObject({ version: 1, pqVersion: 1, sameGateway: false, pub: PEER_PUB, principal: { webId: PEER, deviceId: PEER_DEVICE } });
        link.capability.mockResolvedValueOnce({ supported: true, peer_pub: PEER_PUB, peer_device: PEER_DEVICE, same_gateway: true });
        expect(await files.resolvePeer(PEER)).toMatchObject({ version: 1, sameGateway: true, principal: { webId: PEER, deviceId: PEER_DEVICE } });
        expect(link.capability).toHaveBeenCalledWith('thread-1', PEER_PUB);
        expect(await files.resolvePeer(did(9))).toEqual({ version: 0, reason: 'unsupported_peer' });
        link.capability.mockResolvedValueOnce(null);
        expect(await files.resolvePeer(PEER)).toEqual({ version: 0, reason: 'peer_unavailable' });
        for (const answer of [{ supported: false, peer_pub: PEER_PUB, peer_device: PEER_DEVICE }, { supported: true, peer_pub: PUB, peer_device: PEER_DEVICE },
            { supported: true, peer_pub: PEER_PUB, peer_device: 'did:web:x' }]) {
            link.capability.mockResolvedValueOnce(answer);
            expect((await files.resolvePeer(PEER)).version).toBe(0);
        }
    });
    it('translates protocol IDs to the native chat and back', () => {
        const { files } = adapter();
        expect(files.toLocal({ thread_id: PEER, from_webid: ACCOUNT })).toEqual({ thread_id: 'thread-1', from_webid: 'local-me' });
        expect(files.toLocal({ thread_id: PEER, from_webid: PEER })).toEqual({ thread_id: 'thread-1', from_webid: PEER });
        expect(files.fromLocal({ thread_id: 'thread-1', from_webid: 'local-me' })).toEqual({ thread_id: PEER, from_webid: ACCOUNT });
    });
    it('relays only the ratchet fields to the device named in the control scope', async () => {
        const { files, link } = adapter();
        const scope = JSON.stringify(['proxion-direct-file-v1', ACCOUNT, DEVICE, PEER, PEER_DEVICE]);
        const frame = { cmd: 'local_dm', target_webid: PEER, x25519_pub: PUB, content: 'ct', nonce: 'n', msg_num: 0, pn: 0, ratchet_pub: 'r',
            e2e: true, message_id: 'evt', timestamp: 'now', from_display_name: 'Alice' };
        expect(await files.relayControl(frame, { job: { controlScope: scope } })).toBe(true);
        expect(link.control).toHaveBeenCalledWith('thread-1', PEER_DEVICE, 'evt',
            { x25519_pub: PUB, content: 'ct', nonce: 'n', msg_num: 0, pn: 0, ratchet_pub: 'r', e2e: true });
        link.control.mockResolvedValueOnce({ delivered: false });
        expect(await files.relayControl(frame, { job: { controlScope: scope } })).toBe(false);
        expect(await files.relayControl(frame, { job: { controlScope: 'not json' } })).toBe(false);
        expect(await files.relayControl({ ...frame, target_webid: did(9) }, { job: { controlScope: scope } })).toBe(false);
        expect(link.control).toHaveBeenCalledTimes(2);
    });
});
