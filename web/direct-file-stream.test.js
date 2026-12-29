import { describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import {
    DIRECT_STREAM_MAX_BYTES, DIRECT_STREAM_2GIB, DIRECT_STREAM_BLOCK_SMALL, DIRECT_STREAM_BLOCK_LARGE,
    DIRECT_STREAM_FRAME_HEADER, DIRECT_STREAM_MIN_PAYLOAD, DIRECT_STREAM_MAX_PAYLOAD,
    directStreamBlockSize, directStreamBlockCount, directStreamFramePayloadSize, directStreamBlockOffset,
    hashStreamBlock, computeMerkleRoot, createFileStreamSource, hashFileStream,
    encodeStreamFrame, decodeStreamFrame, encodeStreamManifestFrame, packBlockDigests,
    pumpDirectStream, createDirectStreamConsumer, createDirectStreamCursors,
    checkStreamStorageHeadroom, createDiskStreamSink, createStreamReceiver, verifiedStreamPrefix,
    resumeStreamStart, createStreamCheckpointer, openStoredStream, createEncryptedStreamSink, readStoredStream, settleStreamSink, DIRECT_STREAM_SEND_MESSAGE_BYTES,
} from './direct-file-stream.js';
import { createDirectFileStore } from './direct-file-store.js';
import { DIRECT_FILE_DATABASE } from './direct-file-db.js';
import {
    DIRECT_STREAM_PREFIX, directStreamManifest, directFileControl, encodeDirectFileControl, decodeDirectFileControl,
} from './direct-file-protocol.js';
import { alice, bob, now, uuid } from './scripts/direct-file-fixtures.mjs';

describe('Tier 2 streaming large-file primitives (2 GiB -> 2 TiB)', () => {
    it('selects 1 MiB blocks up to 2 GiB and 4 MiB blocks up to 2 TiB with 64-bit safe offsets', () => {
        expect(directStreamBlockSize(0)).toBe(DIRECT_STREAM_BLOCK_SMALL);
        expect(directStreamBlockSize(DIRECT_STREAM_2GIB)).toBe(DIRECT_STREAM_BLOCK_SMALL);
        expect(directStreamBlockSize(DIRECT_STREAM_2GIB + 1)).toBe(DIRECT_STREAM_BLOCK_LARGE);
        expect(directStreamBlockSize(DIRECT_STREAM_MAX_BYTES)).toBe(DIRECT_STREAM_BLOCK_LARGE);
        expect(() => directStreamBlockSize(DIRECT_STREAM_MAX_BYTES + 1)).toThrow();

        const blocks2TiB = directStreamBlockCount(DIRECT_STREAM_MAX_BYTES);
        expect(blocks2TiB).toBe(524288); // 2 TiB / 4 MiB
        // Offset past 4 GiB (uint32 ceiling) and at the final 4 MiB block of a 2 TiB file.
        expect(directStreamBlockOffset(2000, DIRECT_STREAM_BLOCK_LARGE)).toBe(2000 * 4 * 1024 * 1024);
        expect(directStreamBlockOffset(blocks2TiB - 1, DIRECT_STREAM_BLOCK_LARGE)).toBe(DIRECT_STREAM_MAX_BYTES - DIRECT_STREAM_BLOCK_LARGE);
        expect(() => directStreamBlockOffset(blocks2TiB + 1, DIRECT_STREAM_BLOCK_LARGE)).toThrow();
    });

    it('negotiates SCTP frame payload size bounded by maxMessageSize', () => {
        expect(directStreamFramePayloadSize(16384)).toBe(DIRECT_STREAM_MIN_PAYLOAD);
        expect(directStreamFramePayloadSize(65536)).toBe(65536 - DIRECT_STREAM_FRAME_HEADER);
        expect(directStreamFramePayloadSize(1024 * 1024)).toBe(DIRECT_STREAM_MAX_PAYLOAD);
    });

    it('encodes and decodes binary stream frames with optional direct-path padding', () => {
        const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
        const plain = encodeStreamFrame(524287, 65536, payload);
        expect(plain.byteLength).toBe(DIRECT_STREAM_FRAME_HEADER + payload.byteLength);
        expect(decodeStreamFrame(plain)).toEqual({ blockIndex: 524287, offsetInBlock: 65536, bytes: payload });

        // Padded frame obscures exact final-chunk length on the wire while decoding exact payload bytes.
        const padded = encodeStreamFrame(0, 0, payload, { padToBytes: 4096 });
        expect(padded.byteLength).toBe(DIRECT_STREAM_FRAME_HEADER + 4096);
        expect(decodeStreamFrame(padded)).toEqual({ blockIndex: 0, offsetInBlock: 0, bytes: payload });
    });

    it('stream-hashes a multi-block file, writes verified blocks to a disk sink, and resumes mid-transfer', async () => {
        const blockSize = 4096;
        const data = new Uint8Array(blockSize * 3 + 777);
        for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 7) & 0xff;
        const source = createFileStreamSource(new Blob([data], { type: 'application/octet-stream' }));
        const manifest = await hashFileStream(source, { blockSize });
        expect(manifest.blockCount).toBe(4);
        expect(manifest.blockDigests).toHaveLength(4);
        expect(manifest.rootDigest).toMatch(/^[a-f0-9]{64}$/);

        const disk = new Uint8Array(data.length);
        let closed = false;
        const sink = {
            write: vi.fn(async (offset, bytes) => { disk.set(bytes, offset); }),
            close: vi.fn(async () => { closed = true; }),
            abort: vi.fn(async () => {}),
        };

        // Receive first 2 blocks, then simulate reload and resume from block 2.
        const first = createStreamReceiver({ size: data.length, blockSize, rootDigest: manifest.rootDigest, blockDigests: manifest.blockDigests, sink });
        for (let b = 0; b < 2; b++) {
            const slice = await source.readSlice(b * blockSize, blockSize);
            await first.pushFrame(encodeStreamFrame(b, 0, slice.subarray(0, 2048)));
            const res = await first.pushFrame(encodeStreamFrame(b, 2048, slice.subarray(2048)));
            expect(res.blockVerified).toBe(true);
        }
        expect(first.cursor()).toEqual({ nextBlock: 2, blockCount: 4, bytes: 2 * blockSize });

        const resumed = createStreamReceiver({
            size: data.length, blockSize, rootDigest: manifest.rootDigest, blockDigests: manifest.blockDigests,
            sink, startBlock: first.cursor().nextBlock,
        });
        for (let b = 2; b < 4; b++) {
            const offset = b * blockSize;
            const len = Math.min(blockSize, data.length - offset);
            const slice = await source.readSlice(offset, len);
            const res = await resumed.pushFrame(encodeStreamFrame(b, 0, slice, { padToBytes: blockSize }));
            expect(res.blockVerified).toBe(true);
        }
        const done = await resumed.finalize();
        expect(done).toEqual({ verified: true, size: data.length, rootDigest: manifest.rootDigest, blockCount: 4 });
        expect(closed).toBe(true);
        expect(disk).toEqual(data);
    });

    it('rejects a tampered block before writing it to the disk sink', async () => {
        const blockSize = 4096;
        const data = new Uint8Array(blockSize * 2).fill(0x41);
        const manifest = await hashFileStream(new Blob([data]), { blockSize });
        const sink = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
        const receiver = createStreamReceiver({ size: data.length, blockSize, rootDigest: manifest.rootDigest, blockDigests: manifest.blockDigests, sink });
        const bad = new Uint8Array(blockSize).fill(0x41);
        bad[100] ^= 0xff;
        await expect(receiver.pushFrame(encodeStreamFrame(0, 0, bad))).rejects.toThrow(/integrity/i);
        expect(sink.write).not.toHaveBeenCalled();
    });

    it('enforces OPFS storage headroom upfront and allows FileSystemFileHandle sinks to bypass origin quota', async () => {
        const tightStorage = { estimate: async () => ({ quota: 100 * 1024 * 1024, usage: 50 * 1024 * 1024 }) };
        const check = await checkStreamStorageHeadroom(200 * 1024 * 1024, { storage: tightStorage });
        expect(check).toMatchObject({ ok: false, reason: 'storage_quota_exceeded' });
        await expect(createDiskStreamSink({ expectedSize: 200 * 1024 * 1024, fileName: 'big.bin', storage: tightStorage }))
            .rejects.toMatchObject({ code: 'storage_quota_exceeded' });

        // User-chosen FileSystemFileHandle writes directly to OS disk and is not blocked by origin quota.
        const writes = [];
        const handle = {
            createWritable: vi.fn(async () => ({
                seek: async offset => writes.push({ seek: offset }),
                write: async bytes => writes.push({ len: bytes.byteLength }),
                close: vi.fn(async () => {}),
                abort: vi.fn(async () => {}),
            })),
        };
        const sink = await createDiskStreamSink({ handle, expectedSize: DIRECT_STREAM_MAX_BYTES, startOffset: 4 * 1024 * 1024, storage: tightStorage });
        expect(handle.createWritable).toHaveBeenCalledWith({ keepExistingData: true });
        await sink.write(4 * 1024 * 1024, new Uint8Array(16));
        await sink.close();
        expect(writes).toEqual([{ seek: 4 * 1024 * 1024 }, { len: 16 }]);
    });

    it('validates and round-trips v4 streaming controls for 2 GiB and 2 TiB manifests', async () => {
        const rootDigest = await computeMerkleRoot([await hashStreamBlock(new Uint8Array([1, 2, 3]))]);
        const manifest2TiB = directStreamManifest({
            name: 'archive.zip', mime: 'application/zip',
            size: DIRECT_STREAM_MAX_BYTES, blockSize: DIRECT_STREAM_BLOCK_LARGE,
            blockCount: 524288, rootDigest, kind: 'file', spoiler: false,
        });
        expect(manifest2TiB).not.toBeNull();
        expect(directStreamManifest({ ...manifest2TiB, size: DIRECT_STREAM_MAX_BYTES + 1 })).toBeNull();
        expect(directStreamManifest({ ...manifest2TiB, blockCount: 524287 })).toBeNull();

        const offer = directFileControl({
            v: 4, kind: 'stream-offer', eventId: uuid(1), transferId: uuid(2),
            conversationId: 'a'.repeat(64), from: alice, to: bob,
            createdAt: now, expiresAt: now + 3600000, file: manifest2TiB,
        }, { now });
        expect(offer).not.toBeNull();
        const encoded = encodeDirectFileControl(offer, { now });
        expect(encoded.startsWith(DIRECT_STREAM_PREFIX)).toBe(true);
        expect(decodeDirectFileControl(encoded, { now })).toEqual(offer);
    });

    it('pumps manifest and padded blocks with backpressure, persists compact cursors in IDB v6, and resumes after reload', async () => {
        const dbApi = new IDBFactory();
        const store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange });
        const blockSize = 4096;
        const payload = new Uint8Array(blockSize * 4 + 321);
        for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 13) & 0xff;
        const blob = new Blob([payload], { type: 'application/zip' });
        const manifest = await hashFileStream(blob, { blockSize });
        const offer = {
            v: 4, kind: 'stream-offer', eventId: uuid(10), transferId: uuid(11),
            conversationId: 'b'.repeat(64), from: alice, to: bob,
            createdAt: now, expiresAt: now + 3600000,
            file: { name: 'bundle.zip', mime: 'application/zip', size: payload.length, blockSize, blockCount: manifest.blockCount, rootDigest: manifest.rootDigest, kind: 'file', spoiler: false },
        };
        const sessionId = uuid(12);
        await store.streams.begin({ offer, self: bob, sessionId, sinkMode: 'handle', fileName: 'bundle.zip' });
        // Ensure v1 inline checkpoints usage is completely isolated from v4 stream cursors.
        expect(await store.checkpoints.usage(bob)).toMatchObject({ count: 0 });

        const disk = new Uint8Array(payload.length);
        let closed = false;
        const makeSink = () => ({
            write: vi.fn(async (offset, bytes) => { disk.set(bytes, offset); }),
            close: vi.fn(async () => { closed = true; }),
            abort: vi.fn(async () => {}),
        });

        let completedResult = null;
        const firstConsumer = createDirectStreamConsumer({
            offer, sessionId, sink: makeSink(), cursorStore: store.streams, self: bob,
            onComplete: res => { completedResult = res; },
        });

        // Simulate backpressure + abort after 2 verified blocks.
        let stopAfterTwo = true;
        const channel1 = new EventTarget();
        Object.assign(channel1, {
            readyState: 'open', bufferedAmount: 0, sent: [],
            send(frame) {
                this.sent.push(frame);
                this.bufferedAmount += typeof frame === 'string' ? frame.length : frame.byteLength;
                // Auto-drain asynchronously to exercise waitChannelCapacity.
                queueMicrotask(() => { this.bufferedAmount = 0; this.dispatchEvent(new Event('bufferedamountlow')); });
            },
        });
        await pumpDirectStream({
            source: blob, manifest, transferId: offer.transferId, sessionId, channel: channel1,
            maxMessageSize: 32768, bufferLimit: 20000, padFinalFrame: true,
            current: () => !(stopAfterTwo && channel1.sent.length >= 4), // 1 manifest frame + 3 data frames -> >=2 blocks
        });
        for (const frame of channel1.sent) {
            await firstConsumer.push(frame);
            if (firstConsumer.cursor().nextBlock >= 2) break;
        }

        // Simulate recipient reload: load compact cursor from IDB (zero raw file bytes stored in IDB).
        const loaded = await store.streams.load({ offer, self: bob });
        expect(loaded.nextBlock).toBeGreaterThanOrEqual(2);
        expect(loaded.completed).toBe(false);
        expect(loaded.blockDigests).toEqual(manifest.blockDigests);

        // Resume from loaded.nextBlock without resending the manifest!
        stopAfterTwo = false;
        const resumedConsumer = createDirectStreamConsumer({
            offer, sessionId, sink: makeSink(), cursorStore: store.streams, self: bob,
            initialDigests: loaded.blockDigests, startBlock: loaded.nextBlock,
            onComplete: res => { completedResult = res; },
        });
        const channel2 = new EventTarget();
        Object.assign(channel2, {
            readyState: 'open', bufferedAmount: 0, sent: [],
            send(frame) { this.sent.push(frame); },
        });
        const ok = await pumpDirectStream({
            source: blob, manifest, transferId: offer.transferId, sessionId, channel: channel2,
            startBlock: loaded.nextBlock, sendManifest: false, maxMessageSize: 32768, padFinalFrame: true,
        });
        expect(ok).toBe(true);
        for (const frame of channel2.sent) await resumedConsumer.push(frame);

        expect(completedResult).toEqual({ verified: true, size: payload.length, rootDigest: manifest.rootDigest, blockCount: manifest.blockCount });
        expect(closed).toBe(true);
        expect(disk).toEqual(payload);
        const finalCursor = await store.streams.load({ offer, self: bob });
        expect(finalCursor).toMatchObject({ completed: true, nextBlock: manifest.blockCount });
    });

    it('rejects a forged block-digest manifest frame before writing any block to disk', async () => {
        const blockSize = 4096;
        const data = new Uint8Array(blockSize * 2).fill(0x22);
        const manifest = await hashFileStream(new Blob([data]), { blockSize });
        const offer = {
            v: 4, kind: 'stream-offer', eventId: uuid(20), transferId: uuid(21),
            conversationId: 'c'.repeat(64), from: alice, to: bob,
            createdAt: now, expiresAt: now + 3600000,
            file: { name: 'bad.zip', mime: 'application/zip', size: data.length, blockSize, blockCount: manifest.blockCount, rootDigest: manifest.rootDigest, kind: 'file', spoiler: false },
        };
        const sink = { write: vi.fn(), close: vi.fn(), abort: vi.fn(async () => {}) };
        let errorReason = null;
        const consumer = createDirectStreamConsumer({ offer, sessionId: uuid(22), sink, onError: r => { errorReason = r; } });
        const forgedPacked = packBlockDigests(manifest.blockDigests);
        forgedPacked[0] ^= 0xff;
        expect(await consumer.push(encodeStreamManifestFrame(0, forgedPacked.byteLength, forgedPacked))).toBe(false);
        expect(errorReason).toBe('invalid_frame');
        expect(sink.write).not.toHaveBeenCalled();
        expect(sink.abort).toHaveBeenCalledTimes(1);
    });
});

describe('R564 room stream cursors and verified resume', () => {
    const blockSize = 4096;
    async function fixture(fill = 0x31) {
        const data = new Uint8Array(blockSize * 3 + 100);
        for (let i = 0; i < data.length; i++) data[i] = (i * 31 + fill) & 0xff;
        const manifest = await hashFileStream(new Blob([data]), { blockSize });
        const file = { name: 'r.zip', mime: 'application/zip', size: data.length, blockSize, blockCount: manifest.blockCount, rootDigest: manifest.rootDigest, kind: 'file', spoiler: false };
        return { data, manifest, file };
    }
    const rawRows = dbApi => new Promise((resolve, reject) => {
        const open = dbApi.open(DIRECT_FILE_DATABASE);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const req = open.result.transaction('checkpoints').objectStore('checkpoints').getAll();
            req.onsuccess = () => { open.result.close(); resolve(req.result); };
        };
    });

    it('domain-separates room cursors while keeping DM cursor keys unchanged', async () => {
        const dbApi = new IDBFactory();
        const store = createDirectFileStore({ dbApi, keyRange: IDBKeyRange });
        const { file } = await fixture();
        const transferId = uuid(501);
        const dmOffer = { v: 4, kind: 'stream-offer', transferId, from: alice, to: bob, file };
        const roomOffer = { v: 1, kind: 'room-offer', mode: 'stream', roomId: 'room-x', transferId, from: alice, file };
        await store.streams.begin({ offer: dmOffer, self: bob, sessionId: uuid(502) });
        await store.streams.begin({ offer: roomOffer, self: bob, sessionId: uuid(503) });
        const keys = (await rawRows(dbApi)).map(r => r.key).filter(k => k.includes(transferId)).sort();
        expect(keys).toEqual([
            JSON.stringify([JSON.stringify(['proxion-direct-file-stream-v4', bob.webId, bob.deviceId, alice.webId, alice.deviceId]), transferId]),
            JSON.stringify([JSON.stringify(['proxion-room-direct-file-stream-v1', bob.webId, bob.deviceId, 'room-x', alice.webId, alice.deviceId]), transferId]),
        ]);
        await store.streams.drop({ offer: roomOffer, self: bob });
        expect(await store.streams.load({ offer: roomOffer, self: bob })).toBeNull();
        expect((await store.streams.load({ offer: dmOffer, self: bob })).sessionId).toBe(uuid(502));
    });

    it('does not let completed downloads use up the active cursor limit', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const { file, manifest } = await fixture();
        const packed = packBlockDigests(manifest.blockDigests);
        const offerN = n => ({ v: 4, kind: 'stream-offer', transferId: uuid(700 + n), from: alice, to: bob, file });
        for (let n = 0; n < 16; n++) {
            const sessionId = uuid(800 + n);
            await store.streams.begin({ offer: offerN(n), self: bob, sessionId });
            await store.streams.setManifest({ offer: offerN(n), self: bob, sessionId, packedDigests: packed });
            await store.streams.complete({ offer: offerN(n), self: bob, sessionId });
        }
        await store.streams.begin({ offer: offerN(16), self: bob, sessionId: uuid(816) });
        const done = await store.streams.load({ offer: offerN(0), self: bob });
        expect(done).toMatchObject({ completed: true, nextBlock: file.blockCount, packedDigests: null });
        expect(done.completedAt).toEqual(expect.any(Number));
    });

    it('lists transfer ids from every account sharing the device', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const { file } = await fixture();
        const dm = { v: 4, kind: 'stream-offer', transferId: uuid(1201).toUpperCase(), from: alice, to: bob, file };
        const room = { v: 1, kind: 'room-offer', mode: 'stream', roomId: 'r', transferId: uuid(1202), from: bob, file };
        await store.streams.begin({ offer: dm, self: bob, sessionId: uuid(1203) });
        await store.streams.begin({ offer: room, self: alice, sessionId: uuid(1204) });
        expect(await store.streams.transferIds()).toEqual(new Set([uuid(1201), uuid(1202)]));
    });

    it('keeps every completion marker, so no saved file loses its record', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const { file } = await fixture();
        const offerN = n => ({ v: 1, kind: 'room-offer', mode: 'stream', roomId: 'room-cap', transferId: uuid(900 + n), from: alice, file });
        for (let n = 0; n < 70; n++) {
            await store.streams.begin({ offer: offerN(n), self: bob, sessionId: uuid(1000 + n) });
            await store.streams.complete({ offer: offerN(n), self: bob, sessionId: uuid(1000 + n) });
        }
        expect((await store.streams.load({ offer: offerN(0), self: bob })).completed).toBe(true);
        expect((await store.streams.load({ offer: offerN(69), self: bob })).completed).toBe(true);
    });

    it('rebinds a cursor to a new session only at or below its verified block', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const { file, manifest } = await fixture();
        const offer = { v: 1, kind: 'room-offer', mode: 'stream', roomId: 'room-y', transferId: uuid(511), from: alice, file };
        const first = uuid(512), second = uuid(513);
        await store.streams.begin({ offer, self: bob, sessionId: first });
        await expect(store.streams.resume({ offer, self: bob, sessionId: second, nextBlock: 1 })).rejects.toThrow();
        await store.streams.setManifest({ offer, self: bob, sessionId: first, packedDigests: packBlockDigests(manifest.blockDigests) });
        await store.streams.advance({ offer, self: bob, sessionId: first, nextBlock: 2 });
        await expect(store.streams.resume({ offer, self: bob, sessionId: second, nextBlock: 3 })).rejects.toThrow();
        await store.streams.resume({ offer, self: bob, sessionId: second, nextBlock: 1 });
        await expect(store.streams.advance({ offer, self: bob, sessionId: first, nextBlock: 3 })).rejects.toThrow();
        await store.streams.advance({ offer, self: bob, sessionId: second, nextBlock: 2 });
        expect(await store.streams.load({ offer, self: bob })).toMatchObject({ sessionId: second, nextBlock: 2, blockDigests: manifest.blockDigests });
    });

    it('commits written blocks on checkpoint and suspend so they survive the writer', async () => {
        let committed = new Uint8Array(0);
        const opens = [];
        const handle = {
            async getFile() { return new Blob([committed]); },
            async createWritable({ keepExistingData }) {
                opens.push(keepExistingData);
                let pending = keepExistingData ? committed.slice() : new Uint8Array(0), at = 0;
                return {
                    async seek(o) { at = o; },
                    async write(b) { const next = new Uint8Array(Math.max(pending.length, at + b.length)); next.set(pending); next.set(b, at); pending = next; },
                    async close() { committed = pending; },
                    async abort() {},
                };
            },
        };
        const sink = await createDiskStreamSink({ handle });
        await sink.write(0, new Uint8Array([1, 2]));
        expect((await sink.committed()).size).toBe(0);
        await sink.checkpoint();
        await sink.write(2, new Uint8Array([3]));
        expect(new Uint8Array(await (await sink.committed()).arrayBuffer())).toEqual(new Uint8Array([1, 2]));
        await sink.suspend();
        expect(new Uint8Array(await (await sink.committed()).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
        expect(opens).toEqual([false, true]);
    });

    it('counts only leading blocks that verify against the stored digests', async () => {
        const { data, manifest, file } = await fixture();
        const args = { file, blockDigests: manifest.blockDigests };
        expect(await verifiedStreamPrefix({ ...args, source: new Blob([data]) })).toBe(4);
        expect(await verifiedStreamPrefix({ ...args, source: new Blob([data]), upTo: 2 })).toBe(2);
        expect(await verifiedStreamPrefix({ ...args, source: new Blob([data.slice(0, blockSize * 2 + 10)]) })).toBe(2);
        const damaged = data.slice(); damaged[blockSize + 3] ^= 1;
        expect(await verifiedStreamPrefix({ ...args, source: new Blob([damaged]) })).toBe(1);
        expect(await verifiedStreamPrefix({ ...args, source: new Blob([data]), current: () => false })).toBe(0);
        expect(await verifiedStreamPrefix({ ...args, source: new Blob([data]), blockDigests: [] })).toBe(0);
    });

    it('accepts a repeated manifest only when it matches the resumed digests', async () => {
        const { data, manifest, file } = await fixture();
        const offer = { transferId: uuid(521), file };
        const sessionId = uuid(522);
        const run = async packed => {
            const disk = new Uint8Array(data.length);
            let done = null, error = null;
            const consumer = createDirectStreamConsumer({
                offer, sessionId, initialDigests: manifest.blockDigests, startBlock: 2,
                sink: { write: async (o, b) => disk.set(b, o), close: async () => {}, abort: async () => {} },
                onComplete: r => { done = r; }, onError: r => { error = r; },
            });
            await consumer.push(encodeStreamManifestFrame(0, packed.byteLength, packed));
            const channel = { readyState: 'open', bufferedAmount: 0, sent: [], send(f) { this.sent.push(f); }, addEventListener() {} };
            await pumpDirectStream({ source: new Blob([data]), manifest, transferId: offer.transferId, sessionId, channel, startBlock: 2, sendManifest: false });
            for (const frame of channel.sent) await consumer.push(frame);
            return { done, error, disk };
        };
        const ok = await run(packBlockDigests(manifest.blockDigests));
        expect(ok.error).toBeNull();
        expect(ok.done).toMatchObject({ verified: true });
        expect(ok.disk.subarray(blockSize * 2)).toEqual(data.subarray(blockSize * 2));
        const forged = packBlockDigests(manifest.blockDigests); forged[40] ^= 1;
        const bad = await run(forged);
        expect(bad.error).toBe('invalid_frame');
        expect(bad.done).toBeNull();
    });
});

describe('R565 shared stream resume helpers', () => {
    const blockSize = 4096;
    async function fixture() {
        const data = new Uint8Array(blockSize * 4 + 9);
        for (let i = 0; i < data.length; i++) data[i] = (i * 7 + 3) & 0xff;
        const manifest = await hashFileStream(new Blob([data]), { blockSize });
        return { data, file: { size: data.length, blockSize, blockCount: manifest.blockCount, rootDigest: manifest.rootDigest }, digests: manifest.blockDigests };
    }

    it('clips a cursor to the committed prefix and trusts write-through sinks', async () => {
        const { data, file, digests } = await fixture();
        const cursor = { nextBlock: 3, blockDigests: digests };
        const damaged = data.slice(); damaged[blockSize * 2 + 1] ^= 1;
        expect(await resumeStreamStart({ sink: { committed: async () => new Blob([data]) }, cursor, file })).toBe(3);
        expect(await resumeStreamStart({ sink: { committed: async () => new Blob([damaged]) }, cursor, file })).toBe(2);
        expect(await resumeStreamStart({ sink: { committed: async () => null }, cursor, file })).toBe(0);
        expect(await resumeStreamStart({ sink: { committed: async () => { throw Error('gone'); } }, cursor, file })).toBe(0);
        expect(await resumeStreamStart({ sink: { committed: async () => new Blob([data]) }, cursor: { nextBlock: 3 }, file })).toBe(0);
        expect(await resumeStreamStart({ sink: { write() {} }, cursor, file })).toBe(3);
        expect(await resumeStreamStart({ sink: { committed: async () => new Blob([data]) }, cursor: null, file })).toBe(0);
    });

    it('checkpoints at doubling intervals above a minimum and never at the end', async () => {
        const checkpoint = vi.fn(async () => {});
        const file = { size: 1000, blockSize: 10 };
        const after = createStreamCheckpointer({ sink: { checkpoint }, file, minBytes: 100 });
        const at = [];
        for (let bytes = 10; bytes <= 1000; bytes += 10) if (await after({ bytes })) at.push(bytes);
        expect(at).toEqual([100, 200, 400, 800]);
        const resumed = createStreamCheckpointer({ sink: { checkpoint }, file, startBlock: 30, minBytes: 100 });
        expect(await resumed({ bytes: 400 })).toBe(false);
        expect(await resumed({ bytes: 600 })).toBe(true);
        expect(await createStreamCheckpointer({ sink: {}, file, minBytes: 1 })({ bytes: 500 })).toBe(false);
    });

    it('keeps a suspendable sink and otherwise discards it', async () => {
        const sink = () => ({ suspend: vi.fn(async () => {}), abort: vi.fn(async () => {}) });
        const kept = sink();
        expect(await settleStreamSink(kept, { keep: true })).toBe('kept');
        expect(kept.abort).not.toHaveBeenCalled();
        const dropped = sink();
        expect(await settleStreamSink(dropped, { keep: false })).toBe('discarded');
        expect(dropped.suspend).not.toHaveBeenCalled();
        const broken = { suspend: vi.fn(async () => { throw Error('io'); }), abort: vi.fn(async () => {}) };
        expect(await settleStreamSink(broken, { keep: true })).toBe('discarded');
        expect(broken.abort).toHaveBeenCalledTimes(1);
        expect(await settleStreamSink({ abort: vi.fn(async () => {}) }, { keep: true })).toBe('discarded');
        expect(await settleStreamSink(null)).toBe('none');
    });
});

describe('stream pump message size', () => {
    it('never sends messages above 64 KiB even when the peer advertises 256 KiB', async () => {
        const data = new Uint8Array(1024 * 1024 + 5).fill(7);
        const manifest = await hashFileStream(new Blob([data]));
        const channel = { readyState: 'open', bufferedAmount: 0, sent: [], send(f) { this.sent.push(f); }, addEventListener() {} };
        expect(await pumpDirectStream({ source: new Blob([data]), manifest, transferId: uuid(601), sessionId: uuid(602), channel, maxMessageSize: 262144 })).toBe(true);
        const sizes = channel.sent.map(f => typeof f === 'string' ? f.length : f.byteLength);
        expect(Math.max(...sizes)).toBe(DIRECT_STREAM_SEND_MESSAGE_BYTES);
    });
});

describe('openStoredStream', () => {
    it('decrypts block by block without building a Blob and matches the Blob route', async () => {
        const key = crypto.getRandomValues(new Uint8Array(32)), size = 5 * 1024 * 1024 + 123;
        const plain = new Uint8Array(size).map((_, i) => (i * 31) & 255);
        let disk = new Uint8Array(0);
        const inner = {
            async write(offset, bytes) { if (disk.length < offset + bytes.length) { const g = new Uint8Array(offset + bytes.length); g.set(disk); disk = g; } disk.set(bytes, offset); },
            async committed() { return { size: disk.length, slice: (a, b) => new Blob([disk.slice(a, b)]) }; },
        };
        const sink = createEncryptedStreamSink(inner, { rawKey: key, fileId: 'f', expectedSize: size });
        await sink.write(0, plain);
        const file = { size: disk.length, slice: (a, b) => new Blob([disk.slice(a, b)]) };
        const lazy = await openStoredStream(file, { fileKey: key, fileId: 'f', size, type: 'x/y' });
        expect(lazy.lazyStored).toBe(true);
        const reader = lazy.stream().getReader();
        const sizes = []; let got = new Uint8Array(0);
        for (;;) { const { done, value } = await reader.read(); if (done) break; sizes.push(value.length); const g = new Uint8Array(got.length + value.length); g.set(got); g.set(value, got.length); got = g; }
        expect(Math.max(...sizes)).toBeLessThanOrEqual(4 * 1024 * 1024);
        expect(sizes.length).toBe(2);
        expect(got).toEqual(plain);
        const blob = await readStoredStream(file, { fileKey: key, fileId: 'f', size, type: 'x/y' });
        expect(blob.size).toBe(size);
        expect(await openStoredStream({ size: 5 }, { fileKey: key, size })).toBeNull();
    }, 90000);
});
