import { describe, expect, it } from 'vitest';
import { ed25519PubToDid } from './callsec.js';
import { signRoomVoice, signRoomDirectControl, verifyRoomDirectControl } from './dmsig.js';
import { ROOM_ASSET_PREFIX } from './room-attachments.js';
import { createRoomDirectFiles } from './room-direct-files.js';
import { createRoomDirectFileIo, parseRoomMessageAttachment } from './room-direct-file-io.js';
import { now, uuid, sdp } from './scripts/direct-file-fixtures.mjs';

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
            async getStats() {
                return new Map([
                    ['t', { id: 't', type: 'transport', selectedCandidatePairId: 'p' }],
                    ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
                    ['l', { id: 'l', type: 'local-candidate', candidateType: 'host' }],
                    ['r', { id: 'r', type: 'remote-candidate', candidateType: 'host' }],
                ]);
            }
            close() { this.closed = true; this.dc?.close(); }
        };
    };
}

describe('room-direct-file-io: Solid signaling, live authority, and coexistence', () => {
    it('enforces domain separation between room voice and room direct-file signatures', async () => {
        const alice = await makeActor('alice');
        const payload = { v: 1, type: 'room_direct_file_control', room_id: 'room-1', from_webid: alice.webId };
        const voiceProof = await signRoomVoice(payload, alice.privKey, alice.signerDid);
        expect(await verifyRoomDirectControl({ ...payload, proof: voiceProof })).toBeNull();

        const fileProof = await signRoomDirectControl(payload, alice.privKey, alice.signerDid);
        expect(await verifyRoomDirectControl({ ...payload, proof: fileProof })).toBe(alice.signerDid);
    });

    it('parses legacy pod room attachments alongside direct room offers without rewriting messages', async () => {
        const container = 'https://pod.example/alice/proxion/rooms/room-1/';
        const legacyContent = ROOM_ASSET_PREFIX + JSON.stringify({
            v: 1, id: 'asset-1', name: 'notes.pdf', mime: 'application/pdf', kind: 'file',
            size: 1024, sha256: 'a'.repeat(64), chunks: ['asset-asset-1-0.json'], spoiler: false,
        });
        const legacyParsed = parseRoomMessageAttachment(legacyContent, { container, now });
        expect(legacyParsed).toEqual({
            mode: 'legacy-pod',
            manifest: expect.objectContaining({
                id: 'asset-1',
                name: 'notes.pdf',
                chunks: [container + 'asset-asset-1-0.json'],
            }),
        });
    });

    it('transfers room files end-to-end with metadata-only Long Chat offers, signed drops, and live revocation', async () => {
        const alice = await makeActor('alice');
        const bob = await makeActor('bob');
        const mallory = await makeActor('mallory');
        const roomId = 'room-alpha';
        const container = `${alice.root}proxion/rooms/${roomId}/`;

        let rosterMembers = [alice.webId, bob.webId];
        let rosterClosed = false;
        const publishedSigners = new Map([
            [alice.root, { signer: alice.signerDid }],
            [bob.root, { signer: bob.signerDid }],
            [mallory.root, { signer: mallory.signerDid }],
        ]);
        const longChatMessages = [];
        const peerInboxes = new Map();

        const makeNode = (actor, PC, commitInlineFile) => {
            const io = createRoomDirectFileIo({
                getSession: () => ({ ready: true, id: `sess-${actor.name}`, webId: actor.webId, root: actor.root }),
                getSigner: () => ({ privKey: actor.privKey, signerDid: actor.signerDid }),
                lookupRoom: id => id === roomId ? { roomId, owner: alice.webId, container } : null,
                readRoster: async ({ roomId: id }) => {
                    if (!rosterMembers.includes(actor.webId)) return { ok: false, status: 403 };
                    return {
                        ok: true,
                        roster: { roomId: id, owner: alice.webId, members: [...rosterMembers], closed: rosterClosed },
                    };
                },
                fetchPeerSigner: async root => publishedSigners.get(root) || null,
                writeChatMessage: async (url, content, owner) => {
                    longChatMessages.push({ url, content, owner, from_webid: actor.webId, sender_verified: true });
                    return { ok: true };
                },
                sendDrop: async (targetRoot, signedEnvelope) => {
                    const deliver = peerInboxes.get(targetRoot);
                    if (!deliver) return false;
                    queueMicrotask(() => { deliver(JSON.stringify(signedEnvelope)).catch(() => {}); });
                    return true;
                },
                now: () => now,
            });
            let idSeq = 0;
            const controller = createRoomDirectFiles({
                getSelf: io.getSelf,
                getRoom: io.getRoom,
                getLiveSigners: io.getLiveSigners,
                isBlocked: io.isBlocked,
                publishRoomOffer: io.publishRoomOffer,
                sendPeerControl: io.sendPeerControl,
                commitInlineFile,
                PC,
                now: () => now,
                uuid: () => uuid(`${actor.name === 'alice' ? 'a' : 'b'}${++idSeq}`),
            });
            io.bindController(controller);
            peerInboxes.set(actor.root, raw => io.receivePeerDrop(raw));
            return { io, controller };
        };

        const makePC = createLinkedRtcWorld();
        let bobReceivedBytes = null;
        const aliceNode = makeNode(alice, makePC(), null);
        const bobNode = makeNode(bob, makePC(), async ({ blob }) => {
            bobReceivedBytes = new Uint8Array(await blob.arrayBuffer());
            return true;
        });

        // 1. Refuse arbitrary or payload-bearing Long Chat writes through publishRoomOffer
        expect(await aliceNode.io.publishRoomOffer(roomId, 'raw-attachment-bytes')).toBe(false);
        expect(longChatMessages).toHaveLength(0);

        // 2. Alice prepares live authority and publishes a metadata-only offer
        const prepOffer = await aliceNode.io.prepareOffer(roomId);
        expect(prepOffer.ok).toBe(true);
        const payload = new TextEncoder().encode('Room metadata-only direct payload!');
        const offered = await aliceNode.controller.offerFile(
            roomId,
            new Blob([payload], { type: 'text/plain' }),
            { name: 'design.txt', mime: 'text/plain' },
        );
        expect(offered.ok).toBe(true);
        expect(longChatMessages).toHaveLength(1);
        expect(longChatMessages[0].content.length).toBeLessThan(1024);

        const parsedOfferMsg = parseRoomMessageAttachment(longChatMessages[0].content, { container, now });
        expect(parsedOfferMsg?.mode).toBe('direct');
        expect(parsedOfferMsg?.offer.transferId).toBe(offered.transferId);

        // 3. Mallory (non-member) forges a signed peer drop -> rejected by live roster authority
        const forgedEnvelope = {
            v: 1,
            type: 'room_direct_file_control',
            room_id: roomId,
            transfer_id: offered.transferId,
            from_webid: mallory.webId,
            from_device_id: mallory.signerDid,
            to_webid: alice.webId,
            to_device_id: alice.signerDid,
            control: longChatMessages[0].content,
            timestamp: now,
        };
        forgedEnvelope.proof = await signRoomDirectControl(forgedEnvelope, mallory.privKey, mallory.signerDid);
        expect(await aliceNode.io.receivePeerDrop(forgedEnvelope)).toBe(false);

        // 4. Bob ingests the verified Long Chat offer and downloads directly from Alice
        expect(await bobNode.io.ingestRoomMessage(roomId, longChatMessages[0])).toBe(true);
        const prepDl = await bobNode.io.prepareDownload(offered.offer);
        expect(prepDl.ok).toBe(true);
        const dlRes = await bobNode.controller.requestDownload(offered.offer);
        expect(dlRes.ok).toBe(true);

        for (let i = 0; i < 40 && !bobReceivedBytes; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(bobReceivedBytes).toEqual(payload);
        for (let i = 0; i < 20 && aliceNode.controller.deliveredDevices(offered.transferId).length === 0; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(aliceNode.controller.deliveredDevices(offered.transferId)).toEqual([
            `${bob.webId}#${bob.signerDid}`,
        ]);

        // 5. Bob is removed from the live pod roster -> uncached refresh immediately denies new downloads
        rosterMembers = [alice.webId];
        const afterKick = await bobNode.io.prepareDownload(offered.offer);
        expect(afterKick.ok).toBe(false);
        expect(afterKick.reason).toBe('not_member');

        // 6. Room closes on pod -> uncached refresh closes controller
        rosterClosed = true;
        const afterClose = await aliceNode.io.prepareOffer(roomId);
        expect(afterClose.ok).toBe(false);
        expect(afterClose.reason).toBe('room_closed');

        aliceNode.controller.stop();
        bobNode.controller.stop();
    });
});
