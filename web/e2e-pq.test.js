import { describe, it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createAuthContextTracker } from './auth-context.js';

// Each party has its own localStorage and IndexedDB, so each gets its own
// X25519 identity and X-Wing key from the real init path.
let storage = {};
globalThis.localStorage = {
    getItem: k => Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null,
    setItem: (k, v) => { storage[k] = String(v); },
    removeItem: k => { delete storage[k]; },
    clear: () => { for (const k in storage) delete storage[k]; },
    key: i => Object.keys(storage)[i] ?? null,
    get length() { return Object.keys(storage).length; },
};
let session = { info: { isLoggedIn: false } };
let tracker = createAuthContextTracker(() => session.info);
vi.mock('./auth.js', () => ({
    authContext: () => tracker.current(),
    get solidSession() { return session; },
    podStorageRoot: () => null,
}));
vi.mock('./pod.js', () => ({ podPublishIdentityAcl: async () => true }));

import {
    initE2E, _resetForTesting, myX25519PubB64u, myXwingPubB64u, cachePeerPub, cachePeerXwing,
    ratchetEncrypt, ratchetDecrypt, ratchetSessionQuantumSafe, peerQuantumSafeCapable, E2EDecryptError,
} from './e2e.js';

const parties = {};
async function become(name) {
    _resetForTesting(); tracker = createAuthContextTracker(() => session.info);
    parties[name] ||= { idb: new IDBFactory(), ls: {} };
    globalThis.indexedDB = parties[name].idb;
    storage = parties[name].ls;
    await initE2E();
    return { pub: myX25519PubB64u(), xwing: myXwingPubB64u() };
}
const open = (peer, enc, extra = {}) => ratchetDecrypt(peer, enc.ciphertext, enc.nonce, enc.msgNum, enc.ratchetPub, enc.pn,
    { pqTransport: true, ...(enc.kem ? { kem: enc.kem } : {}), ...extra });

describe('post-quantum DM handshake (X-Wing)', () => {
    it('starts a hybrid session that both sides can read, and stops repeating the handshake after a reply', async () => {
        const bob = await become('bob');
        const alice = await become('alice');
        expect(alice.xwing).toMatch(/^[A-Za-z0-9_-]{1600,}$/);
        cachePeerPub('bob', bob.pub); cachePeerXwing('bob', bob.xwing);
        expect(peerQuantumSafeCapable('bob')).toBe(true);
        const first = await ratchetEncrypt('bob', 'hello over a quantum-safe start', { pq: true });
        const second = await ratchetEncrypt('bob', 'second', { pq: true });
        expect(first.kem).toBeTruthy();
        expect(second.kem).toBe(first.kem); // repeated until Bob answers
        expect(await ratchetSessionQuantumSafe('bob')).toBe(true);

        await become('bob');
        cachePeerPub('alice', alice.pub); cachePeerXwing('alice', alice.xwing);
        expect(await open('alice', second)).toBe('second'); // whichever arrives first starts the session
        expect(await open('alice', first)).toBe('hello over a quantum-safe start');
        expect(await ratchetSessionQuantumSafe('alice')).toBe(true);
        const reply = await ratchetEncrypt('alice', 'hi alice', { pq: true });
        expect(reply.kem).toBeUndefined();

        await become('alice');
        expect(await open('bob', reply)).toBe('hi alice');
        const after = await ratchetEncrypt('bob', 'after the reply', { pq: true });
        expect(after.kem).toBeUndefined();
        await become('bob');
        expect(await open('alice', after)).toBe('after the reply');
    });

    it('refuses a first message without the handshake from a peer known to publish an X-Wing key', async () => {
        const dave = await become('dave');
        const carol = await become('carol');
        cachePeerPub('dave', dave.pub); // Carol has not seen Dave's X-Wing key
        const classical = await ratchetEncrypt('dave', 'classical start', { pq: true });
        expect(classical.kem).toBeUndefined();

        await become('dave');
        cachePeerPub('carol', carol.pub); cachePeerXwing('carol', carol.xwing);
        await expect(open('carol', classical)).rejects.toThrow('Post-quantum handshake required');
        // A transport that cannot carry the handshake keeps the classical start.
        expect(await ratchetDecrypt('carol', classical.ciphertext, classical.nonce, classical.msgNum, classical.ratchetPub, classical.pn)).toBe('classical start');
    });

    it('fails closed when the handshake is removed, altered or sent to a device without a key', async () => {
        const frank = await become('frank');
        const erin = await become('erin');
        cachePeerPub('frank', frank.pub); cachePeerXwing('frank', frank.xwing);
        const enc = await ratchetEncrypt('frank', 'secret', { pq: true });

        await become('frank'); // no record of Erin's X-Wing key, so no requirement
        cachePeerPub('erin', erin.pub);
        await expect(open('erin', { ...enc, kem: undefined })).rejects.toBeInstanceOf(E2EDecryptError); // wrong root key
        const altered = enc.kem.slice(0, 10) + (enc.kem[10] === 'A' ? 'B' : 'A') + enc.kem.slice(11);
        await expect(open('erin', { ...enc, kem: altered })).rejects.toBeInstanceOf(E2EDecryptError);
        await expect(open('erin', { ...enc, kem: 'short' })).rejects.toThrow('Invalid post-quantum ciphertext');
        expect(await open('erin', enc)).toBe('secret');
    });

    it('keeps classical sessions for callers that do not ask for the handshake', async () => {
        const henry = await become('henry');
        await become('gina');
        cachePeerPub('henry', henry.pub); cachePeerXwing('henry', henry.xwing);
        const enc = await ratchetEncrypt('henry', 'over the gateway');
        expect(enc.kem).toBeUndefined();
        expect(await ratchetSessionQuantumSafe('henry')).toBe(false);
    });

    it('rejects malformed X-Wing keys from a pod document', async () => {
        await become('ivy');
        expect(cachePeerXwing('x', 'too-short')).toBe(false);
        expect(cachePeerXwing('x', 42)).toBe(false);
        expect(peerQuantumSafeCapable('x')).toBe(false);
    });
});
