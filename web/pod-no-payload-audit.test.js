import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { ed25519PubToDid } from './callsec.js';
import { u8ToB64 } from './util.js';
import { DIRECT_FILE_BYTES, DIRECT_CONTROL_BYTES, decodeDirectFileControl } from './direct-file-protocol.js';
import { createDirectFileStore } from './direct-file-store.js';
import { createDirectFileDmTransport } from './direct-file-dm.js';
import { createDirectFiles } from './direct-files.js';
import { decodeRoomDirectFileControl } from './room-direct-file.js';
import { createRoomDirectFileIo } from './room-direct-file-io.js';
import { createRoomDirectFiles } from './room-direct-files.js';
import { alice, bob, now, uuid, sdp } from './scripts/direct-file-fixtures.mjs';

class MockChannel extends EventTarget {
    constructor(label, options = {}) {
        super();
        Object.assign(this, {
            label, protocol: options.protocol,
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

describe('pod-no-payload-audit: O(1) bounded metadata-only pod writes on DM and Room streaming transfers', () => {
    it('proves zero payload/base64/preview leakage and O(1) bounded pod writes on a > 2 MiB Browser DM transfer', async () => {
        const sentinelAscii = 'SENTINEL_SECRET_PAYLOAD_NEVER_TOUCHES_POD_0123456789!';
        const sentinelBytes = new TextEncoder().encode(sentinelAscii);
        const sentinelB64 = u8ToB64(sentinelBytes);

        const size = DIRECT_FILE_BYTES + 131072; // > 2 MiB (34+ SCTP chunks of 64 KiB)
        const payload = new Uint8Array(size);
        payload[0] = 0x50; payload[1] = 0x4b; // 'PK'
        payload.set(sentinelBytes, 64);
        payload.set(sentinelBytes, size - sentinelBytes.length);

        const podAuditLog = []; // Every single pod-bound frame!
        const makePC = createLinkedRtcWorld();
        let recvSeq = 0;

        const makeDmEndpoint = (selfPrincipal, peerPrincipal, openStreamSink) => {
            const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
            const preps = new Map();
            let msgSeq = 0;
            const e2e = {
                listDmSendJobs: vi.fn(async () => []),
                saveDmSendJob: vi.fn(async () => {}),
                removeDmSendJob: vi.fn(async () => true),
                ratchetEncrypt: vi.fn(async (_peer, plaintext, opts) => {
                    if (!preps.has(opts.sendId)) {
                        preps.set(opts.sendId, { ciphertext: plaintext, nonce: 'n', msgNum: ++msgSeq, ratchetPub: 'rp', pn: 0 });
                    }
                    return structuredClone(preps.get(opts.sendId));
                }),
                finishDmSend: vi.fn(async () => true),
                releaseDmSendHold: vi.fn(),
                hasPendingDmSend: vi.fn(async () => false),
            };
            const resolvePeer = async () => ({
                version: 1, resumeVersion: 1, availabilityVersion: 1, recoveryVersion: 1, streamVersion: 1,
                principal: peerPrincipal, pub: 'P'.repeat(43),
            });
            let peerEndpoint = null;
            const transport = createDirectFileDmTransport({
                getContext: () => ({ ready: true, self: selfPrincipal, pub: 'P'.repeat(43), epoch: 1, historyEnabled: true, sendEnabled: true }),
                store,
                e2e,
                dropDm: async frame => {
                    podAuditLog.push(structuredClone(frame));
                    queueMicrotask(async () => {
                        const pkt = {
                            text: frame.content,
                            messageId: frame.message_id,
                            authenticatedFrom: selfPrincipal,
                            receiveId: String(++recvSeq).padStart(64, 'c'),
                            current: () => true,
                        };
                        if (await peerEndpoint.transport.persist(pkt)) await peerEndpoint.transport.ready(pkt);
                    });
                    return true;
                },
                isPeerAllowed: () => true,
                resolvePeer,
                now: () => now,
            });
            let lastOfferId = null;
            const files = createDirectFiles({
                getContext: () => ({ ready: true, self: selfPrincipal, pub: 'P'.repeat(43), epoch: 1, historyEnabled: true, sendEnabled: true }),
                store,
                transport,
                resolvePeer,
                history: { get: async () => null, save: async () => true, saveFile: async () => true },
                onOffer: o => { lastOfferId = o.transferId; },
                openStreamSink,
                PC: makePC(),
                now: () => now,
            });
            return { transport, files, linkPeer: p => { peerEndpoint = p; }, getLastOfferId: () => lastOfferId };
        };

        const receivedBuf = new Uint8Array(size);
        let streamDone = false;
        const aliceDm = makeDmEndpoint(alice, bob, null);
        const bobDm = makeDmEndpoint(bob, alice, async () => ({
            async write(offset, bytes) { receivedBuf.set(bytes, offset); },
            async close() { streamDone = true; },
            async abort() {},
        }));
        aliceDm.linkPeer(bobDm);
        bobDm.linkPeer(aliceDm);

        await Promise.all([aliceDm.transport.start(), bobDm.transport.start(), aliceDm.files.start(), bobDm.files.start()]);

        const sent = await aliceDm.files.send(bob.webId, new Blob([payload], { type: 'application/zip' }), {
            name: 'audit.zip', mime: 'application/zip',
        });
        expect(sent.ok).toBe(true);

        for (let i = 0; i < 40 && !bobDm.getLastOfferId(); i++) await new Promise(r => setTimeout(r, 5));
        expect((await bobDm.files.action(bobDm.getLastOfferId(), 'accept')).ok).toBe(true);
        for (let i = 0; i < 80 && !streamDone; i++) await new Promise(r => setTimeout(r, 10));
        expect(streamDone).toBe(true);
        expect(receivedBuf).toEqual(payload);
        for (let i = 0; i < 40 && !aliceDm.files.list(bob.webId)[0]?.delivered; i++) await new Promise(r => setTimeout(r, 10));

        // AUDIT INVARIANTS:
        // 1. O(1) bounded control count (offer, accept, SDP offer, SDP answer, receipt -> <= 8 total, NOT 34+ per chunk!)
        expect(podAuditLog.length).toBeGreaterThanOrEqual(4);
        expect(podAuditLog.length).toBeLessThanOrEqual(8);
        for (const frame of podAuditLog) {
            const rawJson = JSON.stringify(frame);
            expect(new TextEncoder().encode(rawJson).byteLength).toBeLessThanOrEqual(DIRECT_CONTROL_BYTES);
            expect(rawJson).not.toContain(sentinelAscii);
            expect(rawJson).not.toContain(sentinelB64.slice(0, 24));
            const decoded = decodeDirectFileControl(frame.content, { now });
            expect(decoded).not.toBeNull();
        }

        aliceDm.files.stop(); bobDm.files.stop();
        aliceDm.transport.stop(); bobDm.transport.stop();
    });

    it('proves zero payload/base64/preview leakage and O(1) bounded pod writes on a > 2 MiB Solid Room transfer', async () => {
        const sentinelAscii = 'ROOM_SENTINEL_PAYLOAD_NEVER_IN_LONGCHAT_OR_DROP_987654!';
        const sentinelBytes = new TextEncoder().encode(sentinelAscii);
        const sentinelB64 = u8ToB64(sentinelBytes);

        const size = DIRECT_FILE_BYTES + 131072;
        const payload = new Uint8Array(size);
        payload[0] = 0x50; payload[1] = 0x4b;
        payload.set(sentinelBytes, 128);

        const makeActor = async name => {
            const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
            const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
            return { name, root: `https://pod.example/${name}/`, webId: `https://pod.example/${name}/profile/card#me`, privKey: kp.privateKey, signerDid: ed25519PubToDid(rawPub) };
        };
        const a = await makeActor('alice');
        const b = await makeActor('bob');
        const roomId = 'room-audit';
        const container = `${a.root}proxion/rooms/${roomId}/`;
        const signers = new Map([[a.root, { signer: a.signerDid }], [b.root, { signer: b.signerDid }]]);

        const longChatWrites = [];
        const signalDrops = [];
        const inboxes = new Map();
        const makePC = createLinkedRtcWorld();

        const makeNode = (actor, prefix, openStreamSink) => {
            let seq = 0;
            const io = createRoomDirectFileIo({
                getSession: () => ({ ready: true, id: `s-${actor.name}`, webId: actor.webId, root: actor.root }),
                getSigner: () => ({ privKey: actor.privKey, signerDid: actor.signerDid }),
                lookupRoom: () => ({ roomId, owner: a.webId, container }),
                readRoster: async () => ({ ok: true, roster: { roomId, owner: a.webId, members: [a.webId, b.webId], closed: false } }),
                fetchPeerSigner: async root => signers.get(root) || null,
                writeChatMessage: async (url, content) => {
                    longChatWrites.push({ url, content, from_webid: actor.webId, sender_verified: true });
                    return { ok: true };
                },
                sendDrop: async (targetRoot, signed) => {
                    signalDrops.push(structuredClone(signed));
                    queueMicrotask(() => inboxes.get(targetRoot)?.(signed));
                    return true;
                },
                now: () => now,
            });
            const ctrl = createRoomDirectFiles({
                getSelf: io.getSelf, getRoom: io.getRoom, getLiveSigners: io.getLiveSigners,
                publishRoomOffer: io.publishRoomOffer, sendPeerControl: io.sendPeerControl,
                openStreamSink, PC: makePC(), now: () => now, uuid: () => uuid(`${prefix}${++seq}`),
            });
            io.bindController(ctrl);
            inboxes.set(actor.root, sig => io.receivePeerDrop(sig));
            return { io, ctrl };
        };

        const recvBuf = new Uint8Array(size);
        let done = false;
        const aliceNode = makeNode(a, 'a', null);
        const bobNode = makeNode(b, 'b', async () => ({
            async write(offset, bytes) { recvBuf.set(bytes, offset); },
            async close() { done = true; },
            async abort() {},
        }));

        await aliceNode.io.prepareOffer(roomId);
        const offered = await aliceNode.ctrl.offerFile(roomId, new Blob([payload], { type: 'application/zip' }), {
            name: 'room-audit.zip', mime: 'application/zip',
        });
        expect(offered.ok).toBe(true);

        await bobNode.io.ingestRoomMessage(roomId, longChatWrites[0]);
        await bobNode.io.prepareDownload(offered.offer);
        await bobNode.ctrl.requestDownload(offered.offer);
        for (let i = 0; i < 80 && !done; i++) await new Promise(r => setTimeout(r, 10));
        expect(done).toBe(true);
        expect(recvBuf).toEqual(payload);

        // AUDIT INVARIANTS:
        expect(longChatWrites).toHaveLength(1);
        expect(signalDrops.length).toBeGreaterThanOrEqual(4);
        expect(signalDrops.length).toBeLessThanOrEqual(8);
        for (const item of [...longChatWrites.map(w => w.content), ...signalDrops.map(d => JSON.stringify(d))]) {
            expect(new TextEncoder().encode(item).byteLength).toBeLessThanOrEqual(16384);
            expect(item).not.toContain(sentinelAscii);
            expect(item).not.toContain(sentinelB64.slice(0, 24));
        }
        for (const drop of signalDrops) {
            expect(decodeRoomDirectFileControl(drop.control, { now })).not.toBeNull();
        }

        aliceNode.ctrl.stop();
        bobNode.ctrl.stop();
    });
});
