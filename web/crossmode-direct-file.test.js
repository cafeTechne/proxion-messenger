import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { u8ToB64, b64ToU8 } from './util.js';
import { createDirectFileStore } from './direct-file-store.js';
import { createDirectFileDmTransport } from './direct-file-dm.js';
import { createDirectFiles } from './direct-files.js';
import { DIRECT_FILE_BYTES } from './direct-file-protocol.js';
import { hashStreamBlock } from './direct-file-stream.js';
import { createGatewayStreamBridge } from './gateway-stream-bridge.js';
import { createCrossModeDirectFiles } from './crossmode-direct-file.js';
import { alice, bob, now, sdp } from './scripts/direct-file-fixtures.mjs';

class MockChannel extends EventTarget {
    constructor(label, options = {}) {
        super();
        Object.assign(this, {
            label, protocol: options.protocol || 'proxion-direct-file-v1',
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

function makeMockE2e() {
    const disk = new Map(), preps = new Map();
    let seq = 0;
    return {
        listDmSendJobs: vi.fn(async () => [...disk.values()].map(v => structuredClone(v))),
        saveDmSendJob: vi.fn(async (job, current) => { if (!current()) throw Error('stale'); disk.set(job.id, structuredClone(job)); }),
        removeDmSendJob: vi.fn(async (id, current) => { if (!current()) return false; disk.delete(id); return true; }),
        ratchetEncrypt: vi.fn(async (_peer, text, opts) => {
            if (!preps.has(opts.sendId)) preps.set(opts.sendId, { ciphertext: text, nonce: 'n', msgNum: ++seq, ratchetPub: 'rp', pn: 0 });
            return structuredClone(preps.get(opts.sendId));
        }),
        finishDmSend: vi.fn(async (_peer, id, current) => { if (!current()) return false; preps.delete(id); return true; }),
        releaseDmSendHold: vi.fn(),
        hasPendingDmSend: vi.fn(async (_peer, id) => preps.has(id)),
    };
}

function makeHistory() {
    const records = new Map();
    return {
        records,
        get: vi.fn(async id => records.get(id) || null),
        save: vi.fn(async (msg, opts) => { if (!opts.current()) return false; records.set(msg.message_id, structuredClone(msg)); return true; }),
        saveFile: vi.fn(async (msg, blob, opts) => {
            const b64 = Buffer.from(await blob.arrayBuffer()).toString('base64');
            if (!opts.current()) return false;
            records.set(msg.message_id, { ...structuredClone(msg), file: { ...msg.file, data_b64: b64 }, blob });
            return true;
        }),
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

describe('crossmode-direct-file: native desktop <-> browser WebID direct transfers', () => {
    it('transfers > 2 MiB OS native files end-to-end without pod payload writes and preserves prepared legacy jobs', async () => {
        const makePC = createLinkedRtcWorld();
        let desktopHandlers = null;
        let browserTransport = null;
        let recvCounter = 0;

        // Desktop Alice (crossmode + gateway stream bridge)
        const streamSize = DIRECT_FILE_BYTES + 131072; // 2.125 MiB
        const nativeBytes = new Uint8Array(streamSize);
        nativeBytes[0] = 0x50; nativeBytes[1] = 0x4b; // 'PK' zip header
        nativeBytes[1048576] = 0x77;
        nativeBytes[streamSize - 1] = 0x99;

        const aliceNativeGw = makeNativeStreamBackend(new Map([['desktop-data.zip', nativeBytes]]));
        const aliceHistory = makeHistory();

        const crossModeStub = {
            state: () => ({ ready: true, webid: alice.webId, pod_root: 'https://pod.example/alice/' }),
            generation: () => 1,
            isReady: () => true,
            setControlHandlers: h => { desktopHandlers = h; },
            fetchPeerPub: async () => true,
            bridge: {
                io: {
                    podFetchPeerSigner: async () => ({
                        signer: bob.deviceId,
                        direct_file_v: 1,
                        direct_file_resume_v: 1,
                        direct_file_availability_v: 1,
                        direct_file_recovery_v: 1,
                        direct_file_stream_v: 1,
                    }),
                },
            },
            dropDm: async frame => {
                queueMicrotask(async () => {
                    const packet = {
                        text: frame.content,
                        messageId: frame.message_id,
                        authenticatedFrom: alice,
                        receiveId: String(++recvCounter).padStart(64, 'a'),
                        current: () => true,
                    };
                    if (await browserTransport.persist(packet)) await browserTransport.ready(packet);
                });
                return true;
            },
        };

        const desktopDirect = createCrossModeDirectFiles({
            crossMode: crossModeStub,
            streamBridge: aliceNativeGw.bridge,
            getClientDid: () => alice.deviceId,
            getMyPub: () => 'A'.repeat(43),
            cachedPeerPub: () => 'B'.repeat(43),
            e2e: makeMockE2e(),
            history: aliceHistory,
            store: createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange }),
            PC: makePC(),
            now: () => now,
        });

        // Browser Bob (WebID peer receiving the > 2 MiB v4 stream into disk sink)
        const bobStore = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const bobHistory = makeHistory();
        const bobReceivedStream = new Uint8Array(streamSize);
        let bobStreamClosed = false;

        const bobResolvePeer = async () => ({
            version: 1, resumeVersion: 1, availabilityVersion: 1, recoveryVersion: 1, streamVersion: 1,
            principal: alice, pub: 'A'.repeat(43),
        });
        browserTransport = createDirectFileDmTransport({
            getContext: () => ({ ready: true, self: bob, pub: 'B'.repeat(43), epoch: 1, historyEnabled: true, sendEnabled: true }),
            store: bobStore,
            e2e: makeMockE2e(),
            dropDm: async frame => {
                queueMicrotask(async () => {
                    const packet = {
                        text: frame.content,
                        messageId: frame.message_id,
                        authenticatedFrom: bob,
                        receiveId: String(++recvCounter).padStart(64, 'b'),
                        current: () => true,
                    };
                    if (await desktopHandlers.persist(packet)) await desktopHandlers.ready(packet);
                });
                return true;
            },
            isPeerAllowed: () => true,
            resolvePeer: bobResolvePeer,
            now: () => now,
        });

        let incomingOfferId = null;
        const bobFiles = createDirectFiles({
            getContext: () => ({ ready: true, self: bob, pub: 'B'.repeat(43), epoch: 1, historyEnabled: true, sendEnabled: true }),
            store: bobStore,
            transport: browserTransport,
            resolvePeer: bobResolvePeer,
            history: bobHistory,
            onOffer: offer => { incomingOfferId = offer.transferId; },
            openStreamSink: async () => ({
                async write(offset, bytes) { bobReceivedStream.set(bytes, offset); },
                async close() { bobStreamClosed = true; },
                async abort() {},
            }),
            PC: makePC(),
            now: () => now,
        });

        await desktopDirect.start();
        await browserTransport.start();
        await bobFiles.start();

        // 1. Capabilities include both v1 inline and v4 stream when streamBridge is wired
        expect(desktopDirect.signerCapabilities()).toMatchObject({
            directFileVersion: 1,
            directFileStreamVersion: 1,
        });

        // 2. Prepared legacy ratchet jobs are preserved untouched (never converted!)
        const preparedRes = await desktopDirect.sendAttachment(bob.webId, new Blob(['legacy']), { name: 'a.txt', mime: 'text/plain' }, {
            hasPreparedLegacyJob: true,
        });
        expect(preparedRes).toMatchObject({ ok: false, reason: 'preserve_prepared' });

        // 3. Desktop Alice sends a > 2 MiB OS native file via stream_source_read -> WebRTC v4 -> Browser Bob!
        const sendRes = await desktopDirect.sendNativeFile(bob.webId, {
            fileName: 'desktop-data.zip',
            mimeType: 'application/zip',
        });
        expect(sendRes.ok).toBe(true);

        for (let i = 0; i < 40 && !incomingOfferId; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(incomingOfferId).toBe(sendRes.transferId);

        const acceptRes = await bobFiles.action(incomingOfferId, 'accept');
        expect(acceptRes.ok).toBe(true);

        for (let i = 0; i < 80 && !bobStreamClosed; i++) {
            await new Promise(r => setTimeout(r, 10));
        }
        expect(bobStreamClosed).toBe(true);
        expect(bobReceivedStream).toEqual(nativeBytes);

        for (let i = 0; i < 40 && !desktopDirect.service.list(bob.webId)[0]?.delivered; i++) {
            await new Promise(r => setTimeout(r, 10));
        }
        expect(desktopDirect.service.list(bob.webId)[0]?.delivered).toBe(true);
        await sendRes.nativeSource?.close();

        desktopDirect.stop();
        bobFiles.stop();
        browserTransport.stop();
    });
});
