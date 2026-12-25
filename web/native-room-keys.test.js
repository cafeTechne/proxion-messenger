import { describe, it, expect } from 'vitest';
import { createNativeRoomKeys, isRoomKeyControl, KEYS_PREFIX, KEYREQ_PREFIX, NATIVE_ROOM_ROTATE_MS, MAX_ROOM_MESSAGE_BYTES } from './native-room-keys.js';
import { mldsa87KeyPair, mldsa87Sign } from './pq-sign.js';
import { ed25519PubToDid } from './callsec.js';
import { kem1024KeyPair } from './pq-kem.js';
import { unwrapRoomKey, ROOM_E2E_PREFIX } from './room-e2e.js';
import { issueDeviceCert } from './device-cert.js';
import { signRoomKeys } from './dmsig.js';

const ROOM = 'room-native-1';
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function memoryStorage() {
    const m = new Map();
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}

// A room as the gateway relays it: every message goes to every device in order.
function room() {
    const log = [], devices = [];
    return {
        log, devices,
        // The sending device's own echo arrives later over the socket; it is
        // never awaited inside its send, so it is left out here.
        async post(sender, content) {
            const msg = { content, from_webid: sender.account, message_id: crypto.randomUUID() };
            log.push(msg);
            for (const d of devices) if (d !== sender) await d.deliver(msg);
            return msg;
        },
    };
}

async function device(net, { account = null, members, cert = null, now = () => 1000, pq = null } = {}) {
    const kp = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    const did = ed25519PubToDid(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const xwing = kem1024KeyPair(seed);
    const me = { did, account: account || did };
    me.keys = createNativeRoomKeys({
        getDevice: () => did,
        getSigner: () => ({ privKey: kp.privateKey, signerDid: did }),
        getChain: () => (cert ? [cert(did)] : []),
        myXwingPub: async () => b64u(xwing.publicKey),
        openWrap: (wrap, ctx) => unwrapRoomKey(wrap, { ...ctx, xwingSecret: seed }),
        send: (roomId, content) => net.post(me, content),
        storage: memoryStorage(),
        now,
        getPqSigner: () => (pq ? { pub: b64u(pq.publicKey), sign: (bytes, ctx) => b64u(mldsa87Sign(pq.secretKey, bytes, new TextEncoder().encode(ctx))) } : null),
    });
    me.privKey = kp.privateKey;
    me.deliver = msg => me.keys.receive(ROOM, msg, { members: members() });
    net.devices.push(me);
    return me;
}

async function sendText(net, who, text) {
    const id = crypto.randomUUID();
    const content = await who.keys.seal(ROOM, id, who.account, text);
    const msg = { content, from_webid: who.account, message_id: id };
    net.log.push(msg);
    return msg;
}

describe('native room keys', () => {
    it('lets announced members read and keeps the gateway out', async () => {
        const net = room(); let members = [];
        const owner = await device(net, { members: () => members });
        const bob = await device(net, { members: () => members });
        members = [owner.account, bob.account];
        await owner.keys.create(ROOM);
        expect(net.log.every(m => isRoomKeyControl(m.content))).toBe(true);
        await bob.keys.announce(ROOM);
        expect(bob.keys.status(ROOM)).toMatchObject({ e2e: true, epoch: 0, ready: true });

        const sent = await sendText(net, owner, 'hello bob');
        expect(sent.content.startsWith(ROOM_E2E_PREFIX)).toBe(true);
        expect(JSON.stringify(net.log)).not.toContain('hello bob');
        expect(await bob.keys.open(ROOM, sent)).toEqual({ text: 'hello bob', encrypted: true });
        // Re-attributed to another sender, it does not open.
        expect(await bob.keys.open(ROOM, { ...sent, from_webid: bob.account })).toMatchObject({ locked: true });
        const reply = await sendText(net, bob, 'hi owner');
        expect(await owner.keys.open(ROOM, reply)).toEqual({ text: 'hi owner', encrypted: true });
    });

    it('ignores key requests from accounts outside the member list and forged key messages', async () => {
        const net = room(); let members = [];
        const owner = await device(net, { members: () => members });
        const intruder = await device(net, { members: () => members });
        members = [owner.account];
        await owner.keys.create(ROOM);
        await intruder.keys.announce(ROOM);
        expect(intruder.keys.status(ROOM).ready).toBe(false);
        // A keys message naming the owner but signed by anyone else is dropped.
        const forger = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
        const forgerDid = ed25519PubToDid(new Uint8Array(await crypto.subtle.exportKey('raw', forger.publicKey)));
        const real = JSON.parse(net.log.find(m => m.content.startsWith(KEYS_PREFIX)).content.slice(KEYS_PREFIX.length));
        const { proof, ...record } = real;
        expect(proof).toBeTruthy();
        const forged = { ...record, proof: await signRoomKeys(record, forger.privateKey, forgerDid) };
        const fresh = await device(room(), { members: () => members });
        await fresh.keys.receive(ROOM, { content: KEYS_PREFIX + JSON.stringify(forged), from_webid: owner.account }, { members });
        expect(fresh.keys.status(ROOM).e2e).toBe(false);
        // A genuine owner record relayed as if from someone else is dropped too.
        await fresh.keys.receive(ROOM, { content: KEYS_PREFIX + JSON.stringify(real), from_webid: intruder.account }, { members });
        expect(fresh.keys.status(ROOM).e2e).toBe(false);
        await fresh.keys.receive(ROOM, { content: KEYS_PREFIX + JSON.stringify(real), from_webid: owner.account }, { members });
        expect(fresh.keys.status(ROOM)).toMatchObject({ e2e: true, ready: false });
    });

    it('wraps to a linked device only with its account cert', async () => {
        const net = room(); let members = [];
        const owner = await device(net, { members: () => members });
        const bobPrimary = await device(net, { members: () => members });
        const linked = await device(net, { account: bobPrimary.account, members: () => members,
            cert: did => certs.get(did) });
        const certs = new Map([[linked.did, await issueDeviceCert(bobPrimary.privKey, bobPrimary.account, linked.did)]]);
        members = [owner.account, bobPrimary.account];
        await owner.keys.create(ROOM);
        await linked.keys.announce(ROOM);
        expect(linked.keys.status(ROOM).ready).toBe(true);
        certs.clear();
        const other = await device(net, { account: bobPrimary.account, members: () => members, cert: () => undefined });
        await other.keys.announce(ROOM);
        expect(other.keys.status(ROOM).ready).toBeFalsy();
    });

    it('rotates without a removed member, who keeps old messages only', async () => {
        const net = room(); let members = []; let t = 1000;
        const owner = await device(net, { members: () => members, now: () => t });
        const bob = await device(net, { members: () => members });
        const carol = await device(net, { members: () => members });
        members = [owner.account, bob.account, carol.account];
        await owner.keys.create(ROOM);
        await bob.keys.announce(ROOM); await carol.keys.announce(ROOM);
        const early = await sendText(net, owner, 'before');
        members = [owner.account, bob.account];
        expect(await owner.keys.sync(ROOM, members)).toEqual({ rotated: true, epoch: 1 });
        await bob.keys.announce(ROOM);
        const late = await sendText(net, owner, 'after');
        expect((await bob.keys.open(ROOM, late)).text).toBe('after');
        expect((await carol.keys.open(ROOM, early)).text).toBe('before');
        expect(await carol.keys.open(ROOM, late)).toMatchObject({ locked: true });
        expect(carol.keys.status(ROOM)).toMatchObject({ epoch: 1, ready: false });
        await expect(carol.keys.seal(ROOM, crypto.randomUUID(), carol.account, 'x')).rejects.toThrow('room_key_unavailable');
        // Weekly rotation without membership changes.
        expect(await owner.keys.sync(ROOM, members)).toEqual({ rotated: false });
        t += NATIVE_ROOM_ROTATE_MS;
        expect(await owner.keys.sync(ROOM, members)).toEqual({ rotated: true, epoch: 2 });
    });

    it('keeps post-quantum signed key messages under the gateway size limit', async () => {
        const net = room(); let members = [];
        const owner = await device(net, { members: () => members, pq: mldsa87KeyPair() });
        const many = [];
        for (let i = 0; i < 6; i++) many.push(await device(net, { members: () => members }));
        members = [owner.account, ...many.map(d => d.account)];
        await owner.keys.create(ROOM);
        for (const d of many) await d.keys.announce(ROOM);
        // Removing a member rotates: one new epoch wrapped to all six remaining devices.
        const removed = many.pop(); members = members.filter(a => a !== removed.account);
        const start = net.log.length;
        await owner.keys.sync(ROOM, members);
        const keys = net.log.slice(start).filter(m => m.content.startsWith(KEYS_PREFIX));
        expect(keys.length).toBeGreaterThan(1);
        for (const m of keys) {
            expect(new TextEncoder().encode(m.content).length).toBeLessThanOrEqual(MAX_ROOM_MESSAGE_BYTES);
            expect(JSON.parse(m.content.slice(KEYS_PREFIX.length)).pq_sig).toBeTruthy();
        }
        const sent = await sendText(net, owner, 'six devices');
        for (const d of many) expect((await d.keys.open(ROOM, sent)).text).toBe('six devices');
    });

    it('splits wraps across messages and gives shared history to a new member', async () => {
        const net = room(); let members = [];
        const owner = await device(net, { members: () => members });
        const many = [];
        for (let i = 0; i < 8; i++) many.push(await device(net, { members: () => members }));
        members = [owner.account, ...many.map(d => d.account)];
        await owner.keys.create(ROOM, { history: 'shared' });
        for (const d of many) await d.keys.announce(ROOM);
        await owner.keys.sync(ROOM, members.slice(0, 7));
        const before = net.log.filter(m => m.content.startsWith(KEYS_PREFIX)).length;
        await owner.keys.sync(ROOM, members.slice(0, 7));
        expect(net.log.filter(m => m.content.startsWith(KEYS_PREFIX)).length).toBe(before);
        // epoch 1 holds the owner and six members: two messages of at most five wraps.
        const epoch1 = net.log.filter(m => m.content.startsWith(KEYS_PREFIX)).map(m => JSON.parse(m.content.slice(KEYS_PREFIX.length))).filter(r => r.epoch === 1);
        expect(epoch1.length).toBe(2);
        expect(epoch1.every(r => Object.keys(r.wraps).length <= 5)).toBe(true);
        const late = await device(net, { members: () => members });
        members = [...members.slice(0, 7), late.account];
        const old = await sendText(net, owner, 'epoch one');
        await late.keys.announce(ROOM);
        expect((await late.keys.open(ROOM, old)).text).toBe('epoch one');
        expect(await late.keys.keyFor(ROOM, 0)).toBeTruthy();
        expect(net.log.some(m => m.content.startsWith(KEYREQ_PREFIX))).toBe(true);
    });
});
