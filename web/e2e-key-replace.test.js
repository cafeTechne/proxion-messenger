// "Replace my keys" on the E2E side (docs/KEY_BACKUP.md, "Replacing keys"): new
// keys at a higher epoch, old sessions dropped, the new keys published, a device
// with the old keys stopping, a fresh browser taking the published epoch, old
// room key wraps still opening, and a contact seeing the key change.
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

const WEBID = 'https://replace.example/profile/card#me';
const ROOT = 'https://replace.example/';
const PUB_URL = ROOT + 'proxion/identity/x25519-pub.json';
const PEER = 'https://peer.example/profile/card#me';
const PEER_ROOT = 'https://peer.example/';
const PEER_URL = PEER_ROOT + 'proxion/identity/x25519-pub.json';
const puts = [];
let publishedDoc = null, peerDoc = null, peerFails = false;
const json = (doc) => (doc ? { ok: true, status: 200, json: async () => doc } : { ok: false, status: 404, json: async () => null });
const session = {
    info: { isLoggedIn: true, webId: WEBID },
    fetch: vi.fn(async (url, opts = {}) => {
        if (opts.method === 'PUT' && url === PUB_URL) { puts.push(JSON.parse(opts.body)); publishedDoc = JSON.parse(opts.body); }
        if (!opts.method && url === PUB_URL) return json(publishedDoc);
        if (!opts.method && url === PEER_URL) {
            if (peerFails) throw new TypeError('Failed to fetch');
            return json(peerDoc);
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
    importRecoveredKeys, newAccountKeys, keyEpoch, keyEpochStatus, refreshKeyEpochStatus, mayPublishKeys, openRoomKeyWrap,
    saveDmSendJob, listDmSendJobs, cachePeerPub, markPeerVerified, isPeerVerified, cachedPeerPub, freshPeerKeyEpoch, onPeerKeyChanged,
    refreshPeerKeyIfStale, markPeerKeyStale, openSealedDrop, exportRetiredXwingSeeds, exportRecoverableKeys,
} from './e2e.js';
import { sealDrop } from './sealed-drop.js';
import { replaceEpoch } from './key-replace.js';
import { wrapRoomKey, createRoomEpochKey } from './room-e2e.js';
import { b64u } from './key-backup.js';

const sealerKey = new Uint8Array(32).fill(0x3c);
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
async function replaceKeys() {
    const epoch = replaceEpoch(publishedDoc, keyEpoch());
    await importRecoveredKeys(newAccountKeys(), { epoch });
    return epoch;
}

describe('replacing this browser\'s keys', () => {
    beforeEach(async () => {
        _resetForTesting();
        localStorage.clear();
        await clearDb('proxion-e2e-keys');
        puts.length = 0;
        publishedDoc = null; peerDoc = null; peerFails = false;
        session.fetch.mockClear();
    });

    it('makes new seeds of the backup shape', () => {
        const a = newAccountKeys(), b = newAccountKeys();
        expect(Object.keys(a).sort()).toEqual(['ed25519_seed', 'mldsa87_seed', 'x25519_priv', 'xwing_seed']);
        for (const v of Object.values(a)) expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(a.x25519_priv).not.toBe(b.x25519_priv);
    });

    it('publishes new keys one epoch above the published one and drops every session and queued send', async () => {
        const before = await boot();
        publishedDoc = { ...publishedDoc, epoch: 3 };   // another device restored earlier
        await saveRatchetState(PEER, { rootKey: [1, 2, 3], sendMsgNum: 4, skippedKeys: {} });
        await saveDmSendJob({ id: 'b'.repeat(64), peer: PEER, text: 'queued' });
        expect(await replaceKeys()).toBe(4);
        const after = await boot();
        expect(after.pub).not.toBe(before.pub);
        expect(after.xwing).not.toBe(before.xwing);
        expect(after.mldsa).not.toBe(before.mldsa);
        expect(keyEpoch()).toBe(4);
        expect(puts.at(-1)).toMatchObject({ version: 1, pub: after.pub, xwing_pub: after.xwing, epoch: 4 });
        expect(await loadRatchetState(PEER)).toBe(null);
        expect(await listDmSendJobs()).toEqual([]);
        expect(keyEpochStatus()).toEqual({ local: 4, published: 4, ahead: false, replaced: false });
    });

    it('stops a device that still holds the old keys from publishing', async () => {
        const old = await boot();
        // Another browser replaced the keys: another key, a higher epoch.
        publishedDoc = { version: 1, pub: rand(32), xwing_pub: rand(1665), epoch: 1 };
        expect(await refreshKeyEpochStatus()).toEqual({ local: 0, published: 1, ahead: true, replaced: true });
        expect(await mayPublishKeys()).toBe(false);
        puts.length = 0;
        expect((await boot()).pub).toBe(old.pub);   // a reload keeps the old keys and stays silent
        expect(puts).toEqual([]);
        expect(keyEpochStatus().replaced).toBe(true);
        // Replacing here again takes the account back with a higher epoch.
        expect(await replaceKeys()).toBe(2);
        const back = await boot();
        expect(puts.at(-1)).toMatchObject({ pub: back.pub, epoch: 2 });
    });

    it('lets a browser that makes its first keys now take the published epoch', async () => {
        publishedDoc = { version: 1, pub: rand(32), epoch: 3 };
        const mine = await boot();
        expect(keyEpoch()).toBe(3);
        expect(puts.at(-1)).toMatchObject({ pub: mine.pub, epoch: 3 });
        expect(keyEpochStatus().ahead).toBe(false);
    });

    it('still opens room key files wrapped to the keys it replaced', async () => {
        const first = await boot();
        const roomId = ROOT + 'rooms/r1/';
        const k0 = createRoomEpochKey(), k1 = createRoomEpochKey(), k2 = createRoomEpochKey();
        const w0 = await wrapRoomKey({ roomId, epoch: 0, key: k0, device: WEBID, xwingPub: first.xwing });
        await replaceKeys();
        const second = await boot();
        const w1 = await wrapRoomKey({ roomId, epoch: 1, key: k1, device: WEBID, xwingPub: second.xwing });
        expect(await openRoomKeyWrap(w0, { roomId, epoch: 0, device: WEBID })).toEqual(k0);
        await replaceKeys();
        const third = await boot();
        const w2 = await wrapRoomKey({ roomId, epoch: 2, key: k2, device: WEBID, xwingPub: third.xwing });
        expect(await openRoomKeyWrap(w2, { roomId, epoch: 2, device: WEBID })).toEqual(k2);
        expect(await openRoomKeyWrap(w1, { roomId, epoch: 1, device: WEBID })).toEqual(k1);
        expect(await openRoomKeyWrap(w0, { roomId, epoch: 0, device: WEBID })).toEqual(k0);
        // A wrap for someone else's key still does not open.
        const other = await wrapRoomKey({ roomId, epoch: 3, key: k2, device: WEBID, xwingPub: rand(1665) }).catch(() => null);
        if (other) expect(await openRoomKeyWrap(other, { roomId, epoch: 3, device: WEBID })).toBe(null);
    });

    it('shows a contact\'s new key at a higher epoch as a key change before giving its epoch', async () => {
        await boot();
        const oldPub = rand(32), newPub = rand(32);
        cachePeerPub(PEER, oldPub);
        expect(markPeerVerified(PEER)).toBe(true);
        const changed = [];
        const off = onPeerKeyChanged((peer) => changed.push(peer));
        try {
            // A restore: same key, higher epoch. No key change.
            peerDoc = { version: 1, pub: oldPub, epoch: 1 };
            expect(await freshPeerKeyEpoch(PEER, PEER_ROOT)).toBe(1);
            expect(isPeerVerified(PEER)).toBe(true);
            expect(changed).toEqual([]);
            // Replaced keys: the new key is a key change, then its epoch counts.
            peerDoc = { version: 1, pub: newPub, epoch: 2 };
            expect(await freshPeerKeyEpoch(PEER, PEER_ROOT)).toBe(2);
            expect(cachedPeerPub(PEER)).toBe(newPub);
            expect(isPeerVerified(PEER)).toBe(false);
            expect(changed).toEqual([PEER]);
            // Unreadable pod: no epoch.
            peerFails = true;
            expect(await freshPeerKeyEpoch(PEER, PEER_ROOT)).toBe(null);
        } finally { off(); }
    });

    it('reads a contact\'s key document again before a DM only when the last read is older than the window', async () => {
        await boot();
        const oldPub = rand(32), newPub = rand(32);
        peerDoc = { version: 1, pub: oldPub, epoch: 0 };
        const peerReads = () => session.fetch.mock.calls.filter(([url]) => url === PEER_URL);
        expect(await refreshPeerKeyIfStale(PEER, PEER_ROOT)).toBe(true);
        expect(peerReads().at(-1)[1]).toEqual({ cache: 'no-store' });
        expect(markPeerVerified(PEER)).toBe(true);
        // Inside the window: no read.
        expect(await refreshPeerKeyIfStale(PEER, PEER_ROOT)).toBe(false);
        expect(peerReads()).toHaveLength(1);
        // The contact replaced its keys; a failed delivery (or the window) brings a read.
        peerDoc = { version: 1, pub: newPub, xwing_pub: rand(1665), epoch: 1 };
        const changed = [];
        const off = onPeerKeyChanged((peer) => changed.push(peer));
        try {
            markPeerKeyStale(PEER);
            expect(await refreshPeerKeyIfStale(PEER, PEER_ROOT)).toBe(true);
            expect(cachedPeerPub(PEER)).toBe(newPub);
            expect(isPeerVerified(PEER)).toBe(false);
            expect(changed).toEqual([PEER]);
            expect(await refreshPeerKeyIfStale(PEER, PEER_ROOT, { maxAgeMs: 0 })).toBe(true);
            expect(changed).toEqual([PEER]);   // same key again: no second change
            // An unreachable pod keeps the cached key and does not hold the send up.
            peerFails = true;
            expect(await refreshPeerKeyIfStale(PEER, PEER_ROOT, { maxAgeMs: 0 })).toBe(false);
            expect(cachedPeerPub(PEER)).toBe(newPub);
        } finally { off(); }
    });

    it('reads a contact\'s key document through the desktop pod bridge with the same window', async () => {
        await boot();
        const newPub = rand(32);
        const bridged = [];
        const via = { ownRoot: 'https://pod.example/me/', current: () => true,
            fetch: async (url) => { bridged.push(url); return { ok: true, json: async () => ({ version: 1, pub: newPub, epoch: 1 }) }; } };
        const before = session.fetch.mock.calls.length;
        expect(await refreshPeerKeyIfStale(PEER, PEER_ROOT, { via })).toBe(true);
        expect(cachedPeerPub(PEER)).toBe(newPub);
        expect(await refreshPeerKeyIfStale(PEER, PEER_ROOT, { via })).toBe(false);
        expect(bridged).toEqual([PEER_URL]);
        markPeerKeyStale(PEER);
        expect(await refreshPeerKeyIfStale(PEER, PEER_ROOT, { via })).toBe(true);
        expect(bridged).toHaveLength(2);
        expect(session.fetch.mock.calls.length).toBe(before);
    });

    it('opens a call-inbox drop sealed to the X-Wing key it replaced', async () => {
        const first = await boot();
        const late = await sealDrop({ type: 'call_offer', n: 1 }, { to: WEBID, xwingPub: first.xwing });
        await replaceKeys();
        const second = await boot();
        expect(await openSealedDrop(late, WEBID)).toEqual({ type: 'call_offer', n: 1 });
        const current = await sealDrop({ type: 'call_offer', n: 2 }, { to: WEBID, xwingPub: second.xwing });
        expect(await openSealedDrop(current, WEBID)).toEqual({ type: 'call_offer', n: 2 });
        const stranger = await sealDrop({ type: 'call_offer', n: 3 }, { to: WEBID, xwingPub: rand(1665) }).catch(() => null);
        if (stranger) expect(await openSealedDrop(stranger, WEBID)).toBe(null);
    });

    it('exports the replaced X-Wing seeds for a key backup, and a restore keeps them', async () => {
        await boot();
        expect(await exportRetiredXwingSeeds()).toEqual([]);
        const roomId = ROOT + 'rooms/r2/';
        const k0 = createRoomEpochKey();
        const w0 = await wrapRoomKey({ roomId, epoch: 0, key: k0, device: WEBID, xwingPub: myXwingPubB64u() });
        const firstSeed = (await exportRecoverableKeys()).xwing_seed;
        await replaceKeys();
        await boot();
        const retired = await exportRetiredXwingSeeds();
        expect(retired).toEqual([firstSeed]);
        const backupKeys = await exportRecoverableKeys();
        // A fresh browser restores that backup: the old room key wrap still opens.
        localStorage.clear();
        await clearDb('proxion-e2e-keys');
        await boot();
        await importRecoveredKeys(backupKeys, { epoch: 5, retiredXwing: [...retired, 'not-a-seed'] });
        await boot();
        expect(await openRoomKeyWrap(w0, { roomId, epoch: 0, device: WEBID })).toEqual(k0);
        const kept = await exportRetiredXwingSeeds();
        expect(kept).toContain(firstSeed);
        expect(kept).not.toContain(backupKeys.xwing_seed);
        expect(kept.length).toBeLessThanOrEqual(8);
    });
});

