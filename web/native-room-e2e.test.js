import { describe, it, expect } from 'vitest';
import { createNativeRoomE2e, NATIVE_ROOM_LOCKED } from './native-room-e2e.js';
import { createNativeRoomKeys, isRoomKeyControl } from './native-room-keys.js';
import { ed25519PubToDid } from './callsec.js';
import { kem1024KeyPair } from './pq-kem.js';
import { unwrapRoomKey, ROOM_E2E_PREFIX } from './room-e2e.js';

const ROOM = 'room-abc123';
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function memoryStorage() {
    const m = new Map();
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}

// The gateway: stores room messages and hands each to every other client as a
// "message" event. Member lists come back on request.
function gateway() {
    const clients = [], history = [];
    let members = [];
    return {
        clients, history, setMembers: list => { members = list; },
        async post(sender, content, messageId = crypto.randomUUID()) {
            const event = { type: 'message', source: 'room', thread_id: ROOM, from_webid: sender.did, content, message_id: messageId, timestamp: new Date(Date.now() + history.length).toISOString() };
            history.push(event);
            sender.outbox.push(event);
            return event;
        },
        async flush() {
            for (let round = 0; round < 10; round++) {
                const queued = clients.flatMap(c => c.outbox.splice(0).map(e => [c, e]));
                const asks = clients.flatMap(c => c.asks.splice(0).map(r => [c, r]));
                if (!queued.length && !asks.length) return;
                for (const [sender, event] of queued) for (const c of clients) if (c !== sender) c.seen.push(await c.glue.inbound(event));
                for (const [c] of asks) await c.glue.inbound({ type: 'room_members', room_id: ROOM, members: members.map(webid => ({ webid })) });
            }
        },
    };
}

async function client(gw) {
    const kp = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    const did = ed25519PubToDid(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
    const seed = crypto.getRandomValues(new Uint8Array(32)), xwing = kem1024KeyPair(seed);
    const c = { did, outbox: [], asks: [], seen: [], changed: [] };
    const keys = createNativeRoomKeys({
        getDevice: () => did, getSigner: () => ({ privKey: kp.privateKey, signerDid: did }),
        myXwingPub: async () => b64u(xwing.publicKey),
        openWrap: (wrap, ctx) => unwrapRoomKey(wrap, { ...ctx, xwingSecret: seed }),
        send: async (roomId, content) => { await gw.post(c, content); },
        storage: memoryStorage(),
    });
    c.glue = createNativeRoomE2e({ keys, getAccount: () => did, getDevice: () => did,
        requestMembers: roomId => c.asks.push(roomId), onKeysChanged: roomId => c.changed.push(roomId) });
    gw.clients.push(c);
    return c;
}

describe('native room e2e glue', () => {
    it('creates, hands keys to a joiner, seals and opens, and hides controls', async () => {
        const gw = gateway();
        const owner = await client(gw), bob = await client(gw);
        gw.setMembers([owner.did]);
        await owner.glue.inbound({ type: 'room_created', room_id: ROOM, e2e: true });
        await owner.glue.created(ROOM);
        gw.setMembers([owner.did, bob.did]);
        await bob.glue.inbound({ type: 'room_joined', room_id: ROOM, e2e: true });
        // Before the key arrives, Bob's send is refused instead of going out in plain text.
        await expect(bob.glue.seal(ROOM, crypto.randomUUID(), 'too early')).rejects.toThrow('room_key_unavailable');
        await gw.flush();
        expect(bob.changed).toContain(ROOM);
        expect(bob.seen.every(e => e === null)).toBe(true);

        const id = crypto.randomUUID();
        const sealed = await owner.glue.seal(ROOM, id, 'secret plans');
        expect(sealed.startsWith(ROOM_E2E_PREFIX)).toBe(true);
        const live = await bob.glue.inbound({ type: 'message', source: 'room', thread_id: ROOM, from_webid: owner.did, content: sealed, message_id: id });
        expect(live).toMatchObject({ content: 'secret plans', room_sealed: true });

        const history = await bob.glue.inbound({ type: 'local_history', thread_id: ROOM, messages: [...gw.history, { from_webid: owner.did, content: sealed, message_id: id, timestamp: 'z' }] });
        expect(history.messages.map(m => m.content)).toEqual(['secret plans']);

        const editId = id;
        const edit = await owner.glue.seal(ROOM, editId, 'revised plans', { edit: true });
        expect(await bob.glue.inbound({ type: 'message_edited', thread_id: ROOM, message_id: editId, from_webid: owner.did, new_content: edit }))
            .toMatchObject({ new_content: 'revised plans', room_sealed: true });
        // An edit cannot be replayed as a new message, nor a message as an edit.
        expect((await bob.glue.inbound({ type: 'message', source: 'room', thread_id: ROOM, from_webid: owner.did, content: edit, message_id: editId })).content).toBe(NATIVE_ROOM_LOCKED);
        expect((await bob.glue.inbound({ type: 'message_edited', thread_id: ROOM, message_id: id, from_webid: owner.did, new_content: sealed })).new_content).toBe(NATIVE_ROOM_LOCKED);

        const pins = await bob.glue.inbound({ type: 'pins', thread_id: 'room:' + ROOM, pins: [{ message_id: id, from_webid: owner.did, content: sealed }] });
        expect(pins.pins[0].content).toBe('secret plans');
        expect(gw.history.every(e => isRoomKeyControl(e.content))).toBe(true);
        expect(JSON.stringify(gw.history)).not.toContain('secret');
    });

    it('leaves plain rooms and other events alone', async () => {
        const gw = gateway();
        const a = await client(gw);
        await a.glue.inbound({ type: 'rooms', rooms: [{ id: 'plain', e2e: false, local: true }, { id: 'pod', e2e: true }] });
        expect(await a.glue.seal('plain', 'm1', 'hi')).toBe('hi');
        expect(await a.glue.seal('pod', 'm1', 'hi')).toBe('hi');
        const dm = { type: 'message', source: 'local_dm', thread_id: 'x', content: 'hello' };
        expect(await a.glue.inbound(dm)).toBe(dm);
        expect(a.glue.encrypted('plain')).toBe(false);
        await a.glue.inbound({ type: 'rooms', rooms: [{ id: 'sealed', e2e: true, local: true }] });
        expect(a.glue.encrypted('sealed')).toBe(true);
        await expect(a.glue.seal('sealed', 'm2', 'hi')).rejects.toThrow('room_key_unavailable');
    });

    it('rotates when the gateway reports a member gone', async () => {
        const gw = gateway();
        const owner = await client(gw), bob = await client(gw), carol = await client(gw);
        gw.setMembers([owner.did, bob.did, carol.did]);
        await owner.glue.created(ROOM);
        for (const c of [bob, carol]) await c.glue.inbound({ type: 'room_joined', room_id: ROOM, e2e: true });
        await gw.flush();
        gw.setMembers([owner.did, bob.did]);
        await owner.glue.inbound({ type: 'member_kicked', room_id: ROOM, webid: carol.did });
        await gw.flush();
        const id = crypto.randomUUID();
        const sealed = await owner.glue.seal(ROOM, id, 'after carol');
        const event = { type: 'message', source: 'room', thread_id: ROOM, from_webid: owner.did, content: sealed, message_id: id };
        expect((await bob.glue.inbound(event)).content).toBe('after carol');
        expect((await carol.glue.inbound(event)).content).toBe(NATIVE_ROOM_LOCKED);
    });
});
