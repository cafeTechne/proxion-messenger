import { describe, it, expect } from 'vitest';
import { createRoomKeyring, ROOM_KEY_ROTATE_MS } from './room-e2e-keys.js';
import { kem1024KeyPair } from './pq-kem.js';
import { unwrapRoomKey, ROOM_E2E_PREFIX } from './room-e2e.js';
import { createRecordSealer } from './applock-vault.js';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58encode(bytes) {
    let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
    const digits = [0];
    for (let i = zeros; i < bytes.length; i++) {
        let carry = bytes[i];
        for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
        while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    let s = ''; for (let k = 0; k < zeros; k++) s += '1';
    for (let q = digits.length - 1; q >= 0; q--) s += B58[digits[q]];
    return s;
}
function didFromPub(pub) {
    const mc = new Uint8Array(2 + pub.length); mc[0] = 0xed; mc[1] = 0x01; mc.set(pub, 2);
    return 'did:key:z' + b58encode(mc);
}
async function makeIdentity() {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    return { priv: kp.privateKey, did: didFromPub(rawPub) };
}

const container = 'https://pod.example/alice/proxion/rooms/room-1/';
const alice = 'https://pod.example/alice/profile/card#me', bob = 'https://pod.example/bob/profile/card#me', carol = 'https://pod.example/carol/profile/card#me';
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// A pod holding the room container, with strong ETags and conditional PUTs.
function podStore() {
    const files = new Map(); let version = 0;
    const fetch = async (url, options = {}) => {
        const file = files.get(url);
        if ((options.method || 'GET') === 'GET') {
            return file ? { ok: true, status: 200, text: async () => file.body, headers: { get: name => name === 'etag' ? file.etag : null } }
                : { ok: false, status: 404, text: async () => '', headers: { get: () => null } };
        }
        const headers = options.headers || {};
        if (headers['If-None-Match'] === '*' && file) return { ok: false, status: 412 };
        if (headers['If-Match'] && headers['If-Match'] !== file?.etag) return { ok: false, status: 412 };
        files.set(url, { body: options.body, etag: `"${++version}"` });
        return { ok: true, status: 201 };
    };
    return { files, fetch };
}

async function setup() {
    const pod = podStore(), signers = { [alice]: await makeIdentity(), [bob]: await makeIdentity(), [carol]: await makeIdentity() };
    const xwing = { [alice]: kem1024KeyPair(), [bob]: kem1024KeyPair(), [carol]: kem1024KeyPair() };
    const published = { [alice]: b64u(xwing[alice].publicKey), [bob]: b64u(xwing[bob].publicKey), [carol]: b64u(xwing[carol].publicKey) };
    let clock = Date.parse('2026-12-13T00:00:00Z');
    const keyring = (webId, options = {}) => {
        const storage = new Map();
        return createRoomKeyring({
            fetch: pod.fetch, getWebId: () => webId,
            getSigner: () => ({ privKey: signers[webId].priv, signerDid: signers[webId].did }),
            fetchPeerSigner: async root => ({ signer: signers[Object.keys(signers).find(id => id.startsWith(root))].did }),
            peerPodRoot: id => id.slice(0, id.indexOf('profile/')),
            peerXwing: async id => published[id] || null, myXwingPub: () => published[webId],
            openWrap: (wrap, binding) => unwrapRoomKey(wrap, { ...binding, xwingSecret: xwing[webId].secretKey }),
            storage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
            now: () => clock, ...options,
        });
    };
    return { pod, signers, xwing, published, keyring, tick: ms => { clock += ms; } };
}
const message = (id, from) => ({ message_id: id, from_webid: from });

describe('room keyring', () => {
    it('leaves a room without key files in plain text', async () => {
        const { keyring } = await setup(), bobRing = keyring(bob);
        expect(await bobRing.status(container, alice)).toEqual({ ok: true, e2e: false });
        expect(await bobRing.seal(container, alice, 'm1', 'hello')).toBe('hello');
        expect(await bobRing.open(container, alice, { content: 'hello', ...message('m1', bob) })).toEqual({ text: 'hello', encrypted: false });
    });

    it('lets members read each other once the owner turns encryption on, and keeps the pod blind', async () => {
        const { keyring, pod } = await setup(), owner = keyring(alice), member = keyring(bob), outsider = keyring(carol);
        expect(await owner.create(container, { members: [bob] })).toEqual({ ok: true, epoch: 0 });
        const content = await member.seal(container, alice, 'm1', 'meet at the usual place');
        expect(content.startsWith(ROOM_E2E_PREFIX)).toBe(true);
        for (const file of pod.files.values()) expect(file.body).not.toContain('usual place');
        expect(await owner.open(container, alice, { content, ...message('m1', bob) })).toEqual({ text: 'meet at the usual place', encrypted: true });
        expect(await outsider.open(container, alice, { content, ...message('m1', bob) })).toEqual({ text: null, encrypted: true, locked: true });
        expect(await owner.open(container, alice, { content, ...message('m1', carol) })).toMatchObject({ locked: true });
    });

    describe('when the owner replaces its keys', () => {
        const sharedStorage = () => {
            const map = new Map();
            return { map, listed: () => [...map.keys()].filter(k => k.startsWith('proxion_room_keys_resign')).length, getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key),
                get length() { return map.size; }, key: index => [...map.keys()][index] ?? null };
        };
        const replaceSigner = async signers => { const old = signers[alice]; signers[alice] = await makeIdentity(); return old; };

        it('signs the key files listed at replace time again, so members verify them against the new signer', async () => {
            const { keyring, signers, pod } = await setup(), storage = sharedStorage();
            const owner = keyring(alice, { storage });
            await owner.create(container, { members: [bob] });
            await owner.rotate(container, [bob]);
            const content = await keyring(bob).seal(container, alice, 'm1', 'before the new keys');
            expect(await owner.prepareResign([container])).toEqual({ ok: true, files: 3 });
            await replaceSigner(signers);
            expect(await owner.resignPending()).toEqual({ done: 3, left: 0 });
            expect(storage.listed()).toBe(0);
            for (const name of ['current', '0', '1']) expect(pod.files.get(container + 'keys/' + name + '.json').body).toContain(signers[alice].did);
            const member = keyring(bob);
            expect((await member.status(container, alice)).ok).toBe(true);
            expect(await member.open(container, alice, { content, ...message('m1', bob) })).toEqual({ text: 'before the new keys', encrypted: true });
        });

        it('keeps the list when the pod cannot take the files, and later signs only the unchanged ones', async () => {
            const { keyring, signers, pod } = await setup(), storage = sharedStorage();
            const owner = keyring(alice, { storage });
            await owner.create(container, { members: [bob] });
            await owner.prepareResign([container]);
            await replaceSigner(signers);
            const down = keyring(alice, { storage, fetch: async () => { throw Error('offline'); } });
            expect(await down.resignPending()).toEqual({ done: 0, left: 2 });
            expect(storage.listed()).toBe(1);
            const content = await keyring(bob).seal(container, alice, 'm1', 'x').catch(() => null);
            expect(content).toBeNull();   // a member cannot verify the old signer meanwhile
            // A later start: the listed files are byte-for-byte unchanged, so they still read, and are signed again.
            const later = keyring(alice, { storage });
            expect((await later.status(container, alice)).ok).toBe(true);
            expect(await later.resignPending()).toMatchObject({ left: 0 });
            expect(pod.files.get(container + 'keys/current.json').body).toContain(signers[alice].did);
            expect((await keyring(bob).status(container, alice)).ok).toBe(true);
        });

        it('rejects, and does not sign again, a listed file whose content changed since replace', async () => {
            const { keyring, signers, pod } = await setup(), storage = sharedStorage();
            const owner = keyring(alice, { storage });
            await owner.create(container, { members: [bob] });
            await owner.prepareResign([container]);
            // Someone holding the old signer rewrites the listed current.json before the pass runs.
            const old = await replaceSigner(signers);
            const thief = keyring(alice, { getSigner: () => ({ privKey: old.priv, signerDid: old.did }),
                fetchPeerSigner: async () => ({ signer: old.did }) });
            const other = container.replace('room-1', 'room-9'), pointer = container + 'keys/current.json';
            await thief.create(other, { members: [bob] });
            // Same ETag as listed (a pod host can keep one), different bytes.
            const listedEtag = pod.files.get(pointer).etag;
            pod.files.set(pointer, { body: pod.files.get(other + 'keys/current.json').body.replaceAll(other, container), etag: listedEtag });
            const later = keyring(alice, { storage });
            expect((await later.status(container, alice)).ok).toBe(false);
            const result = await later.resignPending();
            expect(result.done).toBe(1);   // only keys/0.json, which did not change
            expect(pod.files.get(pointer).etag).toBe(listedEtag);
            expect(pod.files.get(pointer).body).not.toContain(signers[alice].did);
            expect((await keyring(bob).status(container, alice)).ok).toBe(false);
        });

        it('rejects a key file planted after replace and signed by the old signer, and does not sign it again', async () => {
            const { keyring, signers, pod } = await setup(), storage = sharedStorage();
            const owner = keyring(alice, { storage });
            await owner.create(container, { members: [bob] });
            await owner.prepareResign([container]);
            const old = await replaceSigner(signers);
            expect(await owner.resignPending()).toEqual({ done: 2, left: 0 });
            // A thief with the old signer seed and Append on keys/ plants a new epoch.
            const thief = keyring(alice, { getSigner: () => ({ privKey: old.priv, signerDid: old.did }),
                fetchPeerSigner: async () => ({ signer: old.did }) });
            const other = container.replace('room-1', 'room-9');
            await thief.create(other, { members: [bob] });
            const planted = pod.files.get(other + 'keys/current.json').body.replaceAll(other, container);
            pod.files.set(container + 'keys/current.json', { body: planted, etag: '"planted"' });
            const before = pod.files.get(container + 'keys/current.json');
            const ring = keyring(alice, { storage });
            expect((await ring.status(container, alice)).ok).toBe(false);
            expect((await keyring(bob).status(container, alice)).ok).toBe(false);
            expect(await ring.resignPending()).toEqual({ done: 0, left: 0 });
            await new Promise(r => setTimeout(r, 20));
            expect(pod.files.get(container + 'keys/current.json')).toBe(before);
        });

        it('keeps the list sealed under the app lock, across a change of lock key', async () => {
            const { keyring, signers, pod } = await setup(), storage = sharedStorage();
            const first = await createRecordSealer(crypto.getRandomValues(new Uint8Array(32)));
            const second = await createRecordSealer(crypto.getRandomValues(new Uint8Array(32)));
            const owner = keyring(alice, { storage });
            owner.setSealer(first);
            await owner.create(container, { members: [bob] });
            await owner.prepareResign([container]);
            const raw = [...storage.map].find(([k]) => k.startsWith('proxion_room_keys_resign_s:'))[1];
            expect(raw).not.toContain(container);
            await owner.reseal(first, second);
            expect(storage.listed()).toBe(1);
            await replaceSigner(signers);
            const later = keyring(alice, { storage });
            later.setSealer(second);
            expect(await later.resignPending()).toEqual({ done: 2, left: 0 });
            expect(pod.files.get(container + 'keys/current.json').body).toContain(signers[alice].did);
        });

        it('lists nothing and asks to wait when a key file cannot be read', async () => {
            const { keyring } = await setup(), storage = sharedStorage();
            await keyring(alice).create(container, { members: [bob] });
            const down = keyring(alice, { storage, fetch: async () => { throw Error('offline'); } });
            expect(await down.prepareResign([container])).toMatchObject({ ok: false, reason: 'unavailable' });
            expect(storage.listed()).toBe(0);
        });
    });

    it('refuses key files not signed by the owner, and never falls back to plain text once encrypted', async () => {
        const { keyring, pod, signers } = await setup(), owner = keyring(alice), member = keyring(bob);
        await owner.create(container, { members: [bob] });
        expect((await member.status(container, alice)).e2e).toBe(true);
        // Bob signs a key file of his own and puts it where the owner's should be.
        const forger = keyring(bob, { getWebId: () => alice, getSigner: () => ({ privKey: signers[bob].priv, signerDid: signers[bob].did }) });
        const pointer = container + 'keys/current.json';
        const real = pod.files.get(pointer), realEpoch = pod.files.get(container + 'keys/0.json');
        pod.files.delete(pointer); pod.files.delete(container + 'keys/0.json');
        expect(await forger.create(container, { members: [bob] })).toEqual({ ok: true, epoch: 0 });
        pod.files.set(container + 'keys/0.json', realEpoch);
        const fresh = keyring(bob);
        expect((await fresh.status(container, alice)).ok).toBe(false);
        // The pod host deletes the keys: a member who saw encryption refuses to send in clear.
        pod.files.delete(pointer);
        expect(await member.status(container, alice)).toMatchObject({ ok: false, e2e: true, reason: 'keys_missing' });
        await expect(member.seal(container, alice, 'm2', 'secret')).rejects.toThrow('room_key_unavailable');
        pod.files.set(pointer, real);
        expect((await member.status(container, alice)).ok).toBe(true);
    });

    it('rotates so a removed member cannot read later messages, while kept members can', async () => {
        const { keyring } = await setup(), owner = keyring(alice), bobRing = keyring(bob), carolRing = keyring(carol);
        await owner.create(container, { members: [bob, carol] });
        const before = await bobRing.seal(container, alice, 'm1', 'before');
        expect(await owner.rotate(container, [bob])).toEqual({ ok: true, epoch: 1 });
        const after = await bobRing.seal(container, alice, 'm2', 'after');
        expect((await carolRing.open(container, alice, { content: before, ...message('m1', bob) })).text).toBe('before');
        expect(await carolRing.open(container, alice, { content: after, ...message('m2', bob) })).toMatchObject({ locked: true });
        expect((await owner.open(container, alice, { content: after, ...message('m2', bob) })).text).toBe('after');
        await expect(carolRing.seal(container, alice, 'm3', 'still here?')).rejects.toThrow('room_key_unavailable');
    });

    it('rotates on sync when someone holding the key is no longer a member', async () => {
        const { keyring } = await setup(), owner = keyring(alice), carolRing = keyring(carol);
        await owner.create(container, { members: [bob, carol] });
        expect(await owner.sync(container, [bob, carol])).toMatchObject({ ok: true, epoch: 0, updated: 0 });
        expect(await owner.sync(container, [bob])).toEqual({ ok: true, epoch: 1 });
        const later = await keyring(bob).seal(container, alice, 'm9', 'after carol left');
        expect(await carolRing.open(container, alice, { content: later, ...message('m9', bob) })).toMatchObject({ locked: true });
    });

    it('gives a new member only the current key, or every earlier key with shared history', async () => {
        for (const history of ['from_join', 'shared']) {
            const { keyring } = await setup(), owner = keyring(alice), bobRing = keyring(bob), carolRing = keyring(carol);
            await owner.create(container, { history, members: [bob] });
            const old = await bobRing.seal(container, alice, 'm1', 'old news');
            await owner.rotate(container, [bob]);
            const recent = await bobRing.seal(container, alice, 'm2', 'recent');
            expect(await owner.sync(container, [bob, carol])).toMatchObject({ ok: true, epoch: 1 });
            expect((await carolRing.open(container, alice, { content: recent, ...message('m2', bob) })).text).toBe('recent');
            const early = await carolRing.open(container, alice, { content: old, ...message('m1', bob) });
            expect(early.text).toBe(history === 'shared' ? 'old news' : null);
            expect(await owner.sync(container, [bob, carol])).toMatchObject({ ok: true, updated: 0 });
        }
    });

    it('re-wraps for a member whose key changed, and rotates a week after the last key', async () => {
        const { keyring, published, xwing, tick } = await setup(), owner = keyring(alice);
        await owner.create(container, { members: [bob] });
        // Bob moves to a new device with a new X-Wing key.
        xwing[bob] = kem1024KeyPair(); published[bob] = b64u(xwing[bob].publicKey);
        expect(await keyring(bob).seal(container, alice, 'm1', 'x').catch(error => error.message)).toBe('room_key_unavailable');
        expect(await owner.sync(container, [bob])).toMatchObject({ ok: true, updated: 1 });
        expect((await keyring(bob).seal(container, alice, 'm1', 'x')).startsWith(ROOM_E2E_PREFIX)).toBe(true);
        tick(ROOM_KEY_ROTATE_MS + 1);
        expect(await owner.sync(container, [bob])).toEqual({ ok: true, epoch: 1 });
    });
});

describe('a host that started over with new keys', () => {
    it('gets a new epoch for the room, from the published device only', async () => {
        const { keyring, signers } = await setup(), before = keyring(alice);
        await before.create(container, { members: [bob] });
        const old = await before.seal(container, alice, 'm1', 'before');
        const oldSigner = signers[alice];
        signers[alice] = await makeIdentity();
        // A device still holding the replaced keys changes nothing.
        const stale = keyring(alice, { getSigner: () => ({ privKey: oldSigner.priv, signerDid: oldSigner.did }) });
        expect(await stale.sync(container, [bob])).toMatchObject({ ok: false, reason: 'invalid_keys' });

        const after = keyring(alice), member = keyring(bob);
        expect(await member.status(container, alice)).toMatchObject({ ok: false });
        expect(await after.sync(container, [bob])).toMatchObject({ ok: true, epoch: 1 });
        const fresh = await member.seal(container, alice, 'm2', 'after');
        expect(await after.open(container, alice, { content: fresh, ...message('m2', bob) })).toEqual({ text: 'after', encrypted: true });
        expect(await member.open(container, alice, { content: old, ...message('m1', alice) })).toMatchObject({ locked: true });
    });
});
