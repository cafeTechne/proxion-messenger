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
    ratchetEncrypt, ratchetDecrypt, ratchetSessionQuantumSafe, peerXwingPub, E2EDecryptError,
    loadRatchetState, pqHeaderFromEnvelope, cachedPeerPub, saveRatchetState, E2EStaleSessionError,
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
    { pqTransport: true, ...(enc.kem ? { kem: enc.kem } : {}), ...(enc.pqPub ? { pqPub: enc.pqPub } : {}),
        ...(enc.pqCt ? { pqCt: enc.pqCt, pqRef: enc.pqRef } : {}), ...extra });

describe('post-quantum DM handshake (X-Wing)', () => {
    it('starts a hybrid session that both sides can read, and stops repeating the handshake after a reply', async () => {
        const bob = await become('bob');
        const alice = await become('alice');
        expect(alice.xwing).toMatch(/^[A-Za-z0-9_-]{2200,}$/);
        cachePeerPub('bob', bob.pub); cachePeerXwing('bob', bob.xwing);
        expect(peerXwingPub('bob')).toBe(bob.xwing);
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
        expect(peerXwingPub('x')).toBeNull();
    });
});

describe('post-quantum ratchet step', () => {
    it('upgrades a classically started session once both sides have stepped, and keeps rotating', async () => {
        const kate = await become('kate');
        const liam = await become('liam');
        cachePeerPub('kate', kate.pub); // no X-Wing key known: classical start
        const a1 = await ratchetEncrypt('kate', 'a1', { pq: true });
        expect(a1.kem).toBeUndefined();
        expect(a1.pqPub).toBeTruthy(); // Liam advertises a ratchet key from the start

        await become('kate');
        cachePeerPub('liam', liam.pub);
        expect(await open('liam', a1)).toBe('a1');
        // Kate's first chain was derived when the session started, before she saw Liam's key.
        const b1 = await ratchetEncrypt('liam', 'b1', { pq: true });
        expect(b1.pqCt).toBeUndefined(); expect(b1.pqPub).toBeTruthy();
        expect(await ratchetSessionQuantumSafe('liam')).toBe(false);

        await become('liam');
        expect(await open('kate', b1)).toBe('b1');
        const a2 = await ratchetEncrypt('kate', 'a2', { pq: true }); // new chain: encapsulates to Kate's key
        const a3 = await ratchetEncrypt('kate', 'a3', { pq: true });
        expect(a2.pqCt).toBeTruthy(); expect(a3.pqCt).toBe(a2.pqCt); // every message of the chain carries it
        expect(await ratchetSessionQuantumSafe('kate')).toBe(true);

        await become('kate');
        expect(await open('liam', a3)).toBe('a3'); // a later message of the chain arrives first
        expect(await open('liam', a2)).toBe('a2');
        expect(await ratchetSessionQuantumSafe('liam')).toBe(true);
        const rotated = (await loadRatchetState('liam')).pqSelf.id;
        expect(rotated).not.toBe(a2.pqRef); // Kate rotated the key Liam used
        const b2 = await ratchetEncrypt('liam', 'b2', { pq: true });
        expect(b2.pqCt).toBeTruthy(); // Kate's step towards Liam's key

        await become('liam');
        expect(await open('kate', b2)).toBe('b2');
        const a4 = await ratchetEncrypt('kate', 'a4', { pq: true });
        expect(a4.pqRef).toBe(rotated); // the rotated key is the one used next
        await become('kate');
        expect(await open('liam', a4)).toBe('a4');
    });

    it('fails closed on a tampered ratchet ciphertext or an unknown key reference', async () => {
        const nina = await become('nina');
        const omar = await become('omar');
        cachePeerPub('nina', nina.pub);
        const o1 = await ratchetEncrypt('nina', 'o1', { pq: true });
        await become('nina');
        cachePeerPub('omar', omar.pub);
        await open('omar', o1);
        const n1 = await ratchetEncrypt('omar', 'n1', { pq: true });
        await become('omar');
        await open('nina', n1);
        const o2 = await ratchetEncrypt('nina', 'o2', { pq: true });
        expect(o2.pqCt).toBeTruthy();
        await become('nina');
        const flipped = o2.pqCt.slice(0, 20) + (o2.pqCt[20] === 'A' ? 'B' : 'A') + o2.pqCt.slice(21);
        await expect(open('omar', { ...o2, pqCt: flipped })).rejects.toBeInstanceOf(E2EDecryptError);
        await expect(open('omar', { ...o2, pqRef: 'unknown-key' })).rejects.toThrow('Unknown post-quantum ratchet key');
        await expect(open('omar', { ...o2, pqCt: undefined, pqRef: undefined })).rejects.toBeInstanceOf(E2EDecryptError);
        expect(await open('omar', o2)).toBe('o2'); // the failures left the session intact
    });

    it('learns an advertised key only from an authenticated sender', async () => {
        const pia = await become('pia');
        const quin = await become('quin');
        cachePeerPub('pia', pia.pub);
        const q1 = await ratchetEncrypt('pia', 'q1', { pq: true });
        await become('pia');
        cachePeerPub('quin', quin.pub);
        await open('quin', q1);
        const forged = (await become('zed')).xwing;
        await become('quin');
        const q2 = await ratchetEncrypt('pia', 'q2', { pq: true });
        await become('pia');
        expect(await open('quin', { ...q2, pqPub: forged }, { allowInit: false })).toBe('q2');
        expect((await loadRatchetState('quin')).pqPeer?.pub).not.toBe(forged);
    });

    it('takes the step on a gateway route without the handshake, and a sealed message may arrive first', async () => {
        const rae = await become('rae');
        const sol = await become('sol');
        cachePeerPub('rae', rae.pub); cachePeerXwing('rae', rae.xwing);
        const gateway = { pq: true, pqInit: false };
        const steps = (peer, enc) => ratchetDecrypt(peer, enc.ciphertext, enc.nonce, enc.msgNum, enc.ratchetPub, enc.pn,
            { pqSteps: true, ...(enc.pqPub ? { pqPub: enc.pqPub } : {}), ...(enc.pqCt ? { pqCt: enc.pqCt, pqRef: enc.pqRef } : {}) });
        const s1 = await ratchetEncrypt('rae', 's1', gateway);
        expect(s1.kem).toBeUndefined(); // the gateway route never starts with the pod handshake
        expect(s1.pqPub).toBeTruthy();

        await become('rae');
        cachePeerPub('sol', sol.pub);
        expect(await steps('sol', s1)).toBe('s1');
        const r1 = await ratchetEncrypt('sol', 'r1', gateway);
        await become('sol');
        expect(await steps('rae', r1)).toBe('r1');
        const s2 = await ratchetEncrypt('rae', 's2', gateway); // new chain: encapsulates to Rae's key
        // An edit or reaction sent without asking still names the chain's step.
        const sealed = await ratchetEncrypt('rae', 'sealed edit');
        expect(s2.pqCt).toBeTruthy(); expect(sealed.pqCt).toBe(s2.pqCt); expect(sealed.pqPub).toBeUndefined();
        expect(await ratchetSessionQuantumSafe('rae')).toBe(true);

        await become('rae');
        expect(await steps('sol', sealed)).toBe('sealed edit'); // the sealed message arrived first
        expect(await steps('sol', s2)).toBe('s2');
        expect(await ratchetSessionQuantumSafe('sol')).toBe(true);
        // Without the fields the receiver cannot take the step: it fails closed.
        const r2 = await ratchetEncrypt('sol', 'r2', gateway);
        expect(r2.pqCt).toBeTruthy();
        await become('sol');
        await expect(steps('rae', { ...r2, pqCt: undefined, pqRef: undefined })).rejects.toBeInstanceOf(E2EDecryptError);
        expect(await steps('rae', r2)).toBe('r2');
    });

    it('maps envelope fields to result fields', () => {
        const fields = { kem: 'k', pq_pub: 'p', pq_ct: 'c', pq_ref: 'r', e2e_v: 2 };
        expect(pqHeaderFromEnvelope(fields)).toEqual({ kem: 'k', pqPub: 'p', pqCt: 'c', pqRef: 'r', e2eV: 2 });
        expect(pqHeaderFromEnvelope({ kem: 5 })).toEqual({});
    });

    it('uses SHA-384 (e2eV=2) for new sessions and stays compatible with v1 (SHA-256) sessions', async () => {
        const bob = await become('legacy-bob');
        await become('legacy-alice');
        cachePeerPub('legacy-bob', bob.pub);
        const v1 = await ratchetEncrypt('legacy-bob', 'legacy-v1', { e2eV: 1 });
        expect(v1.e2eV).toBe(1);

        await become('legacy-bob');
        expect(await ratchetDecrypt('legacy-alice', v1.ciphertext, v1.nonce, v1.msgNum, v1.ratchetPub, v1.pn, { e2eV: 1 })).toBe('legacy-v1');
        const replyV1 = await ratchetEncrypt('legacy-alice', 'reply-v1');
        expect(replyV1.e2eV).toBe(1);

        await become('legacy-alice');
        expect(await ratchetDecrypt('legacy-bob', replyV1.ciphertext, replyV1.nonce, replyV1.msgNum, replyV1.ratchetPub, replyV1.pn)).toBe('reply-v1');
    });
});

describe('crossed session starts (both sides write first)', () => {
    // Each side starts a session before it has read the other's first message.
    async function cross(a, b, pq) {
        const A = await become(a), B = await become(b);
        cachePeerPub(a, A.pub); if (pq) cachePeerXwing(a, A.xwing);
        const fromB = [await ratchetEncrypt(a, 'b0', { pq }), await ratchetEncrypt(a, 'b1', { pq })];
        await become(a);
        cachePeerPub(b, B.pub); if (pq) cachePeerXwing(b, B.xwing);
        const fromA = [await ratchetEncrypt(b, 'a0', { pq }), await ratchetEncrypt(b, 'a1', { pq })];
        return { fromA, fromB };
    }
    const read = (peer, enc, pq) => pq ? open(peer, enc) : ratchetDecrypt(peer, enc.ciphertext, enc.nonce, enc.msgNum, enc.ratchetPub, enc.pn);

    for (const pq of [true, false]) {
        it(`reads both first messages and converges on one session (${pq ? 'X-Wing' : 'classical'})`, async () => {
            const [a, b] = pq ? ['xa', 'xb'] : ['ca', 'cb'];
            const { fromA, fromB } = await cross(a, b, pq);
            if (pq) expect(fromA[0].kem && fromB[0].kem).toBeTruthy();
            // A reads B's first chain, B reads A's: no "could not decrypt" on either side.
            expect(await read(b, fromB[1], pq)).toBe('b1');
            expect(await read(b, fromB[0], pq)).toBe('b0');
            await become(b);
            expect(await read(a, fromA[0], pq)).toBe('a0');
            // Replaying a first message is refused on the winner and the loser alike.
            await expect(read(a, fromA[0], pq)).rejects.toThrow(E2EDecryptError);
            expect(await read(a, fromA[1], pq)).toBe('a1');
            // Both sides now hold the same session: several rounds in both directions.
            let side = b, peer = a;
            for (let round = 0; round < 4; round++) {
                const sent = await ratchetEncrypt(peer, `${side}-${round}`, { pq });
                await become(peer);
                expect(await read(side, sent, pq)).toBe(`${side}-${round}`);
                [side, peer] = [peer, side];
            }
        });
    }

    it('a late message of the losing start still opens after the sessions converged', async () => {
        const { fromA, fromB } = await cross('la', 'lb', true);
        // Find the loser: the start with the larger ratchet key.
        const aLoses = fromA[0].ratchetPub > fromB[0].ratchetPub;
        const [loser, winner, loserFirst, winnerFirst] = aLoses ? ['la', 'lb', fromA, fromB] : ['lb', 'la', fromB, fromA];
        // The loser reads the winner's start and replies on it.
        await become(loser);
        expect(await open(winner, winnerFirst[0])).toBe(winnerFirst[0] === fromA[0] ? 'a0' : 'b0');
        const reply = await ratchetEncrypt(winner, 'on your session', { pq: true });
        expect(reply.kem).toBeUndefined();
        await become(winner);
        expect(await open(loser, reply)).toBe('on your session');
        // Only now do the loser's own first messages arrive.
        expect(await open(loser, loserFirst[1])).toBe(loserFirst === fromA ? 'a1' : 'b1');
        expect(await open(loser, loserFirst[0])).toBe(loserFirst === fromA ? 'a0' : 'b0');
        const next = await ratchetEncrypt(loser, 'still one session', { pq: true });
        await become(loser);
        expect(await open(winner, next)).toBe('still one session');
    });

    it('never replaces a session that has already received', async () => {
        const dave = await become('rd'), erin = await become('re');
        cachePeerPub('rd', dave.pub); cachePeerXwing('rd', dave.xwing);
        const hello = await ratchetEncrypt('rd', 'hello', { pq: true });
        await become('rd');
        cachePeerPub('re', erin.pub); cachePeerXwing('re', erin.xwing);
        expect(await open('re', hello)).toBe('hello');
        const { ver: _v0, ...was } = await loadRatchetState('re');
        const established = JSON.stringify(was);
        // A fresh start from Erin (say, after she lost her state) is read but not adopted.
        await become('re');
        storage = {}; globalThis.indexedDB = new IDBFactory();
        parties.re = { idb: globalThis.indexedDB, ls: storage };
        const fresh = await become('re');
        cachePeerPub('rd', dave.pub); cachePeerXwing('rd', dave.xwing);
        const restart = await ratchetEncrypt('rd', 'restarted', { pq: true });
        expect(fresh.pub).toBeTruthy();
        await become('rd');
        expect(await open('re', restart)).toBe('restarted');
        await expect(open('re', restart)).rejects.toThrow(E2EDecryptError);
        const { crossedSeen, ver: _v1, ...kept } = await loadRatchetState('re');
        expect(crossedSeen).toEqual([restart.ratchetPub + ':0']);
        expect(JSON.stringify(kept)).toBe(established);
    });

    it('adopts a fresh start from a contact who restored the same keys, only on a higher key epoch', async () => {
        const kim = await become('rk'), lee = await become('rl');
        cachePeerPub('rk', kim.pub); cachePeerXwing('rk', kim.xwing);
        await become('rk');
        cachePeerPub('rl', lee.pub); cachePeerXwing('rl', lee.xwing);
        const hello = await ratchetEncrypt('rl', 'hello', { pq: true });
        await become('rl');
        expect(await open('rk', hello)).toBe('hello');
        const answer = await ratchetEncrypt('rk', 'answer', { pq: true });
        await become('rk');
        expect(await open('rl', answer)).toBe('answer');   // Kim's session has received: established

        // Lee restores the same keys in a browser with no sessions (a key backup).
        await become('rl');
        parties.rl.ls = Object.fromEntries(Object.entries(parties.rl.ls).filter(([k]) => !k.startsWith('proxion_e2e_state_')));
        storage = parties.rl.ls;
        expect(await become('rl')).toEqual(lee);
        const restart = await ratchetEncrypt('rk', 'after restore', { pq: true });
        const second = await ratchetEncrypt('rk', 'second after restore', { pq: true });
        expect(restart.kem).toBeTruthy();

        // Same epoch as the session: read, not adopted (a replayed start cannot take over).
        await become('rk');
        const epochAt = (n) => ({ peerKeyEpoch: async () => n });
        expect(await open('rl', restart, epochAt(0))).toBe('after restore');
        expect((await loadRatchetState('rl')).crossedSeen).toEqual([restart.ratchetPub + ':0']);
        // A higher published epoch: the new session replaces the old one.
        expect(await open('rl', second, epochAt(1))).toBe('second after restore');
        const adopted = await loadRatchetState('rl');
        expect(adopted.peerEpoch).toBe(1);
        expect(adopted.theirRatchetPub).toBe(restart.ratchetPub);
        await expect(open('rl', second, epochAt(2))).rejects.toThrow(E2EDecryptError);   // no replay
        const reply = await ratchetEncrypt('rl', 'welcome back', { pq: true });
        await become('rl');
        expect(await open('rk', reply)).toBe('welcome back');
        const next = await ratchetEncrypt('rk', 'one session again', { pq: true });
        await become('rk');
        expect(await open('rl', next)).toBe('one session again');
    });

    it('adopts a start from a contact who replaced its keys only with a higher epoch, after the key change', async () => {
        const ann = await become('ka'), ben = await become('kb');
        cachePeerPub('ka', ann.pub); cachePeerXwing('ka', ann.xwing);
        const hello = await ratchetEncrypt('ka', 'hello', { pq: true });   // Ben to Ann
        await become('ka');
        cachePeerPub('kb', ben.pub); cachePeerXwing('kb', ben.xwing);
        expect(await open('kb', hello)).toBe('hello');
        const answer = await ratchetEncrypt('kb', 'answer', { pq: true });
        await become('kb');
        expect(await open('ka', answer)).toBe('answer');

        // Ben replaces his keys: a new browser identity, no sessions.
        parties.kb = { idb: new IDBFactory(), ls: {} };
        const fresh = await become('kb');
        expect(fresh.pub).not.toBe(ben.pub);
        cachePeerPub('ka', ann.pub); cachePeerXwing('ka', ann.xwing);
        const first = await ratchetEncrypt('ka', 'new keys', { pq: true });
        const second = await ratchetEncrypt('ka', 'still new keys', { pq: true });
        expect(first.kem).toBeTruthy(); // new keys still start with the post-quantum handshake

        await become('ka');
        const was = await loadRatchetState('kb');
        // Same epoch: read, not adopted, and nothing about Ben's key changes here.
        expect(await open('kb', first, { peerKeyEpoch: async () => 0 })).toBe('new keys');
        expect((await loadRatchetState('kb')).theirRatchetPub).toBe(was.theirRatchetPub);
        // A higher epoch, read from Ben's pod with his new key: the key change is
        // recorded first (as freshPeerKeyEpoch does), then the session is replaced.
        const epochAfterKeyChange = async () => { cachePeerPub('kb', fresh.pub); return 1; };
        expect(await open('kb', second, { peerKeyEpoch: epochAfterKeyChange })).toBe('still new keys');
        expect(cachedPeerPub('kb')).toBe(fresh.pub);
        const adopted = await loadRatchetState('kb');
        expect(adopted.peerEpoch).toBe(1);
        expect(adopted.theirRatchetPub).toBe(first.ratchetPub);
        const reply = await ratchetEncrypt('kb', 'got it', { pq: true });
        await become('kb');
        expect(await open('ka', reply)).toBe('got it');
        const next = await ratchetEncrypt('ka', 'one session on the new keys', { pq: true });
        await become('ka');
        expect(await open('kb', next)).toBe('one session on the new keys');
    });

    it('does not adopt when the epoch cannot be read', async () => {
        const a = await become('ea'), b = await become('eb');
        cachePeerPub('ea', a.pub); cachePeerXwing('ea', a.xwing);
        const first = await ratchetEncrypt('ea', 'x', { pq: true });   // b to a
        await become('ea');
        cachePeerPub('eb', b.pub); cachePeerXwing('eb', b.xwing);
        expect(await open('eb', first)).toBe('x');
        const ack = await ratchetEncrypt('eb', 'ack', { pq: true });
        await become('eb');
        expect(await open('ea', ack)).toBe('ack');
        parties.eb.ls = Object.fromEntries(Object.entries(parties.eb.ls).filter(([k]) => !k.startsWith('proxion_e2e_state_')));
        await become('eb');
        const restart = await ratchetEncrypt('ea', 'restart', { pq: true });
        await become('ea');
        const { ver: _v, ...was } = await loadRatchetState('eb');
        expect(await open('eb', restart, { peerKeyEpoch: async () => { throw Error('offline'); } })).toBe('restart');
        const { ver: _w, crossedSeen, ...kept } = await loadRatchetState('eb');
        expect(crossedSeen).toEqual([restart.ratchetPub + ':0']);
        expect(kept).toEqual(was);
    });
});

describe('a contact who replaced its keys', () => {
    // Ann and Ben share a session that has gone both ways; then Ben makes new keys.
    async function established(a, b) {
        const A = await become(a), B = await become(b);
        cachePeerPub(a, A.pub); cachePeerXwing(a, A.xwing);
        const hello = await ratchetEncrypt(a, 'hello', { pq: true });   // b to a
        await become(a);
        cachePeerPub(b, B.pub); cachePeerXwing(b, B.xwing);
        expect(await open(b, hello)).toBe('hello');
        const answer = await ratchetEncrypt(b, 'answer', { pq: true });
        await become(b);
        expect(await open(a, answer)).toBe('answer');
        return { A, B };
    }

    it('gets a new post-quantum session from the next message once the new key is known, and only then', async () => {
        const { A, B } = await established('na', 'nb');
        parties.nb = { idb: new IDBFactory(), ls: {} };
        const fresh = await become('nb');   // Ben replaced his keys: no sessions
        cachePeerPub('na', A.pub); cachePeerXwing('na', A.xwing);

        await become('na');
        const before = await loadRatchetState('nb');
        // Ann has not read Ben's new key yet: the old session goes on, and Ben cannot read it.
        const unseen = await ratchetEncrypt('nb', 'to the old keys', { pq: true });
        expect(unseen.kem).toBeUndefined();
        // Ann reads Ben's published keys (refreshPeerKeyIfStale): a key change.
        cachePeerPub('nb', fresh.pub); cachePeerXwing('nb', fresh.xwing);
        // A sealed reaction cannot carry the handshake: it waits for the next message.
        await expect(ratchetEncrypt('nb', 'reaction')).rejects.toThrow('Peer key changed');
        expect((await loadRatchetState('nb')).theirRatchetPub).toBe(before.theirRatchetPub);
        const restart = await ratchetEncrypt('nb', 'to the new keys', { pq: true });
        expect(restart.kem).toBeTruthy();   // the X-Wing handshake, as at any start
        expect(restart.pn).toBe(0); expect(restart.msgNum).toBe(0);
        const after = await loadRatchetState('nb');
        expect(after.peerKey).toBe(fresh.pub);
        expect(after.pq).toBe(1);
        expect(after.ver).toBeGreaterThan(before.ver);   // an older pod copy cannot win on load
        expect(await ratchetSessionQuantumSafe('nb')).toBe(true);
        // The next message stays on the new session.
        const next = await ratchetEncrypt('nb', 'still new', { pq: true });
        expect(next.ratchetPub).toBe(restart.ratchetPub);

        await become('nb');
        await expect(open('na', unseen)).rejects.toBeInstanceOf(E2EStaleSessionError);
        expect(await open('na', restart)).toBe('to the new keys');
        expect(await open('na', next)).toBe('still new');
        const reply = await ratchetEncrypt('na', 'got both', { pq: true });
        expect(reply.kem).toBeUndefined();
        await become('na');
        expect(await open('nb', reply)).toBe('got both');
        expect(B.pub).not.toBe(fresh.pub);
    });

    it('treats a session from before peerKey was recorded as made with the key before the change', async () => {
        const { B } = await established('la2', 'lb2');
        await become('la2');
        const { peerKey: _k, ...legacy } = await loadRatchetState('lb2');
        await saveRatchetState('lb2', legacy);
        // No key change: the session goes on and records the key now cached.
        const same = await ratchetEncrypt('lb2', 'same keys', { pq: true });
        expect(same.kem).toBeUndefined();
        expect((await loadRatchetState('lb2')).peerKey).toBe(B.pub);
        const { peerKey: _k2, ...legacyAgain } = await loadRatchetState('lb2');
        await saveRatchetState('lb2', legacyAgain);
        // A key change recorded since: a new session.
        parties.lb2 = { idb: new IDBFactory(), ls: {} };
        const fresh = await become('lb2');
        await become('la2');
        cachePeerPub('lb2', fresh.pub); cachePeerXwing('lb2', fresh.xwing);
        const restart = await ratchetEncrypt('lb2', 'new keys', { pq: true });
        expect(restart.kem).toBeTruthy();
        // A send planned for the replaced key is refused rather than sent to it.
        await expect(ratchetEncrypt('lb2', 'planned earlier', { pq: true, peerPub: B.pub, sendId: 'c'.repeat(64) }))
            .resolves.toBeTruthy();   // the session is current now, so peerPub is not consulted
        const { peerKey: _k3, ...stale } = await loadRatchetState('lb2');
        await saveRatchetState('lb2', { ...stale, peerKey: B.pub });
        await expect(ratchetEncrypt('lb2', 'planned earlier', { pq: true, peerPub: B.pub, sendId: 'd'.repeat(64) }))
            .rejects.toThrow('Peer key changed');
    });

    it('marks only messages no session here can read as stale', async () => {
        const { A } = await established('sa', 'sb');
        // Ben writes on the established session; Ann's copy of it is then lost.
        await become('sb');
        const onOld = await ratchetEncrypt('sa', 'on the old session', { pq: true });
        const corrupt = { ...await ratchetEncrypt('sa', 'tampered', { pq: true }) };
        corrupt.ciphertext = corrupt.ciphertext.slice(0, -2) + (corrupt.ciphertext.endsWith('AA') ? 'BA' : 'AA');
        await become('sa');
        // An established session and a tampered message: an ordinary failure.
        await expect(open('sb', corrupt)).rejects.toSatisfy(err => err instanceof E2EDecryptError && !(err instanceof E2EStaleSessionError));
        // No session at all (keys replaced here): stale.
        parties.sa.ls = Object.fromEntries(Object.entries(parties.sa.ls).filter(([k]) => !k.startsWith('proxion_e2e_state_')));
        await become('sa');
        await expect(open('sb', onOld)).rejects.toBeInstanceOf(E2EStaleSessionError);
        // Only an unanswered start of our own: stale too.
        const start = await ratchetEncrypt('sb', 'a new start', { pq: true });
        expect(start.kem).toBeTruthy();
        await expect(open('sb', onOld)).rejects.toBeInstanceOf(E2EStaleSessionError);
        expect(A.pub).toBeTruthy();
    });
});
