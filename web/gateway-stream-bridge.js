// Client-side WebSocket RPC bridge for owner-only 64-bit native disk streaming
// (`stream_sink_*` and `stream_source_*` in `_gateway_stream_sink.py`, up to 2 TiB).
// Exposes:
//   1. `openSink(...)` -> a `createDiskStreamSink`-compatible sink (`write`, `close`, `abort`)
//   2. `openSource(...)` -> a `Blob`-compatible `{ size, name, type, slice(start, end) }`
//      handle so `hashFileStream` and `pumpDirectStream` in `direct-file-stream.js`
//      hash and transmit 2 TiB native files with zero full-file RAM buffering.
import { u8ToB64, b64ToU8 } from './util.js';
import {
    DIRECT_STREAM_MAX_BYTES, createGatewayStreamSink, hashStreamBlock,
} from './direct-file-stream.js';

export const GATEWAY_STREAM_MAX_SLICE_BYTES = 4 * 1024 * 1024; // 4 MiB

const STREAM_REPLY_TYPES = new Set([
    'stream_sink_opened',
    'stream_sink_written',
    'stream_sink_finalized',
    'stream_sink_aborted',
    'stream_sink_chunk',
    'stream_sink_suspended',
    'stream_sink_error',
    'stream_source_opened',
    'stream_source_chunk',
    'stream_source_closed',
    'stream_source_error',
]);

export function createGatewayStreamBridge({
    send,
    isAvailable = () => true,
    timeoutMs = 15000,
    uuid = () => crypto.randomUUID(),
}) {
    if (typeof send !== 'function') throw Error('Gateway stream bridge requires send');
    const pending = new Map(); // reqId -> { resolve, reject, timer }

    function request(cmd, payload) {
        if (!isAvailable()) {
            return Promise.reject(Object.assign(Error('Gateway stream bridge unavailable'), { code: 'unavailable' }));
        }
        const reqId = uuid();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (!pending.delete(reqId)) return;
                reject(Object.assign(Error(`Gateway stream timeout: ${cmd}`), { code: 'timeout' }));
            }, timeoutMs);
            pending.set(reqId, { resolve, reject, timer });
            try {
                const sent = send({ cmd, req_id: reqId, ...payload });
                if (sent === false) {
                    clearTimeout(timer);
                    pending.delete(reqId);
                    reject(Object.assign(Error(`Gateway stream send refused: ${cmd}`), { code: 'unavailable' }));
                }
            } catch (err) {
                clearTimeout(timer);
                pending.delete(reqId);
                reject(err);
            }
        });
    }

    function handleEvent(event) {
        if (!event || typeof event !== 'object' || !STREAM_REPLY_TYPES.has(event.type)) return false;
        const reqId = event.req_id;
        const entry = typeof reqId === 'string' ? pending.get(reqId) : null;
        if (!entry) return true;
        clearTimeout(entry.timer);
        pending.delete(reqId);
        if (event.type.endsWith('_error')) {
            const err = Object.assign(Error(event.message || event.code || 'Gateway stream error'), {
                code: event.code || 'storage_failed',
            });
            entry.reject(err);
        } else {
            entry.resolve(event);
        }
        return true;
    }

    async function openSink({ transferId, fileName, expectedSize }) {
        if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > DIRECT_STREAM_MAX_BYTES) {
            throw Object.assign(Error('Invalid expectedSize'), { code: 'file_too_large' });
        }
        const opened = await request('stream_sink_open', {
            transfer_id: transferId,
            filename: fileName,
            expected_size: expectedSize,
        });
        // Part-file length as of opening, plus bytes written since.
        let partSize = Number.isSafeInteger(opened.size) && opened.size >= 0 ? opened.size : 0;
        return createGatewayStreamSink({
            transferId,
            fileName: opened.target || fileName,
            expectedSize,
            writeChunk: async ({ offset, bytes }) => {
                const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
                for (let pos = 0; pos < raw.byteLength; pos += GATEWAY_STREAM_MAX_SLICE_BYTES) {
                    const part = raw.subarray(pos, Math.min(raw.byteLength, pos + GATEWAY_STREAM_MAX_SLICE_BYTES));
                    const digest = await hashStreamBlock(part);
                    await request('stream_sink_write', {
                        transfer_id: transferId,
                        offset: offset + pos,
                        data_b64: u8ToB64(part),
                        block_digest: digest,
                    });
                    partSize = Math.max(partSize, offset + pos + part.byteLength);
                }
            },
            readChunk: async ({ offset, length }) => {
                const out = new Uint8Array(length);
                let filled = 0;
                while (filled < length) {
                    const want = Math.min(GATEWAY_STREAM_MAX_SLICE_BYTES, length - filled);
                    const reply = await request('stream_sink_read', { transfer_id: transferId, offset: offset + filled, length: want });
                    const bytes = b64ToU8(reply.data_b64 || '');
                    out.set(bytes, filled);
                    filled += bytes.byteLength;
                    if (bytes.byteLength < want) return out.subarray(0, filled);
                }
                return out;
            },
            storedSize: async () => partSize,
            suspendSink: async () => {
                await request('stream_sink_suspend', { transfer_id: transferId }).catch(() => {});
            },
            finalizeSink: async () => {
                await request('stream_sink_finalize', { transfer_id: transferId });
            },
            abortSink: async () => {
                await request('stream_sink_abort', { transfer_id: transferId }).catch(() => {});
            },
        });
    }

    async function openSource({ sourceId = uuid(), fileName, mimeType = 'application/octet-stream' }) {
        const opened = await request('stream_source_open', {
            source_id: sourceId,
            filename: fileName,
        });
        const totalSize = opened.size;
        if (!Number.isSafeInteger(totalSize) || totalSize < 0 || totalSize > DIRECT_STREAM_MAX_BYTES) {
            await request('stream_source_close', { source_id: sourceId }).catch(() => {});
            throw Object.assign(Error('Invalid native source size'), { code: 'file_too_large' });
        }
        let closed = false;

        async function readRange(start, end) {
            if (closed) throw Object.assign(Error('Native stream source closed'), { code: 'source_missing' });
            const safeStart = Math.max(0, Math.min(totalSize, Math.trunc(start)));
            const safeEnd = Math.max(safeStart, Math.min(totalSize, Math.trunc(end)));
            const totalLen = safeEnd - safeStart;
            if (totalLen === 0) return new Uint8Array(0);

            if (totalLen <= GATEWAY_STREAM_MAX_SLICE_BYTES) {
                const res = await request('stream_source_read', {
                    source_id: sourceId,
                    offset: safeStart,
                    length: totalLen,
                });
                const bytes = b64ToU8(res.data_b64 || '');
                if (bytes.byteLength !== totalLen) {
                    throw Object.assign(Error('Short read from gateway stream source'), { code: 'source_missing' });
                }
                return bytes;
            }

            const out = new Uint8Array(totalLen);
            let written = 0;
            while (written < totalLen) {
                const step = Math.min(GATEWAY_STREAM_MAX_SLICE_BYTES, totalLen - written);
                const res = await request('stream_source_read', {
                    source_id: sourceId,
                    offset: safeStart + written,
                    length: step,
                });
                const part = b64ToU8(res.data_b64 || '');
                if (part.byteLength !== step) {
                    throw Object.assign(Error('Short read from gateway stream source'), { code: 'source_missing' });
                }
                out.set(part, written);
                written += step;
            }
            return out;
        }

        return {
            sourceId,
            name: opened.filename || fileName,
            size: totalSize,
            type: mimeType,
            async readSlice(offset, length) {
                if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
                    || offset < 0 || length < 0 || offset + length > totalSize) {
                    throw Object.assign(Error('Stream slice out of bounds'), { code: 'file_invalid' });
                }
                return readRange(offset, offset + length);
            },
            slice(start = 0, end = totalSize) {
                const safeStart = Math.max(0, Math.min(totalSize, Math.trunc(start)));
                const safeEnd = Math.max(safeStart, Math.min(totalSize, Math.trunc(end)));
                return {
                    size: safeEnd - safeStart,
                    async arrayBuffer() {
                        const u8 = await readRange(safeStart, safeEnd);
                        return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
                    },
                };
            },
            async close() {
                if (closed) return;
                closed = true;
                await request('stream_source_close', { source_id: sourceId }).catch(() => {});
            },
        };
    }

    function reset(reason = 'disconnected') {
        for (const [, entry] of pending) {
            clearTimeout(entry.timer);
            entry.reject(Object.assign(Error(`Gateway stream reset: ${reason}`), { code: reason }));
        }
        pending.clear();
    }

    return {
        handleEvent,
        openSink,
        openSource,
        reset,
    };
}
