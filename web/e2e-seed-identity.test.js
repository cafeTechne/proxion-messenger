// Seed-held classical keys: with App Lock open, the X25519 DM key, the AES state
// key and the Ed25519 identity are stored as seeds sealed under the App Lock key.
// A non-extractable key from before is replaced once: the published
// x25519-pub.json changes exactly once, sessions and post-quantum keys survive.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createAuthContextTracker } from './auth-context.js';
import { createRecordSealer } from './applock-vault.js';

function makeLS() {
    const m = new Map();
    return {
        map: m,
        getItem: k => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => { m.set(k, String(v)); },
        removeItem: k => { m.delete(k); },
        clear: () => m.clear(),
        key: i => Array.from(m.keys())[i] ?? null,
        get length() { return m.size; },
    };
}
globalThis.localStorage = makeLS();

const WEBID = 'https://seed.example/profile/card#me';
const ROOT = 'https://seed.example/';
const published = [];
const session = {
    info: { isLoggedIn: true, webId: WEBID },
    fetch: vi.fn(async (url, opts = {}) => {
        if (opts.method === 'PUT' && url === ROOT + 'proxion/identity/x25519-pub.json') published.push(JSON.parse(opts.body).pub);
        return { ok: true, status: 200, text: async () => '', json: async () => ({}) };
    }),
};
const tracker = createAuthContextTracker(() => session.info);
vi.mock('./auth.js', () => ({
    authContext: () => tracker.current(),
    get solidSession() { return session; },
    podStorageRoot: () => ROOT,
}));
vi.mock('./pod.js', () => ({ podPublishIdentityAcl: async () => true }));

import {
    initE2E, _resetForTesting, e2eSetSealer, myX25519PubB64u, myXwingPubB64u, saveRatchetState, loadRatchetState,
    exportRecoverableKeys, KEY_ROTATION_NOTICE,
} from './e2e.js';
import { loadDeviceIdentity, exportIdentitySeed } from './seed-keys.js';

const KEY_ID = 'self::' + WEBID;
const sealerKey = new Uint8Array(32).fill(0x33);

function idb(dbName, storeName, op, ...args) {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = e => { const db = e.target.result; if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName); };
        req.onsuccess = e => {
            const db = e.target.result;
            const tx = db.transaction(storeName, op === 'get' ? 'readonly' : 'readwrite');
            const r = tx.objectStore(storeName)[op](...args);
            tx.oncomplete = () => { db.close(); resolve(r.result); };
            tx.onerror = () => { db.close(); reject(tx.error); };
        };
        req.onerror = () => reject(req.error);
    });
}
const settle = () => new Promise(r => setTimeout(r, 20));
async function boot(sealer) {
    _resetForTesting();
    e2eSetSealer(sealer, { required: !!sealer });
    await initE2E();
    await settle();   // the pod publish runs after init
    return myX25519PubB64u();
}

describe('seed-held E2E identity', () => {
    beforeEach(async () => {
        _resetForTesting();
        localStorage.clear();
        published.length = 0;
        await idb('proxion-e2e-keys', 'keys', 'clear');
    });

    it('stores a new identity as sealed seeds and reopens the same key after reload', async () => {
        const sealer = await createRecordSealer(sealerKey);
        const pub = await boot(sealer);
        const rec = await idb('proxion-e2e-keys', 'keys', 'get', KEY_ID);
        expect(rec.v).toBe(3);
        expect(Object.keys(rec).sort()).toEqual(['sealed', 'v']);
        expect(JSON.stringify(rec)).not.toContain(pub);
        expect(await boot(await createRecordSealer(sealerKey))).toBe(pub);
        const keys = await exportRecoverableKeys();
        expect(keys.x25519_priv).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(keys.xwing_seed).toBeTruthy();
        expect(keys.mldsa87_seed).toBeTruthy();
        // Locked: the identity is not opened, and no other key is made.
        _resetForTesting();
        e2eSetSealer(null, { required: true });
        await initE2E();
        expect(myX25519PubB64u()).toBe(null);
        expect((await idb('proxion-e2e-keys', 'keys', 'get', KEY_ID)).sealed).toBe(rec.sealed);
    });

    it('replaces a non-extractable identity once, keeping sessions and post-quantum keys', async () => {
        // Before App Lock: a non-extractable record and a session.
        const oldPub = await boot(null);
        const oldXwing = myXwingPubB64u();
        expect((await idb('proxion-e2e-keys', 'keys', 'get', KEY_ID)).x25519Priv).toBeTruthy();
        await saveRatchetState('did:key:zPeer', { rootKey: [1, 2, 3], sendMsgNum: 4, skippedKeys: {} });

        const sealer = await createRecordSealer(sealerKey);
        const newPub = await boot(sealer);
        expect(newPub).not.toBe(oldPub);
        expect(myXwingPubB64u()).toBe(oldXwing);
        expect((await loadRatchetState('did:key:zPeer')).sendMsgNum).toBe(4);
        expect(localStorage.getItem(KEY_ROTATION_NOTICE)).toBe('1');
        const rec = await idb('proxion-e2e-keys', 'keys', 'get', KEY_ID);
        expect(rec.v).toBe(3);
        expect(rec.x25519Priv).toBeUndefined();

        // Later starts open the same key and do not rotate again.
        localStorage.removeItem(KEY_ROTATION_NOTICE);
        expect(await boot(await createRecordSealer(sealerKey))).toBe(newPub);
        expect(await boot(await createRecordSealer(sealerKey))).toBe(newPub);
        expect(localStorage.getItem(KEY_ROTATION_NOTICE)).toBe(null);
        expect(myXwingPubB64u()).toBe(oldXwing);

        // What peers read from the pod changed exactly once.
        const changes = published.filter((p, i) => i > 0 && p !== published[i - 1]).length;
        expect(new Set(published)).toEqual(new Set([oldPub, newPub]));
        expect(changes).toBe(1);
    });
});

describe('seed-held Ed25519 device identity', () => {
    const didFromPub = bytes => 'did:key:test-' + Array.from(bytes.slice(0, 6), b => b.toString(16).padStart(2, '0')).join('');
    beforeEach(async () => { await idb('proxion-identity', 'keys', 'clear'); });

    it('creates a sealed seed record and reopens it', async () => {
        const sealer = await createRecordSealer(sealerKey);
        const a = await loadDeviceIdentity({ sealer, didFromPub });
        expect(a.legacy).toBe(false);
        const rec = await idb('proxion-identity', 'keys', 'get', 'identity');
        expect(Object.keys(rec).sort()).toEqual(['sealed', 'v']);
        expect(JSON.stringify(rec)).not.toContain(a.did);
        const b = await loadDeviceIdentity({ sealer: await createRecordSealer(sealerKey), didFromPub });
        expect(b.did).toBe(a.did);
        const sig = await crypto.subtle.sign('Ed25519', b.privKey, new Uint8Array([1]));
        expect(await crypto.subtle.verify('Ed25519', a.pubKey, sig, new Uint8Array([1]))).toBe(true);
        expect((await exportIdentitySeed({ sealer })).length).toBe(32);
        await expect(loadDeviceIdentity({ sealer: null, didFromPub })).rejects.toThrow(/locked/);
    });

    it('keeps a legacy key where its DID is the account, and replaces it once where it only signs', async () => {
        const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
        await idb('proxion-identity', 'keys', 'put', { privateKey: kp.privateKey, publicKey: kp.publicKey, did: 'did:key:legacy' }, 'identity');
        const sealer = await createRecordSealer(sealerKey);
        const kept = await loadDeviceIdentity({ sealer, didFromPub, rotateLegacy: false });
        expect(kept).toMatchObject({ did: 'did:key:legacy', legacy: true, rotated: false });

        const first = await loadDeviceIdentity({ sealer, didFromPub, rotateLegacy: true });
        expect(first.rotated).toBe(true);
        expect(first.did).not.toBe('did:key:legacy');
        const again = await loadDeviceIdentity({ sealer, didFromPub, rotateLegacy: true });
        expect(again).toMatchObject({ did: first.did, rotated: false });
    });

    it('keeps the DID of an old extractable localStorage key by sealing its seed', async () => {
        const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
        const priv = JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey));
        const pubBytes = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
        const id = await loadDeviceIdentity({ sealer: await createRecordSealer(sealerKey), didFromPub, legacyJwk: { priv } });
        expect(id).toMatchObject({ did: didFromPub(pubBytes), rotated: false });
    });
});
