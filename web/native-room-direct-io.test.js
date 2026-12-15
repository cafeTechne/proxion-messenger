import { describe, expect, it } from 'vitest';
import { createRoomDirectFiles } from './room-direct-files.js';
import { createNativeRoomDirectFileIo } from './native-room-direct-io.js';
import { decodeRoomDirectFileControl } from './room-direct-file.js';
import { now, uuid, makeActor, createLinkedRtcWorld } from './scripts/direct-file-fixtures.mjs';

const ROOM = 'native-room-1';
const settle = async (check, tries = 60) => { for (let i = 0; i < tries && !check(); i++) await new Promise(r => setTimeout(r, 5)); };

// A gateway stand-in: room messages carry the sender it authenticated, and a
// control reaches only the addressed device, stamped with the sending device.
function createWorld() {
    const world = { members: [], messages: [], nodes: new Map(), sent: [] };
    world.node = (actor, PC, { commitInlineFile = null, account = actor.signerDid } = {}) => {
        let seq = 0;
        const io = createNativeRoomDirectFileIo({
            getSession: () => ({ ready: true, id: 'sess-' + actor.name, webId: account }),
            getSigner: () => ({ privKey: actor.privKey, signerDid: actor.signerDid }),
            readMembers: async () => [...world.members],
            publishOffer: async (roomId, content) => {
                world.messages.push({ room_id: roomId, from_webid: account, content });
                return true;
            },
            sendControl: async frame => {
                world.sent.push(frame);
                const target = world.nodes.get(frame.to_device_id);
                if (!target || target.account !== frame.to_webid || !world.members.includes(account)) return false;
                queueMicrotask(() => target.io.receiveControl({ type: 'room_direct_control', room_id: frame.room_id,
                    from_webid: account, from_device_id: actor.signerDid, control: frame.control, proof: frame.proof }).catch(() => {}));
                return true;
            },
            now: () => now,
        });
        const controller = createRoomDirectFiles({
            getSelf: io.getSelf, getRoom: io.getRoom, getLiveSigners: io.getLiveSigners, isBlocked: io.isBlocked,
            publishRoomOffer: io.publishRoomOffer, sendPeerControl: io.sendPeerControl, commitInlineFile, PC,
            now: () => now, uuid: () => uuid(`${actor.name[0]}${++seq}`),
        });
        io.bindController(controller);
        const node = { actor, account, io, controller };
        world.nodes.set(actor.signerDid, node);
        return node;
    };
    return world;
}

describe('native room direct files over gateway controls', () => {
    it('offers in the room, downloads device to device, and refuses forged or outside controls', async () => {
        const [alice, bob, mallory] = await Promise.all(['alice', 'bob', 'mallory'].map(makeActor));
        const world = createWorld();
        const makePC = createLinkedRtcWorld();
        let received = null;
        const a = world.node(alice, makePC());
        const b = world.node(bob, makePC(), { commitInlineFile: async ({ blob }) => { received = new Uint8Array(await blob.arrayBuffer()); return true; } });
        world.members = [a.account, b.account];

        expect(await a.io.publishRoomOffer(ROOM, 'plain bytes')).toBe(false);
        expect((await a.io.prepareOffer(ROOM)).ok).toBe(true);
        const bytes = new TextEncoder().encode('native room file bytes');
        const offered = await a.controller.offerFile(ROOM, new Blob([bytes], { type: 'text/plain' }), { name: 'plan.txt', mime: 'text/plain' });
        expect(offered.ok).toBe(true);
        expect(world.messages).toHaveLength(1);
        expect(world.messages[0].content).not.toContain('native room file bytes');
        expect(decodeRoomDirectFileControl(world.messages[0].content, { now })?.transferId).toBe(offered.transferId);

        expect(await b.io.ingestRoomMessage(ROOM, world.messages[0])).toBe(true);
        expect((await b.io.prepareDownload(offered.offer)).ok).toBe(true);
        expect((await b.controller.requestDownload(offered.offer)).ok).toBe(true);
        await settle(() => received);
        expect(received).toEqual(bytes);
        expect(world.sent.every(frame => !JSON.stringify(frame).includes('native room file bytes'))).toBe(true);

        // A control whose signature is not from the device the gateway names is dropped.
        const frame = world.sent.find(f => f.to_device_id === alice.signerDid);
        const forged = { type: 'room_direct_control', room_id: ROOM, from_webid: b.account, from_device_id: mallory.signerDid,
            control: frame.control, proof: frame.proof };
        expect(await a.io.receiveControl(forged)).toBe(false);
        // So is one from a device of someone who is not in the room.
        const m = world.node(mallory, makePC());
        expect(await a.io.receiveControl({ ...forged, from_webid: m.account, from_device_id: mallory.signerDid })).toBe(false);
        // And a removed member can no longer download.
        world.members = [a.account];
        expect((await b.io.prepareDownload(offered.offer)).reason).toBe('not_member');
        a.controller.stop(); b.controller.stop(); m.controller.stop();
    });

    it('accepts any device a member account speaks from', async () => {
        const [alice, bobPhone] = await Promise.all(['alice', 'bobphone'].map(makeActor));
        const world = createWorld();
        const makePC = createLinkedRtcWorld();
        const a = world.node(alice, makePC());
        const bobAccount = (await makeActor('bobaccount')).signerDid;
        let received = null;
        const b = world.node(bobPhone, makePC(), { account: bobAccount, commitInlineFile: async ({ blob }) => { received = await blob.text(); return true; } });
        world.members = [a.account, bobAccount];
        expect((await a.io.prepareOffer(ROOM)).ok).toBe(true);
        const offered = await a.controller.offerFile(ROOM, new Blob(['to a linked device']), { name: 'n.txt', mime: 'text/plain' });
        expect(offered.ok).toBe(true);
        expect(await b.io.ingestRoomMessage(ROOM, world.messages[0])).toBe(true);
        expect((await b.controller.requestDownload(offered.offer)).ok).toBe(true);
        await settle(() => received);
        expect(received).toBe('to a linked device');
        expect([...a.io.getLiveSigners(bobAccount)]).toEqual([bobPhone.signerDid]);
        a.controller.stop(); b.controller.stop();
    });
});
