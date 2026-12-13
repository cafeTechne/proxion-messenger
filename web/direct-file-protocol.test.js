import { describe, it, expect, vi } from 'vitest';
import { DIRECT_FILE_PREFIX, DIRECT_FILE_BYTES, directFileControl, directFileManifest,
    encodeDirectFileControl, decodeDirectFileControl, directFileConversation, directFilePrincipal, directFileAccount } from './direct-file-protocol.js';
import { ed25519PubToDid } from './callsec.js';
import { alice, bob, now, uuid, offer, control, sdp } from './scripts/direct-file-fixtures.mjs';

describe('direct-file control metadata contract', () => {
    it('round trips immutable offers and yields the same conversation from either side', async () => {
        const value = await offer(), encoded = encodeDirectFileControl(value, { now });
        expect(decodeDirectFileControl(encoded, { now })).toEqual(value);
        expect(await directFileConversation(alice, bob)).toBe(await directFileConversation(bob, alice));
        const snapshot = directFileControl(value, { now }); value.file.name = 'changed.txt';
        expect(snapshot.file.name).toBe('note.txt'); expect(Object.isFrozen(snapshot.file)).toBe(true);
    });
    it.each(['data', 'data_b64', 'bytes', 'blob', 'ciphertext', 'chunks', 'preview', 'thumbnail', 'file_key', 'url', 'toJSON'])('refuses a %s payload field at every metadata boundary', async field => {
        const value = await offer();
        for (const changed of [{ ...value, [field]: 'secret bytes' }, { ...value, file: { ...value.file, [field]: 'secret bytes' } },
            { ...value, from: { ...alice, [field]: 'secret bytes' } }]) {
            expect(directFileControl(changed, { now })).toBe(null);
            expect(() => encodeDirectFileControl(changed, { now })).toThrow();
        }
    });
    it.each([new Blob(['bytes']), new Uint8Array(20), ['offer'], new Date(), null])('refuses non-metadata object %s', value => {
        expect(directFileControl(value, { now })).toBe(null);
    });
    it('rejects accessors and object scalar substitutions without invoking them', async () => {
        const value = await offer(), getter = vi.fn(() => 'offer'), toString = vi.fn(() => value.eventId);
        Object.defineProperty(value, 'kind', { get: getter, enumerable: true });
        expect(directFileControl(value, { now })).toBe(null); expect(getter).not.toHaveBeenCalled();
        const fresh = await offer(); fresh.eventId = { toString };
        expect(directFileControl(fresh, { now })).toBe(null); expect(toString).not.toHaveBeenCalled();
    });
    it('does not invoke a hidden serializer or accept inherited and symbol fields', async () => {
        const value = await offer(), serialize = vi.fn(); Object.defineProperty(value, 'toJSON', { value: serialize });
        expect(directFileControl(value, { now })).toBe(null); expect(serialize).not.toHaveBeenCalled();
        expect(directFileControl(Object.assign(Object.create({ blob: 'bytes' }), await offer()), { now })).toBe(null);
        expect(directFileControl({ ...await offer(), [Symbol('payload')]: new Blob(['x']) }, { now })).toBe(null);
    });
    it('canonicalizes field ordering without changing event or source identity', async () => {
        const value = await offer();
        const reversed = Object.fromEntries(Object.entries(value).reverse()); reversed.file = Object.fromEntries(Object.entries(value.file).reverse());
        expect(encodeDirectFileControl(value, { now })).toBe(encodeDirectFileControl(reversed, { now }));
    });
    it.each([
        { v: 2 }, { eventId: 'same-old-id' }, { conversationId: 'not-a-digest' },
        { from: alice, to: alice }, { createdAt: now + 31000 }, { expiresAt: now }, { expiresAt: now + 8 * 86400000 },
    ])('refuses invalid scope/time fields %s', async changed => {
        expect(directFileControl(await offer(changed), { now })).toBe(null);
    });
    it.each([
        { size: -1 }, { size: DIRECT_FILE_BYTES + 1 }, { size: 0.5 }, { digest: 'f'.repeat(63) },
        { digest: { toString: () => 'f'.repeat(64) } }, { mime: 'application/javascript' }, { name: '../secret.txt' },
        { name: 'é'.repeat(200) }, { spoiler: 1 }, { kind: 'voice' }, { durationMs: 1000 },
    ])('rejects invalid file metadata %s', async changed => {
        const value = await offer(); expect(directFileManifest({ ...value.file, ...changed })).toBe(null);
    });
    it('keeps zero-byte files distinct from voice notes and requires voice duration', async () => {
        const value = await offer();
        expect(directFileManifest({ ...value.file, size: 0 })).not.toBe(null);
        const voice = { ...value.file, name: 'voice.webm', mime: 'audio/webm', kind: 'voice', durationMs: 1000 };
        expect(directFileManifest(voice)).toEqual(voice);
        expect(directFileManifest({ ...voice, size: 0 })).toBe(null);
    });
    it('bounds source leases separately from durable offers', async () => {
        const value = await offer();
        const lease = control(value, 'lease', { available: true, leaseUntil: now + 60000 });
        expect(directFileControl(lease, { now })).not.toBe(null);
        expect(directFileControl({ ...lease, leaseUntil: now + 60001 }, { now })).toBe(null);
        expect(directFileControl({ ...lease, expiresAt: now + 120000 }, { now })).toBe(null);
        expect(directFileControl({ ...lease, createdAt: now - 50000, expiresAt: now + 10000, leaseUntil: now - 1 }, { now })).toBe(null);
    });
    it('permits only a single data-channel SDP with a SHA-256 fingerprint', async () => {
        const value = await offer(), signal = control(value, 'signal', { sessionId: uuid(4), signal: { kind: 'description', type: 'offer', sdp } });
        expect(directFileControl(signal, { now })).not.toBe(null);
        for (const text of [sdp + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n', sdp.replace('a=fingerprint:', 'a=unsupported:'),
            sdp + 'a=fingerprint:sha-256 ' + Array(32).fill('BB').join(':') + '\r\n', sdp + 'a=file-data:private-bytes\r\n', 'x'.repeat(9000)]) {
            expect(directFileControl({ ...signal, signal: { ...signal.signal, sdp: text } }, { now })).toBe(null);
        }
        expect(directFileControl({ ...signal, signal: { ...signal.signal, bytes: 'secret' } }, { now })).toBe(null);
    });
    it('accepts Firefox sendrecv attributes for a data-only answer', async () => {
        const value = await offer();
        const description = sdp.replace('m=application', 'a=sendrecv\r\na=extmap-allow-mixed\r\nm=application') + 'a=sendrecv\r\n';
        const signal = control(value, 'signal', { sessionId: uuid(4), signal: { kind: 'description', type: 'answer', sdp: description } });
        expect(directFileControl(signal, { now })).not.toBe(null);
    });
    it('validates candidate metadata and the explicit end-of-candidates message', async () => {
        const value = await offer(), signal = control(value, 'signal', { sessionId: uuid(4), signal: {
            kind: 'candidate', candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 52000 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
        expect(directFileControl(signal, { now })).not.toBe(null);
        expect(directFileControl({ ...signal, signal: { ...signal.signal, candidate: '' } }, { now })).not.toBe(null);
        expect(directFileControl({ ...signal, signal: { ...signal.signal, sdpMid: null, sdpMLineIndex: null } }, { now })).toBe(null);
        expect(directFileControl({ ...signal, signal: { ...signal.signal, candidate: 'data:application/octet-stream;base64,secret' } }, { now })).toBe(null);
    });
    it('rejects custody acknowledgements, arbitrary content and legacy manifests as receipts', async () => {
        const value = await offer();
        const receipt = control(value, 'receipt', { sessionId: uuid(4), digest: value.file.digest, size: value.file.size, status: 'committed' });
        expect(directFileControl(receipt, { now })).not.toBe(null);
        expect(directFileControl({ ...receipt, status: 'uploaded' }, { now })).toBe(null);
        expect(directFileControl({ ...receipt, content: 'inline encrypted file' }, { now })).toBe(null);
        expect(decodeDirectFileControl('[proxion-dm-attachment:v1]{}', { now })).toBe(null);
        expect(decodeDirectFileControl(DIRECT_FILE_PREFIX + '{bad JSON', { now })).toBe(null);
        expect(decodeDirectFileControl(DIRECT_FILE_PREFIX + ' '.repeat(17000), { now })).toBe(null);
    });
});

describe('native (did:key) accounts', () => {
    const carol = { webId: ed25519PubToDid(new Uint8Array(32).fill(7)), deviceId: ed25519PubToDid(new Uint8Array(32).fill(8)) };
    const dave = { webId: ed25519PubToDid(new Uint8Array(32).fill(9)), deviceId: ed25519PubToDid(new Uint8Array(32).fill(9)) };
    it('accepts Ed25519 did:key accounts and refuses other DIDs', () => {
        expect(directFilePrincipal(carol)).toEqual(carol);
        expect(directFilePrincipal(dave)).toEqual(dave);
        for (const id of ['did:key:zNotBase58!', 'did:web:example.com', 'did:key:', 'did:key:z' + 'A'.repeat(200)]) expect(directFileAccount(id)).toBe(false);
        expect(directFileAccount(alice.webId)).toBe(true);
    });
    it('round trips an offer between two native accounts', async () => {
        const value = await offer({ from: carol, to: dave, conversationId: await directFileConversation(carol, dave) });
        const encoded = encodeDirectFileControl(value, { now });
        expect(decodeDirectFileControl(encoded, { now })).toEqual(value);
        expect(() => encodeDirectFileControl({ ...value, to: carol }, { now })).toThrow();
    });
});
