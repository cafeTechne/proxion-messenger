import { describe, expect, it } from 'vitest';
import { u8ToB64, b64ToU8 } from './util.js';
import { ed25519PubToDid } from './callsec.js';
import { signRoomVoice } from './dmsig.js';
import { DIRECT_FILE_BYTES } from './direct-file-protocol.js';
import { hashStreamBlock } from './direct-file-stream.js';
import { createGatewayStreamBridge } from './gateway-stream-bridge.js';
import { createRoomDirectFileIo } from './room-direct-file-io.js';
import { createRoomDirectFiles } from './room-direct-files.js';
import { createCrossRoomDirectFiles } from './crossroom-direct-file.js';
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

function makeNativeStreamBackend(initialUploads = new Map()) {
    const uploads = new Map(initialUploads);
    const downloads = new Map();
    const openSinks = new Map();
    const openSources = new Map();
    let bridge = null;
    bridge = createGatewayStreamBridge({
        send(msg) {
            queueMicrotask(async () => {
                const { cmd, req_id } = msg;
                if (cmd === 'stream_source_open') {
                    const buf = uploads.get(msg.filename);
                    openSources.set(msg.source_id, buf);
                    bridge.handleEvent({ type: 'stream_source_opened', req_id, source_id: msg.source_id, filename: msg.filename, size: buf.byteLength });
                } else if (cmd === 'stream_source_read') {
                    const buf = openSources.get(msg.source_id);
                    const slice = buf.subarray(msg.offset, msg.offset + msg.length);
                    bridge.handleEvent({ type: 'stream_source_chunk', req_id, source_id: msg.source_id, offset: msg.offset, bytes: slice.byteLength, data_b64: u8ToB64(slice) });
                } else if (cmd === 'stream_source_close') {
                    openSources.delete(msg.source_id);
                    bridge.handleEvent({ type: 'stream_source_closed', req_id, source_id: msg.source_id });
                } else if (cmd === 'stream_sink_open') {
                    openSinks.set(msg.transfer_id, { filename: msg.filename, buf: new Uint8Array(msg.expected_size) });
                    bridge.handleEvent({ type: 'stream_sink_opened', req_id, transfer_id: msg.transfer_id, target: msg.filename });
                } else if (cmd === 'stream_sink_write') {
                    const sink = openSinks.get(msg.transfer_id);
                    const raw = b64ToU8(msg.data_b64);
                    expect(await hashStreamBlock(raw)).toBe(msg.block_digest);
                    sink.buf.set(raw, msg.offset);
                    bridge.handleEvent({ type: 'stream_sink_written', req_id, transfer_id: msg.transfer_id, offset: msg.offset, bytes: raw.byteLength });
                } else if (cmd === 'stream_sink_finalize') {
                    const sink = openSinks.get(msg.transfer_id);
                    openSinks.delete(msg.transfer_id);
                    downloads.set(sink.filename, sink.buf);
                    bridge.handleEvent({ type: 'stream_sink_finalized', req_id, transfer_id: msg.transfer_id, filename: sink.filename });
                }
            });
            return true;
        },
    });
    return { bridge, downloads };
}

describe('crossroom-direct-file: desktop cross-room <-> browser Solid room streaming', () => {
    it('offers and streams > 2 MiB OS native files in a Solid Long Chat room between desktop and browser members', async () => {
        const alice = await makeActor('alice'); // desktop room owner
        const bob = await makeActor('bob');     // browser room member
        const roomId = 'room-cross';
        const container = `${alice.root}proxion/rooms/${roomId}/`;
        const rosterUrl = `${alice.root}rooms/${roomId}/voice.json`;

        const rawRoster = {
            v: 1,
            kind: 'roster',
            roomId,
            owner: alice.webId,
            members: [alice.webId, bob.webId],
            closed: false,
            revision: 'rev-1',
            limit: 8,
        };
        const signedRoster = {
            ...rawRoster,
            proof: await signRoomVoice(rawRoster, alice.privKey, alice.signerDid),
        };
        const rosterBody = JSON.stringify(signedRoster);

        const signers = new Map([
            [alice.root, { signer: alice.signerDid }],
            [bob.root, { signer: bob.signerDid }],
        ]);
        const chatMessages = [];
        let deliverToAlice = null;
        let deliverToBob = null;

        // > 2 MiB file on Desktop Alice's OS uploads folder
        const streamSize = DIRECT_FILE_BYTES + 65536;
        const nativeFileBytes = new Uint8Array(streamSize);
        nativeFileBytes[0] = 0x50; nativeFileBytes[1] = 0x4b; // 'PK'
        nativeFileBytes[1048576] = 0xcc;
        nativeFileBytes[streamSize - 1] = 0xee;
        const aliceNativeBackend = makeNativeStreamBackend(new Map([['room-bundle.zip', nativeFileBytes]]));

        const makePC = createLinkedRtcWorld();
        let aliceUuidSeq = 0;

        const desktopCrossRoom = createCrossRoomDirectFiles({
            crossMode: {
                state: () => ({ ready: true, webid: alice.webId, pod_root: alice.root }),
                generation: () => 1,
                isReady: () => true,
                bridge: {
                    fetch: async url => {
                        if (url === rosterUrl) {
                            return new Response(rosterBody, {
                                status: 200,
                                headers: { 'Content-Type': 'application/json', ETag: '"r1"' },
                            });
                        }
                        return new Response('', { status: 404 });
                    },
                    io: {
                        podFetchPeerSigner: async root => signers.get(root) || null,
                        podDropSignal: async (peerRoot, signed) => {
                            if (peerRoot === bob.root && deliverToBob) {
                                queueMicrotask(() => deliverToBob(signed));
                                return true;
                            }
                            return false;
                        },
                    },
                },
            },
            crossRooms: {
                room: id => id === roomId ? { roomId, owner: alice.webId, container } : null,
                io: {
                    podWriteChatMessageAtResult: async (containerUrl, messageId, msg) => {
                        expect(containerUrl).toBe(container);
                        expect(msg.from_webid).toBe(alice.webId);
                        chatMessages.push({
                            message_id: messageId,
                            from_webid: msg.from_webid,
                            content: msg.content,
                            sender_verified: true,
                        });
                        return { ok: true };
                    },
                    podReadChatDayAt: async (containerUrl, _date, threadId, owner) => {
                        expect([containerUrl, threadId, owner]).toEqual([container, roomId, alice.webId]);
                        return chatMessages;
                    },
                },
            },
            streamBridge: aliceNativeBackend.bridge,
            getSigner: () => ({ privKey: alice.privKey, signerDid: alice.signerDid }),
            PC: makePC(),
            now: () => now,
            uuid: () => uuid(`a${++aliceUuidSeq}`),
        });
        deliverToAlice = sig => desktopCrossRoom.receivePeerDrop(sig);

        // Browser Bob receives the > 2 MiB room stream
        const bobReceived = new Uint8Array(streamSize);
        let bobStreamFinished = false;
        let bobUuidSeq = 0;
        const bobIo = createRoomDirectFileIo({
            getSession: () => ({ ready: true, id: 's-bob', webId: bob.webId, root: bob.root }),
            getSigner: () => ({ privKey: bob.privKey, signerDid: bob.signerDid }),
            lookupRoom: id => id === roomId ? { roomId, owner: alice.webId, container } : null,
            readRoster: async () => ({ ok: true, roster: signedRoster }),
            fetchPeerSigner: async root => signers.get(root) || null,
            writeChatMessage: async () => ({ ok: true }),
            sendDrop: async (peerRoot, signed) => {
                if (peerRoot === alice.root && deliverToAlice) {
                    queueMicrotask(() => deliverToAlice(signed));
                    return true;
                }
                return false;
            },
            now: () => now,
        });
        const bobController = createRoomDirectFiles({
            getSelf: bobIo.getSelf,
            getRoom: bobIo.getRoom,
            getLiveSigners: bobIo.getLiveSigners,
            isBlocked: bobIo.isBlocked,
            publishRoomOffer: bobIo.publishRoomOffer,
            sendPeerControl: bobIo.sendPeerControl,
            openStreamSink: async () => ({
                async write(offset, bytes) { bobReceived.set(bytes, offset); },
                async close() { bobStreamFinished = true; },
                async abort() {},
            }),
            PC: makePC(),
            now: () => now,
            uuid: () => uuid(`b${++bobUuidSeq}`),
        });
        bobIo.bindController(bobController);
        deliverToBob = sig => bobIo.receivePeerDrop(sig);

        // Desktop Alice offers > 2 MiB OS native file in the Solid room!
        const offered = await desktopCrossRoom.offerNativeRoomFile(roomId, {
            fileName: 'room-bundle.zip',
            mimeType: 'application/zip',
        });
        expect(offered.ok).toBe(true);
        expect(chatMessages).toHaveLength(1);
        expect(chatMessages[0].content.length).toBeLessThan(1024);

        // Browser Bob ingests Long Chat offer and streams directly from Desktop Alice
        expect(await bobIo.ingestRoomMessage(roomId, chatMessages[0])).toBe(true);
        expect((await bobIo.prepareDownload(offered.offer)).ok).toBe(true);
        const dl = await bobController.requestDownload(offered.offer);
        expect(dl.ok).toBe(true);

        for (let i = 0; i < 80 && !bobStreamFinished; i++) {
            await new Promise(r => setTimeout(r, 10));
        }
        expect(bobStreamFinished).toBe(true);
        expect(bobReceived).toEqual(nativeFileBytes);

        for (let i = 0; i < 40 && desktopCrossRoom.controller.deliveredDevices(offered.transferId).length === 0; i++) {
            await new Promise(r => setTimeout(r, 10));
        }
        expect(desktopCrossRoom.controller.deliveredDevices(offered.transferId)).toEqual([
            `${bob.webId}#${bob.signerDid}`,
        ]);

        await offered.nativeSource?.close();
        desktopCrossRoom.stop();
        bobController.stop();
    });
});
