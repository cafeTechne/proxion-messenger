// Key backup restore on the E2E side (docs/KEY_BACKUP.md, restore rules): the
// restored seeds give the same public keys, old sessions and send jobs are
// dropped, the epoch is published, peers and verification marks come back, and
// a browser whose keys were restored elsewhere stops publishing.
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

const WEBID = 'https://restore.example/profile/card#me';
const ROOT = 'https://restore.example/';
const PUB_URL = ROOT + 'proxion/identity/x25519-pub.json';
const puts = [];
let publishedDoc = null;
let getFails = false;
const session = {
    info: { isLoggedIn: true, webId: WEBID },
    fetch: vi.fn(async (url, opts = {}) => {
        if (getFails && !opts.method && url === PUB_URL) throw new TypeError('Failed to fetch');
        if (opts.method === 'PUT' && url === PUB_URL) { puts.push(JSON.parse(opts.body)); publishedDoc = JSON.parse(opts.body); }
        if (!opts.method && url === PUB_URL) {
            return publishedDoc ? { ok: true, status: 200, json: async () => publishedDoc } : { ok: false, status: 404, json: async () => null };
        }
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
    initE2E, _resetForTesting, e2eSetSealer, myX25519PubB64u, myXwingPubB64u, myPqSignerPubB64u, saveRatchetState, loadRatchetState,
    exportRecoverableKeys, importRecoveredKeys, importPeerKeys, hasLocalAccountKeys, keyEpoch, keyEpochStatus,
    refreshKeyEpochStatus, mayPublishKeys, onKeyEpochStatus,
    isPeerVerified, cachedPeerPub, peerXwingPub, cachePeerPub, saveDmSendJob, listDmSendJobs,
} from './e2e.js';
import { b64u } from './key-backup.js';

const sealerKey = new Uint8Array(32).fill(0x5a);
const rand = (n) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const settle = () => new Promise(r => setTimeout(r, 20));

function clearDb(name) {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = e => { const db = e.target.result; if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys'); };
        req.onsuccess = e => {
            const db = e.target.result, tx = db.transaction('keys', 'readwrite');
            tx.objectStore('keys').clear();
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => { db.close(); reject(tx.error); };
        };
        req.onerror = () => reject(req.error);
    });
}
async function boot() {
    _resetForTesting();
    e2eSetSealer(await createRecordSealer(sealerKey), { required: true });
    await initE2E();
    await settle();   // the pod publish runs after init
    return { pub: myX25519PubB64u(), xwing: myXwingPubB64u(), mldsa: myPqSignerPubB64u() };
}
async function wipe() {
    _resetForTesting();
    localStorage.clear();
    await clearDb('proxion-e2e-keys');
}

describe('restoring E2E keys from a backup', () => {
    beforeEach(async () => {
        await wipe();
        puts.length = 0;
        publishedDoc = null;
        getFails = false;
    });

    it('gives the same public keys on a wiped browser, publishes a higher epoch and starts no old session', async () => {
        const before = await boot();
        expect(keyEpoch()).toBe(0);
        expect(puts.at(-1)).toMatchObject({ version: 1, pub: before.pub, xwing_pub: before.xwing, epoch: 0 });
        await saveRatchetState('https://peer.example/card#me', { rootKey: [1, 2, 3], sendMsgNum: 4, skippedKeys: {} });
        const keys = await exportRecoverableKeys();

        await wipe();
        e2eSetSealer(await createRecordSealer(sealerKey), { required: true });
        expect(await hasLocalAccountKeys()).toBe(false);
        await importRecoveredKeys(keys, { epoch: 1 });
        expect(await hasLocalAccountKeys()).toBe(true);
        const after = await boot();
        expect(after).toEqual(before);
        expect(keyEpoch()).toBe(1);
        expect(puts.at(-1)).toMatchObject({ pub: before.pub, xwing_pub: before.xwing, epoch: 1 });
        expect(await loadRatchetState('https://peer.example/card#me')).toBe(null);
        expect(keyEpochStatus()).toEqual({ local: 1, published: 1, ahead: false, replaced: false });
    });

    it('drops this account\'s sessions and send jobs when restoring over existing keys', async () => {
        const before = await boot();
        const keys = await exportRecoverableKeys();
        await saveRatchetState('https://peer.example/card#me', { rootKey: [9], sendMsgNum: 2, skippedKeys: {} });
        await saveDmSendJob({ id: 'a'.repeat(64), peer: 'https://peer.example/card#me', text: 'queued' });
        expect((await listDmSendJobs()).length).toBe(1);
        const stateKeys = () => Array.from(localStorage.map.keys()).filter(k => k.startsWith('proxion_e2e_state_') || k.startsWith('proxion_e2e_send_job_'));
        expect(stateKeys().length).toBe(2);

        await importRecoveredKeys(keys, { epoch: 3 });
        expect(stateKeys()).toEqual([]);
        expect(myX25519PubB64u()).toBe(null);   // nothing stays loaded
        const after = await boot();
        expect(after.pub).toBe(before.pub);
        expect(await loadRatchetState('https://peer.example/card#me')).toBe(null);
        expect(await listDmSendJobs()).toEqual([]);
        expect(keyEpoch()).toBe(3);
    });

    it('refuses malformed keys and a bad epoch, and needs App Lock open', async () => {
        await boot();
        const keys = await exportRecoverableKeys();
        await expect(importRecoveredKeys({ ...keys, xwing_seed: rand(31) }, { epoch: 1 })).rejects.toThrow(/Bad restored keys/);
        await expect(importRecoveredKeys(keys, { epoch: -1 })).rejects.toThrow(/epoch/);
        e2eSetSealer(null, { required: true });
        await expect(importRecoveredKeys(keys, { epoch: 1 })).rejects.toThrow(/locked/);
    });

    it('restores peer keys and verification marks, keeping a newer cached key', async () => {
        await boot();
        const known = 'https://known.example/card#me';
        const knownPub = rand(32);
        cachePeerPub(known, knownPub);
        const peers = {
            'https://bob.example/card#me': { x25519: rand(32), xwing: rand(1665), verified: true },
            'https://carol.example/card#me': { x25519: rand(32), verified: false },
            [known]: { x25519: rand(32), verified: true },
            'bad::scope': { x25519: rand(32), verified: true },
            'https://short.example/card#me': { x25519: rand(31), verified: true },
        };
        expect(importPeerKeys(peers)).toBe(2);
        expect(cachedPeerPub('https://bob.example/card#me')).toBe(peers['https://bob.example/card#me'].x25519);
        expect(isPeerVerified('https://bob.example/card#me')).toBe(true);
        expect(peerXwingPub('https://bob.example/card#me')).toBe(peers['https://bob.example/card#me'].xwing);
        expect(isPeerVerified('https://carol.example/card#me')).toBe(false);
        expect(cachedPeerPub('https://carol.example/card#me')).toBe(peers['https://carol.example/card#me'].x25519);
        expect(cachedPeerPub(known)).toBe(knownPub);
        expect(isPeerVerified(known)).toBe(false);
        expect(cachedPeerPub('https://short.example/card#me')).toBe(null);
        expect(Array.from(localStorage.map.keys()).some(k => k.includes('bad::scope'))).toBe(false);
    });

    it('stops publishing when another device restored the same keys with a higher epoch', async () => {
        const mine = await boot();
        publishedDoc = { version: 1, pub: mine.pub, xwing_pub: mine.xwing, epoch: 4 };
        puts.length = 0;
        await boot();
        expect(puts).toEqual([]);
        expect(publishedDoc.epoch).toBe(4);
        expect(keyEpochStatus()).toEqual({ local: 0, published: 4, ahead: true, replaced: false });
        // Someone else's key at the same epoch (a fresh start elsewhere) is not ahead.
        publishedDoc = { version: 1, pub: rand(32), epoch: 0 };
        await boot();
        expect(puts.at(-1)).toMatchObject({ pub: mine.pub, epoch: 0 });
        expect(keyEpochStatus().ahead).toBe(false);
    });

    const pubGets = () => session.fetch.mock.calls.filter(([url, opts = {}]) => url === PUB_URL && !opts.method).length;

    it('reads the published epoch again while running, with one GET and no writes', async () => {
        const mine = await boot();
        const seen = [];
        const off = onKeyEpochStatus(status => seen.push(status.ahead));
        try {
            puts.length = 0;
            const before = pubGets();
            expect(await refreshKeyEpochStatus()).toEqual({ local: 0, published: 0, ahead: false, replaced: false });
            expect(seen).toEqual([]);
            // Another device restores the same keys.
            publishedDoc = { version: 1, pub: mine.pub, xwing_pub: mine.xwing, epoch: 2 };
            expect(await refreshKeyEpochStatus()).toEqual({ local: 0, published: 2, ahead: true, replaced: false });
            expect(seen).toEqual([true]);
            expect(pubGets() - before).toBe(2);
            expect(puts).toEqual([]);
            // A failed read keeps what is known: still behind.
            getFails = true;
            expect((await refreshKeyEpochStatus()).ahead).toBe(true);
            expect(await mayPublishKeys()).toBe(false);
            getFails = false;
            // Someone else's key published at an epoch not above ours: publishing is allowed again.
            publishedDoc = { version: 1, pub: rand(32), epoch: 0 };
            expect((await refreshKeyEpochStatus()).ahead).toBe(false);
            expect(seen).toEqual([true, false]);
            expect(await mayPublishKeys()).toBe(true);
            expect(puts).toEqual([]);
        } finally { off(); }
    });

    it('lets key documents be written only when the published epoch is not ahead', async () => {
        const mine = await boot();
        expect(await mayPublishKeys()).toBe(true);
        publishedDoc = { version: 1, pub: mine.pub, xwing_pub: mine.xwing, epoch: 5 };
        // A read under way is joined, not repeated.
        const before = pubGets();
        const [status, may] = await Promise.all([refreshKeyEpochStatus(), mayPublishKeys()]);
        expect(status.ahead).toBe(true);
        expect(may).toBe(false);
        expect(pubGets() - before).toBe(1);
        // A reload (App Lock unlock, sign-in) does not publish either.
        puts.length = 0;
        await boot();
        expect(puts).toEqual([]);
        expect(await mayPublishKeys()).toBe(false);
        // The document was deleted: nothing published is ahead, publishing resumes.
        publishedDoc = null;
        expect((await refreshKeyEpochStatus()).published).toBe(null);
        expect(await mayPublishKeys()).toBe(true);
    });

    it('reads before the first write when nothing is known yet', async () => {
        const mine = await boot();
        publishedDoc = { version: 1, pub: mine.pub, xwing_pub: mine.xwing, epoch: 1 };
        _resetForTesting();
        e2eSetSealer(await createRecordSealer(sealerKey), { required: true });
        puts.length = 0;
        const init = initE2E();
        expect(await mayPublishKeys()).toBe(false);   // waits for the keys, then reads
        await init;
        await settle();
        expect(puts).toEqual([]);
    });
});
