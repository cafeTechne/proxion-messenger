import { describe, expect, it } from 'vitest';
import { u8ToB64, b64ToU8 } from './util.js';
import { directStreamManifest, directFileControl } from './direct-file-protocol.js';
import {
    DIRECT_STREAM_MAX_BYTES, hashStreamBlock, hashFileStream,
    pumpDirectStream, createDirectStreamConsumer, resumeStreamStart, settleStreamSink,
} from './direct-file-stream.js';
import { createGatewayStreamBridge } from './gateway-stream-bridge.js';
import { alice, bob, now, uuid } from './scripts/direct-file-fixtures.mjs';

function createMockGatewayBackend(initialUploads = new Map(), parts = new Map()) {
    const uploads = new Map(initialUploads);
    const downloads = new Map();
    const openSinks = new Map();
    const openSources = new Map();
    let bridge = null;

    function send(msg) {
        queueMicrotask(async () => {
            const { cmd, req_id } = msg;
            if (cmd === 'stream_source_open') {
                const buf = uploads.get(msg.filename);
                if (!buf) {
                    bridge.handleEvent({ type: 'stream_source_error', req_id, source_id: msg.source_id, code: 'E_INVALID' });
                    return;
                }
                openSources.set(msg.source_id, { filename: msg.filename, bytes: buf });
                bridge.handleEvent({
                    type: 'stream_source_opened', req_id, source_id: msg.source_id,
                    filename: msg.filename, size: buf.byteLength,
                });
                return;
            }
            if (cmd === 'stream_source_read') {
                const src = openSources.get(msg.source_id);
                if (!src) {
                    bridge.handleEvent({ type: 'stream_source_error', req_id, source_id: msg.source_id, code: 'E_AUTH' });
                    return;
                }
                const slice = src.bytes.subarray(msg.offset, msg.offset + msg.length);
                bridge.handleEvent({
                    type: 'stream_source_chunk', req_id, source_id: msg.source_id,
                    offset: msg.offset, bytes: slice.byteLength, data_b64: u8ToB64(slice),
                });
                return;
            }
            if (cmd === 'stream_source_close') {
                openSources.delete(msg.source_id);
                bridge.handleEvent({ type: 'stream_source_closed', req_id, source_id: msg.source_id });
                return;
            }
            if (cmd === 'stream_sink_open') {
                // Part files outlive a session, as the gateway keeps them on disconnect.
                const part = parts.get(msg.transfer_id) || { buf: new Uint8Array(msg.expected_size), high: 0 };
                parts.set(msg.transfer_id, part);
                openSinks.set(msg.transfer_id, {
                    filename: msg.filename,
                    expectedSize: msg.expected_size,
                    buf: part.buf,
                    part,
                });
                bridge.handleEvent({
                    type: 'stream_sink_opened', req_id, transfer_id: msg.transfer_id, target: msg.filename, size: part.high,
                });
                return;
            }
            if (cmd === 'stream_sink_read') {
                const sink = openSinks.get(msg.transfer_id);
                if (!sink) { bridge.handleEvent({ type: 'stream_sink_error', req_id, transfer_id: msg.transfer_id, code: 'E_AUTH' }); return; }
                const slice = sink.buf.subarray(msg.offset, Math.min(sink.part.high, msg.offset + msg.length));
                bridge.handleEvent({ type: 'stream_sink_chunk', req_id, transfer_id: msg.transfer_id, offset: msg.offset, bytes: slice.byteLength, data_b64: u8ToB64(slice) });
                return;
            }
            if (cmd === 'stream_sink_suspend') {
                openSinks.delete(msg.transfer_id);
                bridge.handleEvent({ type: 'stream_sink_suspended', req_id, transfer_id: msg.transfer_id });
                return;
            }
            if (cmd === 'stream_sink_write') {
                const sink = openSinks.get(msg.transfer_id);
                const raw = b64ToU8(msg.data_b64);
                const expectedDigest = await hashStreamBlock(raw);
                if (!sink || expectedDigest !== msg.block_digest) {
                    openSinks.delete(msg.transfer_id);
                    bridge.handleEvent({ type: 'stream_sink_error', req_id, transfer_id: msg.transfer_id, code: 'E_WRITE' });
                    return;
                }
                sink.buf.set(raw, msg.offset);
                sink.part.high = Math.max(sink.part.high, msg.offset + raw.byteLength);
                bridge.handleEvent({
                    type: 'stream_sink_written', req_id, transfer_id: msg.transfer_id,
                    offset: msg.offset, bytes: raw.byteLength,
                });
                return;
            }
            if (cmd === 'stream_sink_finalize') {
                const sink = openSinks.get(msg.transfer_id);
                openSinks.delete(msg.transfer_id);
                downloads.set(sink.filename, sink.buf);
                bridge.handleEvent({
                    type: 'stream_sink_finalized', req_id, transfer_id: msg.transfer_id, filename: sink.filename,
                });
                return;
            }
            if (cmd === 'stream_sink_abort') {
                openSinks.delete(msg.transfer_id);
                parts.delete(msg.transfer_id);
                bridge.handleEvent({ type: 'stream_sink_aborted', req_id, transfer_id: msg.transfer_id });
            }
        });
        return true;
    }

    bridge = createGatewayStreamBridge({ send });
    return { bridge, downloads, openSinks, openSources };
}

describe('gateway-stream-bridge: native 64-bit source & sink streaming over WebRTC v4', () => {
    it('hashes and pumps a multi-MiB file from NativeStreamSource to NativeStreamSink with Merkle verification', async () => {
        const size = 2 * 1024 * 1024 + 131072; // 2.125 MiB (3 blocks @ 1 MiB)
        const original = new Uint8Array(size);
        for (let i = 0; i < original.length; i += 4096) original[i] = (i >> 12) & 0xff;
        original[0] = 0x50; original[1] = 0x4b; // 'PK' zip header (not blocked executable magic)
        original[size - 1] = 0xfe;

        const senderGw = createMockGatewayBackend(new Map([['archive.zip', original]]));
        const receiverGw = createMockGatewayBackend();

        const nativeSource = await senderGw.bridge.openSource({ fileName: 'archive.zip', mimeType: 'application/zip' });
        expect(nativeSource.size).toBe(size);

        // Shared direct-file-stream.js Merkle hasher operates directly on nativeSource.slice()!
        const streamMeta = await hashFileStream(nativeSource);
        const fileManifest = directStreamManifest({
            name: 'archive.zip', mime: 'application/zip', size,
            blockSize: streamMeta.blockSize, blockCount: streamMeta.blockCount,
            rootDigest: streamMeta.rootDigest, kind: 'file', spoiler: false,
        });
        const transferId = uuid('c1');
        const sessionId = uuid('c2');
        const offer = directFileControl({
            v: 4, kind: 'stream-offer', transferId, eventId: uuid('c3'),
            conversationId: 'a'.repeat(64),
            createdAt: now, expiresAt: now + 600000, from: alice, to: bob, file: fileManifest,
        }, { now });

        const nativeSink = await receiverGw.bridge.openSink({
            transferId, fileName: 'archive.zip', expectedSize: size,
        });

        let completed = false;
        const consumer = createDirectStreamConsumer({
            offer, sessionId, sink: nativeSink, startBlock: 0,
            onComplete: () => { completed = true; },
        });

        const fakeChannel = {
            readyState: 'open',
            bufferedAmount: 0,
            send(frame) {
                if (typeof frame === 'string') consumer.push(frame);
                else if (frame instanceof ArrayBuffer) consumer.push(frame.slice(0));
                else consumer.push(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength));
            },
        };

        const pumped = await pumpDirectStream({
            source: nativeSource,
            manifest: streamMeta,
            transferId,
            sessionId,
            channel: fakeChannel,
            startBlock: 0,
            sendManifest: true,
            padFinalFrame: true,
        });
        expect(pumped).toBe(true);
        await nativeSource.close();

        for (let i = 0; i < 40 && !completed; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(completed).toBe(true);
        expect(receiverGw.downloads.get('archive.zip')).toEqual(original);
        expect(senderGw.openSources.size).toBe(0);
        expect(receiverGw.openSinks.size).toBe(0);
    });

    it('supports 64-bit sparse offsets up to 2 TiB and rejects in-flight RPCs on reset()', async () => {
        let lastCmd = null;
        const bridge = createGatewayStreamBridge({
            send(msg) {
                lastCmd = msg;
                if (msg.cmd === 'stream_source_open') {
                    queueMicrotask(() => bridge.handleEvent({
                        type: 'stream_source_opened', req_id: msg.req_id, source_id: msg.source_id,
                        filename: '2tib.zip', size: DIRECT_STREAM_MAX_BYTES,
                    }));
                } else if (msg.cmd === 'stream_source_read') {
                    queueMicrotask(() => bridge.handleEvent({
                        type: 'stream_source_chunk', req_id: msg.req_id, source_id: msg.source_id,
                        offset: msg.offset, bytes: msg.length, data_b64: u8ToB64(new Uint8Array([1, 2, 3, 4])),
                    }));
                }
                return true;
            },
        });

        const src = await bridge.openSource({ fileName: '2tib.zip' });
        expect(src.size).toBe(DIRECT_STREAM_MAX_BYTES);
        const tailStart = DIRECT_STREAM_MAX_BYTES - 4;
        const tailBuf = new Uint8Array(await src.slice(tailStart, DIRECT_STREAM_MAX_BYTES).arrayBuffer());
        expect(lastCmd.offset).toBe(tailStart);
        expect(tailBuf).toEqual(new Uint8Array([1, 2, 3, 4]));

        // Hang next request and reset() -> rejects immediately without leaking timers
        const hangingBridge = createGatewayStreamBridge({ send: () => true });
        const pendingOpen = hangingBridge.openSink({
            transferId: uuid('d1'), fileName: 'x.zip', expectedSize: 16,
        });
        hangingBridge.reset('socket_closed');
        await expect(pendingOpen).rejects.toMatchObject({ code: 'socket_closed' });
    });

    it('keeps a suspended native part and verifies its prefix through the gateway on resume', async () => {
        const blockSize = 1024 * 1024;
        const payload = new Uint8Array(3 * blockSize + 77);
        for (let i = 0; i < payload.length; i++) payload[i] = (i * 7 + 1) & 0xff;
        const manifest = await hashFileStream(new Blob([payload]));
        const file = { size: payload.length, blockSize: manifest.blockSize, blockCount: manifest.blockCount, rootDigest: manifest.rootDigest };
        const parts = new Map();
        const transferId = uuid(9101);
        const first = createMockGatewayBackend(new Map(), parts);
        const sink = await first.bridge.openSink({ transferId, fileName: 'native.zip', expectedSize: payload.length });
        expect(typeof sink.suspend).toBe('function');
        await sink.write(0, payload.subarray(0, blockSize));
        await sink.write(blockSize, payload.subarray(blockSize, 2 * blockSize));
        expect(await settleStreamSink(sink, { keep: true })).toBe('kept');
        expect(first.openSinks.size).toBe(0);
        expect(parts.get(transferId).high).toBe(2 * blockSize);

        // Reconnected page: a fresh bridge reopens the same part file.
        const second = createMockGatewayBackend(new Map(), parts);
        const reopened = await second.bridge.openSink({ transferId, fileName: 'native.zip', expectedSize: payload.length });
        const cursor = { nextBlock: 2, blockDigests: manifest.blockDigests };
        expect(await resumeStreamStart({ sink: reopened, cursor, file })).toBe(2);
        parts.get(transferId).buf[blockSize + 10] ^= 1;
        expect(await resumeStreamStart({ sink: reopened, cursor, file })).toBe(1);
        expect(await resumeStreamStart({ sink: reopened, cursor: { nextBlock: 3, blockDigests: manifest.blockDigests }, file })).toBe(1);
    });
});
