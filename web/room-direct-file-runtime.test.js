import { afterEach, describe, expect, it, vi } from 'vitest';
import { ed25519PubToDid } from './callsec.js';
import { createBrowserRoomDirectRuntime } from './room-direct-file-runtime.js';
import { now, uuid, sdp } from './scripts/direct-file-fixtures.mjs';

vi.mock('./i18n.js', () => ({
    t: (key, values) => key + (values ? JSON.stringify(values) : ''),
}));

afterEach(() => vi.unstubAllGlobals());

async function makeActor(name) {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const did = ed25519PubToDid(rawPub);
    const root = `https://pod.example/${name}/`;
    const webId = `${root}profile/card#me`;
    return { name, root, webId, privKey: kp.privateKey, signerDid: did };
}

class MockChannel extends EventTarget {
    constructor(label, options = {}) {
        super();
        Object.assign(this, {
            label, protocol: options.protocol || 'proxion-room-file-v1',
            ordered: options.ordered !== false, readyState: 'connecting', bufferedAmount: 0,
        });
    }
    send(data) {
        if (this.readyState !== 'open') throw Error('Channel closed');
        if (this.peer?.readyState === 'open') {
            const ev = new Event('message'); ev.data = data;
            this.peer.onmessage?.(ev);
        }
    }
    close() {
        this.readyState = 'closed';
        if (this.peer && this.peer.readyState !== 'closed') {
            this.peer.readyState = 'closed';
            this.peer.onclose?.(new Event('close'));
        }
    }
}

function createLinkedRtcWorld() {
    const waitingOffers = [];
    return function makePC() {
        return class LinkedPC {
            constructor() { this.sctp = { maxMessageSize: 65536 }; this.closed = false; }
            createDataChannel(label, options) {
                this.dc = new MockChannel(label, options);
                waitingOffers.push(this);
                return this.dc;
            }
            async createOffer() { return { type: 'offer', sdp }; }
            async createAnswer() { return { type: 'answer', sdp }; }
            async setLocalDescription(d) { this.localDescription = d; }
            async setRemoteDescription(d) {
                this.remoteDescription = d;
                if (d.type === 'offer') {
                    const senderPc = waitingOffers.shift();
                    if (senderPc?.dc) {
                        const recvDc = new MockChannel(senderPc.dc.label, { protocol: senderPc.dc.protocol, ordered: true });
                        senderPc.dc.peer = recvDc; recvDc.peer = senderPc.dc;
                        this.dc = recvDc;
                        this.ondatachannel?.({ channel: recvDc });
                    }
                } else if (d.type === 'answer' && this.dc?.peer) {
                    this.dc.readyState = 'open';
                    this.dc.peer.readyState = 'open';
                    queueMicrotask(() => {
                        this.dc?.peer?.onopen?.(new Event('open'));
                        this.dc?.onopen?.(new Event('open'));
                    });
                }
            }
            async addIceCandidate() {}
            async getStats() { return new Map(); }
            close() { this.closed = true; this.dc?.close(); }
        };
    };
}

function makePanelDoc() {
    const nodes = {};
    function makeNode() {
        const attrs = {};
        return {
            children: [], dataset: {}, hidden: false, disabled: false, textContent: '', parent: null,
            append(...c) { c.forEach(x => { x.parent = this; this.children.push(x); }); },
            replaceChildren() { this.children = []; },
            remove() {},
            setAttribute(k, v) { attrs[k] = v; },
            removeAttribute(k) { delete attrs[k]; },
            addEventListener() {},
            removeEventListener() {},
        };
    }
    nodes['room-direct-file-transfers'] = makeNode();
    return {
        activeElement: null,
        getElementById: id => nodes[id] || null,
        createElement: () => makeNode(),
    };
}

describe('room-direct-file-runtime: end-to-end feed click download and attachment hydration', () => {
    it('hydrates message.file.data_b64 and refreshes rendered card when [data-room-direct-offer] is clicked', async () => {
        const alice = await makeActor('alice');
        const bob = await makeActor('bob');
        const roomId = 'room-runtime';
        const container = `${alice.root}proxion/rooms/${roomId}/`;
        const signers = new Map([[alice.root, { signer: alice.signerDid }], [bob.root, { signer: bob.signerDid }]]);
        const chatLog = [];
        const drops = new Map();
        const makePC = createLinkedRtcWorld();

        const bobMessages = {};
        const refreshedIds = [];

        const makeRuntime = (actor, prefix) => {
            let seq = 0;
            const rt = createBrowserRoomDirectRuntime({
                getSession: () => ({ ready: true, id: `s-${actor.name}`, webId: actor.webId, root: actor.root }),
                getSigner: () => ({ privKey: actor.privKey, signerDid: actor.signerDid }),
                lookupRoom: id => id === roomId ? { roomId, owner: alice.webId, container } : null,
                readRoster: async () => ({
                    ok: true,
                    roster: { roomId, owner: alice.webId, members: [alice.webId, bob.webId], closed: false },
                }),
                fetchPeerSigner: async root => signers.get(root) || null,
                writeChatMessage: async (_url, content) => {
                    const m = { message_id: `msg-${chatLog.length + 1}`, from_webid: actor.webId, content, sender_verified: true };
                    chatLog.push(m);
                    return { ok: true };
                },
                sendDrop: async (targetRoot, signed) => {
                    queueMicrotask(() => drops.get(targetRoot)?.(signed));
                    return true;
                },
                getActiveRoomId: () => roomId,
                getMessage: id => bobMessages[id] || null,
                refreshMessage: id => refreshedIds.push(id),
                doc: makePanelDoc(),
                PC: makePC(),
                now: () => now,
                uuid: () => uuid(`${prefix}${++seq}`),
            });
            drops.set(actor.root, sig => rt.receivePeerDrop(sig));
            return rt;
        };

        const aliceRt = makeRuntime(alice, 'a');
        const bobRt = makeRuntime(bob, 'b');

        const offered = await aliceRt.offerFile(
            roomId,
            new Blob(['Hydrated room payload!'], { type: 'text/plain' }),
            { name: 'hello.txt', mime: 'text/plain' },
        );
        expect(offered.ok).toBe(true);

        const roomMsg = { ...chatLog[0], file: { filename: 'hello.txt', mime_type: 'text/plain', size: 22 } };
        bobMessages[roomMsg.message_id] = roomMsg;
        await bobRt.ingestMessages(roomId, [roomMsg]);

        const fakeBtn = {
            disabled: false,
            dataset: { roomDirectOffer: offered.transferId, msgId: roomMsg.message_id },
            closest: sel => sel === '[data-room-direct-offer]' ? fakeBtn : null,
        };
        const handled = await bobRt.handleFeedClick({ target: fakeBtn });
        expect(handled).toBe(true);

        for (let i = 0; i < 40 && !roomMsg.file.data_b64; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(atob(roomMsg.file.data_b64)).toBe('Hydrated room payload!');
        expect(refreshedIds).toContain(roomMsg.message_id);

        expect(aliceRt.hasLocalSource(offered.transferId, null)).toBe(true);
        const senderCopy = await aliceRt.readSource(offered.transferId, null);
        expect(senderCopy?.digest).toBe(offered.offer.file.digest);
        expect(await senderCopy.blob.text()).toBe('Hydrated room payload!');

        expect(bobRt.hasLocalSource(offered.transferId, roomMsg.message_id)).toBe(true);
        const recipientCopy = await bobRt.readSource(offered.transferId, roomMsg.message_id);
        expect(recipientCopy?.digest).toBe(offered.offer.file.digest);
        expect(await recipientCopy.blob.text()).toBe('Hydrated room payload!');

        // Tampered data_b64 must fail SHA-256 verification on readSource
        roomMsg.file.data_b64 = btoa('Tampered room payload!');
        expect(await bobRt.readSource(offered.transferId, roomMsg.message_id)).toBeNull();

        // A reloaded sender serves its own inline offer again from verified message bytes.
        aliceRt.stop();
        const aliceMessage = { ...chatLog[0], file: { filename: 'hello.txt', mime_type: 'text/plain', size: 22, data_b64: btoa('Hydrated room payload!') } };
        const tamperedRt = makeRuntime(alice, 't');
        await tamperedRt.ingestMessages(roomId, [{ ...aliceMessage, file: { ...aliceMessage.file, data_b64: btoa('Tampered room payload!') } }]);
        expect(tamperedRt.controller.hasSource(offered.transferId)).toBe(false);
        tamperedRt.stop();
        const reloadedAlice = makeRuntime(alice, 'c');
        expect(reloadedAlice.controller.hasSource(offered.transferId)).toBe(false);
        await reloadedAlice.ingestMessages(roomId, [aliceMessage]);
        expect(reloadedAlice.controller.hasSource(offered.transferId)).toBe(true);
        expect(reloadedAlice.controller.list(roomId)[0]).toMatchObject({ role: 'sender', phase: 'serving' });

        delete roomMsg.file.data_b64;
        bobRt.controller.stop();
        const bobAgain = makeRuntime(bob, 'd');
        await bobAgain.ingestMessages(roomId, [roomMsg]);
        expect((await bobAgain.handleFeedClick({ target: fakeBtn }))).toBe(true);
        for (let i = 0; i < 40 && !roomMsg.file.data_b64; i++) await new Promise(r => setTimeout(r, 5));
        expect(atob(roomMsg.file.data_b64)).toBe('Hydrated room payload!');

        reloadedAlice.stop();
        bobAgain.stop();
        bobRt.stop();
    });
});
