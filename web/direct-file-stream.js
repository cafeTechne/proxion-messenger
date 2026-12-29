// Tier 2 streaming large-file primitives (2 GiB in browsers, up to 2 TiB on
// disk-backed/native sinks). Zero full-file RAM buffering: hashes and verifies
// fixed blocks with WebCrypto SHA-256 into a domain-separated Merkle root,
// streams directly from File/disk offsets to File System Access / OPFS / native
// sinks, and uses 64-bit safe block/offset math throughout.
import { isBlockedMagic } from './e2e-secondary.js';
import { directFileTransaction } from './direct-file-db.js';
import { createOpfsStreamSink, inPlaceStreamSupported } from './opfs-stream-sink.js';
import { b64u, unb64u } from './applock-vault.js';
import { askPersistence } from './storage-persist.js';

export const DIRECT_STREAM_MAX_BYTES = 2 * 1024 * 1024 * 1024 * 1024; // 2 TiB (< Number.MAX_SAFE_INTEGER)
export const DIRECT_STREAM_2GIB = 2 * 1024 * 1024 * 1024;
export const DIRECT_STREAM_BLOCK_SMALL = 1024 * 1024; // 1 MiB blocks for <= 2 GiB
export const DIRECT_STREAM_BLOCK_LARGE = 4 * 1024 * 1024; // 4 MiB blocks for > 2 GiB up to 2 TiB
export const DIRECT_STREAM_FRAME_HEADER = 16;
export const DIRECT_STREAM_MIN_PAYLOAD = 16368;
export const DIRECT_STREAM_MAX_PAYLOAD = 262144 - DIRECT_STREAM_FRAME_HEADER; // 256 KiB SCTP frame ceiling
const STREAM_MAGIC = 0x50584653; // PXFS
const MANIFEST_MAGIC = 0x5058464d; // PXFM
const LEAF_DOMAIN = 0x00;
const NODE_DOMAIN = 0x01;
const HEX64 = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
export const DIRECT_STREAM_BUFFER_BYTES = 262144;
// Largest message the pump sends. Chrome advertises a 256 KiB SCTP
// maxMessageSize, but a stream of 256 KiB messages stalls after the first
// one in a real browser; 64 KiB messages flow. Receivers still accept up to
// DIRECT_STREAM_MAX_PAYLOAD so older senders remain readable.
export const DIRECT_STREAM_SEND_MESSAGE_BYTES = 65536;
export const DIRECT_STREAM_CURSOR_SCOPE_LIMIT = 4;
export const DIRECT_STREAM_CURSOR_OWNER_LIMIT = 16;
export const OPFS_STREAM_CHUNK_BYTES = 64 * 1024;
export const OPFS_CHUNK_IV_BYTES = 12;
export const OPFS_CHUNK_TAG_BYTES = 16;
export const OPFS_CHUNK_OVERHEAD = OPFS_CHUNK_IV_BYTES + OPFS_CHUNK_TAG_BYTES;

export function encryptedStreamDiskSize(plainSize, chunkSize = OPFS_STREAM_CHUNK_BYTES) {
    if (!Number.isSafeInteger(plainSize) || plainSize < 0) throw Error('Invalid stream size');
    if (plainSize === 0) return 0;
    const full = Math.floor(plainSize / chunkSize);
    const tail = plainSize % chunkSize;
    return full * (chunkSize + OPFS_CHUNK_OVERHEAD) + (tail > 0 ? tail + OPFS_CHUNK_OVERHEAD : 0);
}

export function decryptedStreamPlainSize(diskSize, chunkSize = OPFS_STREAM_CHUNK_BYTES) {
    if (!Number.isSafeInteger(diskSize) || diskSize < 0) return -1;
    if (diskSize === 0) return 0;
    const diskChunk = chunkSize + OPFS_CHUNK_OVERHEAD;
    const full = Math.floor(diskSize / diskChunk);
    const tailDisk = diskSize % diskChunk;
    if (tailDisk > 0 && tailDisk <= OPFS_CHUNK_OVERHEAD) return -1;
    return full * chunkSize + (tailDisk > OPFS_CHUNK_OVERHEAD ? tailDisk - OPFS_CHUNK_OVERHEAD : 0);
}

/**
 * Wraps an OPFS/disk stream sink with per-file AES-256-GCM chunk encryption.
 * Each 64 KiB plaintext chunk is stored as [12-byte IV || ciphertext + 16-byte tag]
 * with AAD binding `['proxion-opfs-chunk-v1', fileId, chunkIndex]`.
 */
export function createEncryptedStreamSink(innerSink, { rawKey, fileId = '', expectedSize = 0, chunkSize = OPFS_STREAM_CHUNK_BYTES } = {}) {
    if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32) throw Error('Invalid OPFS file key');
    const diskChunk = chunkSize + OPFS_CHUNK_OVERHEAD;
    let keyPromise = null;
    const getKey = () => (keyPromise ||= crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']));
    const aad = index => encoder.encode(JSON.stringify(['proxion-opfs-chunk-v1', fileId, index]));

    async function readInnerSlice(reader, diskOffset, length) {
        if (typeof reader.readSlice === 'function') return new Uint8Array(await reader.readSlice(diskOffset, length));
        if (typeof reader.slice === 'function') return new Uint8Array(await reader.slice(diskOffset, diskOffset + length).arrayBuffer());
        throw Error('Stream reader unavailable');
    }

    async function encryptChunk(index, plain) {
        const iv = crypto.getRandomValues(new Uint8Array(OPFS_CHUNK_IV_BYTES));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(index) }, await getKey(), plain));
        const out = new Uint8Array(iv.length + ct.length);
        out.set(iv, 0);
        out.set(ct, iv.length);
        return out;
    }

    async function decryptChunk(index, sealed) {
        if (sealed.byteLength <= OPFS_CHUNK_OVERHEAD) throw Error('Corrupt encrypted stream chunk');
        const iv = sealed.subarray(0, OPFS_CHUNK_IV_BYTES);
        const ct = sealed.subarray(OPFS_CHUNK_IV_BYTES);
        return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(index) }, await getKey(), ct));
    }

    return {
        isOpfs: innerSink.isOpfs,
        inPlace: innerSink.inPlace,
        fileName: innerSink.fileName,
        isEncrypted: true,
        fileKey: rawKey,
        async write(offset, bytes) {
            const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            if (!src.byteLength) return;
            let pos = 0;
            while (pos < src.byteLength) {
                const abs = offset + pos;
                const chunkIndex = Math.floor(abs / chunkSize);
                const chunkOffset = abs % chunkSize;
                const take = Math.min(chunkSize - chunkOffset, src.byteLength - pos);
                let plain = src.subarray(pos, pos + take);
                if (chunkOffset > 0 || (take < chunkSize && abs + take < expectedSize)) {
                    const reader = await innerSink.committed?.();
                    if (reader && reader.size >= chunkIndex * diskChunk + OPFS_CHUNK_OVERHEAD) {
                        const existingLen = Math.min(diskChunk, reader.size - chunkIndex * diskChunk);
                        if (existingLen > OPFS_CHUNK_OVERHEAD) {
                            const prev = await decryptChunk(chunkIndex, await readInnerSlice(reader, chunkIndex * diskChunk, existingLen));
                            const merged = new Uint8Array(Math.max(prev.length, chunkOffset + take));
                            merged.set(prev, 0);
                            merged.set(plain, chunkOffset);
                            plain = merged;
                        }
                    }
                }
                await innerSink.write(chunkIndex * diskChunk, await encryptChunk(chunkIndex, plain));
                pos += take;
            }
        },
        close: () => innerSink.close(),
        checkpoint: () => innerSink.checkpoint?.(),
        suspend: () => innerSink.suspend?.(),
        abort: () => innerSink.abort?.(),
        async committed() {
            const inner = await innerSink.committed?.();
            if (!inner) return null;
            const plainSize = decryptedStreamPlainSize(inner.size, chunkSize);
            if (plainSize < 0) throw Error('Encrypted stream size corrupt');
            return {
                size: plainSize,
                async readSlice(offset, length) {
                    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
                        throw Error('Invalid stream read');
                    }
                    const end = Math.min(plainSize, offset + length);
                    if (end <= offset) return new Uint8Array(0);
                    const out = new Uint8Array(end - offset);
                    let pos = offset;
                    while (pos < end) {
                        const chunkIndex = Math.floor(pos / chunkSize);
                        const chunkOffset = pos % chunkSize;
                        const diskOffset = chunkIndex * diskChunk;
                        const diskLen = Math.min(diskChunk, inner.size - diskOffset);
                        const plain = await decryptChunk(chunkIndex, await readInnerSlice(inner, diskOffset, diskLen));
                        const take = Math.min(plain.length - chunkOffset, end - pos);
                        if (take <= 0) break;
                        out.set(plain.subarray(chunkOffset, chunkOffset + take), pos - offset);
                        pos += take;
                    }
                    return out;
                },
            };
        },
    };
}

function toHex(buffer) {
    return [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex) {
    if (typeof hex !== 'string' || !HEX64.test(hex)) throw Error('Invalid SHA-256 digest');
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

export function directStreamBlockSize(fileSize) {
    if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > DIRECT_STREAM_MAX_BYTES) {
        throw Error('Invalid stream file size');
    }
    return fileSize > DIRECT_STREAM_2GIB ? DIRECT_STREAM_BLOCK_LARGE : DIRECT_STREAM_BLOCK_SMALL;
}

export function directStreamBlockCount(fileSize, blockSize = directStreamBlockSize(fileSize)) {
    if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > DIRECT_STREAM_MAX_BYTES
        || !Number.isSafeInteger(blockSize) || blockSize < 1024 || blockSize > DIRECT_STREAM_BLOCK_LARGE) {
        throw Error('Invalid stream block parameters');
    }
    return fileSize === 0 ? 0 : Math.ceil(fileSize / blockSize);
}

export function directStreamFramePayloadSize(maxMessageSize = 65536) {
    const cap = Number.isSafeInteger(maxMessageSize) && maxMessageSize >= DIRECT_STREAM_MIN_PAYLOAD + DIRECT_STREAM_FRAME_HEADER
        ? Math.min(maxMessageSize - DIRECT_STREAM_FRAME_HEADER, DIRECT_STREAM_MAX_PAYLOAD)
        : DIRECT_STREAM_MIN_PAYLOAD;
    return Math.max(DIRECT_STREAM_MIN_PAYLOAD, cap);
}

export function directStreamBlockOffset(blockIndex, blockSize) {
    if (!Number.isSafeInteger(blockIndex) || blockIndex < 0 || !Number.isSafeInteger(blockSize) || blockSize < 1) {
        throw Error('Invalid stream block index');
    }
    const offset = blockIndex * blockSize;
    if (!Number.isSafeInteger(offset) || offset > DIRECT_STREAM_MAX_BYTES) throw Error('Stream offset out of bounds');
    return offset;
}

export async function hashStreamBlock(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const tagged = new Uint8Array(1 + view.byteLength);
    tagged[0] = LEAF_DOMAIN;
    tagged.set(view, 1);
    return toHex(await crypto.subtle.digest('SHA-256', tagged));
}

export async function computeMerkleRoot(blockDigests) {
    if (!Array.isArray(blockDigests)) throw Error('Invalid block digest list');
    if (blockDigests.length === 0) {
        return toHex(await crypto.subtle.digest('SHA-256', new Uint8Array([LEAF_DOMAIN])));
    }
    let level = blockDigests.map(fromHex);
    while (level.length > 1) {
        const next = [];
        for (let i = 0; i < level.length; i += 2) {
            const left = level[i], right = i + 1 < level.length ? level[i + 1] : level[i];
            const pair = new Uint8Array(1 + 64);
            pair[0] = NODE_DOMAIN;
            pair.set(left, 1);
            pair.set(right, 33);
            next.push(new Uint8Array(await crypto.subtle.digest('SHA-256', pair)));
        }
        level = next;
    }
    return toHex(level[0]);
}

/**
 * Wrap a browser File/Blob as a zero-copy streaming source. Native/Tauri
 * adapters implement the same { size, readSlice(offset, length) } contract.
 */
export function createFileStreamSource(file) {
    if (!(file instanceof Blob) || !Number.isSafeInteger(file.size) || file.size > DIRECT_STREAM_MAX_BYTES) {
        throw Error('Invalid stream file source');
    }
    return {
        size: file.size,
        async readSlice(offset, length) {
            if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > file.size) {
                throw Error('Stream slice out of bounds');
            }
            return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
        },
    };
}

/**
 * Stream-hash a file source one block at a time (O(blockSize) RAM).
 * Also checks blocked executable magic bytes on block 0.
 */
export async function hashFileStream(source, { blockSize = directStreamBlockSize(source.size), onProgress = () => {}, current = () => true } = {}) {
    const reader = source instanceof Blob ? createFileStreamSource(source) : source;
    if (!reader || typeof reader.readSlice !== 'function' || !Number.isSafeInteger(reader.size)
        || reader.size < 0 || reader.size > DIRECT_STREAM_MAX_BYTES) {
        throw Error('Invalid stream source');
    }
    const blockCount = directStreamBlockCount(reader.size, blockSize);
    const blockDigests = [];
    for (let index = 0; index < blockCount; index++) {
        if (!current()) throw Error('Stream hashing cancelled');
        const offset = directStreamBlockOffset(index, blockSize);
        const length = Math.min(blockSize, reader.size - offset);
        const bytes = await reader.readSlice(offset, length);
        if (!current()) throw Error('Stream hashing cancelled');
        if (bytes.byteLength !== length) throw Error('Unexpected stream slice length');
        if (index === 0 && isBlockedMagic(bytes)) throw Object.assign(Error('Blocked file type'), { code: 'file_invalid' });
        blockDigests.push(await hashStreamBlock(bytes));
        onProgress({ blockIndex: index + 1, blockCount, bytes: offset + length, total: reader.size });
    }
    const rootDigest = await computeMerkleRoot(blockDigests);
    return { size: reader.size, blockSize, blockCount, blockDigests, rootDigest };
}

/**
 * Binary frame codec supporting 64-bit file sizes via (blockIndex, offsetInBlock)
 * plus optional direct-path padding bytes (padLength) to obscure chunk boundaries
 * without introducing relays.
 * Header (16 bytes): [magic:4][blockIndex:4][offsetInBlock:4][payloadLength:4]
 * Frame bytes: header + payload + optional zero/random padding up to maxFrameBytes.
 */
export function encodeStreamFrame(blockIndex, offsetInBlock, payload, { padToBytes = 0 } = {}) {
    const view = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    if (!Number.isSafeInteger(blockIndex) || blockIndex < 0 || blockIndex > 0xffffffff
        || !Number.isSafeInteger(offsetInBlock) || offsetInBlock < 0 || offsetInBlock > 0xffffffff
        || !view.byteLength || view.byteLength > DIRECT_STREAM_MAX_PAYLOAD) {
        throw Error('Invalid stream frame');
    }
    const targetPayload = padToBytes > view.byteLength ? Math.min(padToBytes, DIRECT_STREAM_MAX_PAYLOAD) : view.byteLength;
    const buffer = new ArrayBuffer(DIRECT_STREAM_FRAME_HEADER + targetPayload);
    const header = new DataView(buffer);
    header.setUint32(0, STREAM_MAGIC);
    header.setUint32(4, blockIndex);
    header.setUint32(8, offsetInBlock);
    header.setUint32(12, view.byteLength);
    new Uint8Array(buffer, DIRECT_STREAM_FRAME_HEADER, view.byteLength).set(view);
    if (targetPayload > view.byteLength && typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const padLen = targetPayload - view.byteLength;
        for (let off = 0; off < padLen; off += 65536) {
            crypto.getRandomValues(new Uint8Array(buffer, DIRECT_STREAM_FRAME_HEADER + view.byteLength + off, Math.min(65536, padLen - off)));
        }
    }
    return buffer;
}

export function decodeStreamFrame(value) {
    if (!(value instanceof ArrayBuffer) || value.byteLength <= DIRECT_STREAM_FRAME_HEADER
        || value.byteLength > DIRECT_STREAM_FRAME_HEADER + DIRECT_STREAM_MAX_PAYLOAD) return null;
    const header = new DataView(value);
    if (header.getUint32(0) !== STREAM_MAGIC) return null;
    const payloadLength = header.getUint32(12);
    if (payloadLength < 1 || payloadLength > value.byteLength - DIRECT_STREAM_FRAME_HEADER) return null;
    return {
        blockIndex: header.getUint32(4),
        offsetInBlock: header.getUint32(8),
        bytes: new Uint8Array(value, DIRECT_STREAM_FRAME_HEADER, payloadLength).slice(),
    };
}

/**
 * Bytes promised to stream downloads that are still running. Each download
 * checks its headroom net of the others, so two large downloads cannot both
 * pass a check that only one of them fits.
 */
export function createStorageReservations() {
    const held = new Map();
    let next = 1;
    return {
        total() { let sum = 0; for (const bytes of held.values()) sum += bytes; return sum; },
        reserve(bytes) {
            const id = next++;
            held.set(id, Math.max(0, Number.isSafeInteger(bytes) ? bytes : 0));
            return () => { held.delete(id); };
        },
    };
}
export const streamStorageReservations = createStorageReservations();

/**
 * Check browser storage headroom before accepting an OPFS-backed stream.
 * User-chosen FileSystemFileHandle targets write directly to OS disk and bypass
 * browser origin quota limits.
 */
export async function checkStreamStorageHeadroom(expectedSize, { storage = globalThis.navigator?.storage, safetyMarginBytes = 64 * 1024 * 1024, reserved = 0 } = {}) {
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > DIRECT_STREAM_MAX_BYTES) {
        return { ok: false, reason: 'file_invalid' };
    }
    if (!storage || typeof storage.estimate !== 'function') return { ok: true, available: null };
    try {
        const { quota, usage } = await storage.estimate();
        if (!Number.isFinite(quota) || !Number.isFinite(usage)) return { ok: true, available: null };
        const available = Math.max(0, quota - usage - reserved);
        return available >= expectedSize + safetyMarginBytes
            ? { ok: true, available }
            : { ok: false, reason: 'storage_quota_exceeded', available };
    } catch {
        return { ok: true, available: null };
    }
}

// Origin storage is best-effort unless the browser grants persistence, and
// best-effort data can be cleared when the disk runs low. Ask once per session,
// when the first large download starts; the download never waits for the answer.
let persistenceAsked = null;
let persistenceState = null; // null unknown, true persisted, false may be cleared
export function streamStoragePersisted() { return persistenceState; }
export function resetStreamStoragePersistence() { persistenceAsked = null; persistenceState = null; }
// Current persistence without asking (no permission prompt): for status lines.
export async function streamStoragePersistedNow({ storage = globalThis.navigator?.storage } = {}) {
    if (persistenceState !== null) return persistenceState;
    if (!storage || typeof storage.persisted !== 'function') return null;
    try { return (await storage.persisted()) === true; } catch { return null; }
}
export async function requestStreamStoragePersistence({ storage = globalThis.navigator?.storage, reset = false } = {}) {
    if (reset) { persistenceAsked = null; persistenceState = null; }
    if (persistenceAsked) return persistenceAsked;
    persistenceAsked = (async () => {
        const granted = await askPersistence(storage);
        if (granted !== null) persistenceState = granted;
        return granted;
    })();
    return persistenceAsked;
}

/**
 * Whether the saved copy of a completed stream is still on disk with its full
 * size: 'present', 'missing' (deleted or cleared by the browser) or 'damaged'
 * (shorter or longer than the offer). Throws only when OPFS itself is unusable.
 */
export async function checkStoredStreamFile(fileName, expectedSize, { encrypted = false, getDirectory = () => globalThis.navigator?.storage?.getDirectory?.() } = {}) {
    const dir = await getDirectory();
    if (!dir || typeof dir.getFileHandle !== 'function') throw Error('Stream storage unavailable');
    let file;
    try { file = await (await dir.getFileHandle(fileName)).getFile(); } catch (error) {
        if (error?.name === 'NotFoundError' || error?.name === 'TypeError') return 'missing';
        throw error;
    }
    const targetSize = encrypted ? encryptedStreamDiskSize(expectedSize) : expectedSize;
    return file.size === targetSize ? 'present' : 'damaged';
}

// The saved copy of a completed stream, as the original bytes. A file sealed at
// rest is longer on disk and is decrypted in pieces, each handed to the browser
// as its own Blob. Null when the file on disk is not the size it should be.
const STORED_READ_BYTES = 4 * 1024 * 1024;
/**
 * Lazy view of a stored stream file: `stream()` decrypts one block per pull, so
 * memory stays bounded whatever the size. `toBlob()` is the whole-file route
 * for callers that need a Blob. Plain (unkeyed) files are returned as-is.
 */
export async function openStoredStream(diskFile, { fileKey = null, fileId = '', size, type = '' }) {
    if (!diskFile || diskFile.size !== (fileKey ? encryptedStreamDiskSize(size) : size)) return null;
    if (!fileKey) return diskFile;
    const reader = await createEncryptedStreamSink({ committed: async () => diskFile }, { rawKey: fileKey, fileId }).committed();
    return {
        size, type, lazyStored: true,
        stream() {
            let at = 0;
            return new ReadableStream({
                async pull(controller) {
                    if (at >= size) { controller.close(); return; }
                    const n = Math.min(STORED_READ_BYTES, size - at);
                    controller.enqueue(new Uint8Array(await reader.readSlice(at, n)));
                    at += n;
                    if (at >= size) controller.close();
                },
            }, { highWaterMark: 0 });
        },
        async toBlob() {
            const parts = [];
            for (let at = 0; at < size; at += STORED_READ_BYTES) parts.push(new Blob([await reader.readSlice(at, Math.min(STORED_READ_BYTES, size - at))]));
            return new Blob(parts, { type });
        },
    };
}

export async function readStoredStream(diskFile, opts) {
    const stored = await openStoredStream(diskFile, opts);
    return stored?.lazyStored ? stored.toBlob() : stored;
}

// Releases a storage reservation exactly once, when the sink finishes in any way.
function holdReservation(sink, release) {
    let done = false;
    const free = () => { if (!done) { done = true; release(); } };
    for (const name of ['close', 'abort', 'suspend']) {
        const original = sink[name];
        if (typeof original !== 'function') continue;
        sink[name] = async (...args) => { try { return await original.apply(sink, args); } finally { free(); } };
    }
    return sink;
}

/**
 * Create a streaming disk sink from a FileSystemFileHandle (showSaveFilePicker
 * or OPFS) or a native/custom { write(offset, bytes), close(), abort() } sink.
 */
export async function createDiskStreamSink({ handle = null, opfsRoot = null, fileName = null, startOffset = 0, expectedSize = 0, storage = globalThis.navigator?.storage, customSink = null, inPlace = inPlaceStreamSupported(), reservations = streamStorageReservations, openInPlace = createOpfsStreamSink, fileKey = null, fileId = '' } = {}) {
    if (customSink) {
        if (typeof customSink.write !== 'function' || typeof customSink.close !== 'function') throw Error('Invalid custom stream sink');
        return customSink;
    }
    if (handle) return writableStreamSink({ targetHandle: handle, isOpfs: false, startOffset });
    const rawKey = fileKey instanceof Uint8Array ? fileKey : null;
    const diskExpectedSize = rawKey ? encryptedStreamDiskSize(expectedSize) : expectedSize;
    const diskStartOffset = rawKey ? encryptedStreamDiskSize(startOffset) : startOffset;
    const remaining = Math.max(0, diskExpectedSize - diskStartOffset);
    // Not awaited: Firefox asks the user, and the download must not wait on
    // (or be stalled by) an unanswered permission prompt.
    requestStreamStoragePersistence({ storage }).catch(() => {});
    const headroom = await checkStreamStorageHeadroom(remaining, { storage, reserved: reservations.total() });
    if (!headroom.ok) throw Object.assign(Error('Insufficient browser storage'), { code: headroom.reason });
    const release = reservations.reserve(remaining);
    const wrap = inner => holdReservation(rawKey ? createEncryptedStreamSink(inner, { rawKey, fileId: fileId || fileName || '', expectedSize }) : inner, release);
    try {
        // Default OPFS targets write in place through a worker so verified
        // blocks survive a reload; otherwise use a swap-file writable below.
        if (!opfsRoot && inPlace && fileName) {
            try { return wrap(await openInPlace({ fileName, expectedSize: diskExpectedSize })); } catch (error) {
                // Another tab holds this file: a writable would fail the same way.
                if (error?.code === 'stream_in_use') throw error;
            }
        }
        const dir = opfsRoot || (storage && typeof storage.getDirectory === 'function' ? await storage.getDirectory() : null);
        if (!dir || typeof dir.getFileHandle !== 'function' || !fileName) {
            throw Object.assign(Error('Disk streaming unavailable'), { code: 'stream_sink_unavailable' });
        }
        const targetHandle = await dir.getFileHandle(fileName, { create: true });
        return wrap(await writableStreamSink({ targetHandle, isOpfs: true, startOffset: diskStartOffset, opfsRoot, fileName }));
    } catch (error) {
        release();
        if (error?.name === 'NoModificationAllowedError') throw Object.assign(Error('Stream file in use'), { code: 'stream_in_use', cause: error });
        throw error;
    }
}

async function writableStreamSink({ targetHandle, isOpfs, startOffset, opfsRoot = null, fileName = null }) {
    let writable = await targetHandle.createWritable({ keepExistingData: startOffset > 0 });
    return {
        isOpfs,
        handle: targetHandle,
        async write(offset, bytes) {
            await writable.seek(offset);
            await writable.write(bytes);
        },
        async close() { await writable.close(); },
        // Commits written blocks so a later session can verify and reuse them.
        async checkpoint() {
            await writable.close();
            writable = await targetHandle.createWritable({ keepExistingData: true });
        },
        // Commits written blocks and releases the writer without finishing the file.
        async suspend() { await writable.close(); },
        async committed() { return typeof targetHandle.getFile === 'function' ? targetHandle.getFile() : null; },
        async abort() {
            try { await writable.abort(); } catch { /* Already closed. */ }
            if (isOpfs && opfsRoot && fileName && typeof opfsRoot.removeEntry === 'function') {
                try { await opfsRoot.removeEntry(fileName); } catch { /* Best-effort cleanup. */ }
            }
        },
    };
}

/**
 * Count leading blocks of a stored partial file that match the authenticated
 * block digests, up to `upTo`. A resume cursor is trusted only this far, so
 * blocks that never reached disk are transferred again.
 */
export async function verifiedStreamPrefix({ source, file, blockDigests, upTo = file?.blockCount, current = () => true }) {
    const reader = source instanceof Blob ? createFileStreamSource(source) : source;
    if (!reader || typeof reader.readSlice !== 'function' || !Number.isSafeInteger(reader.size)
        || !file || !Array.isArray(blockDigests) || blockDigests.length !== file.blockCount) return 0;
    const limit = Math.min(Number.isSafeInteger(upTo) ? Math.max(0, upTo) : 0, file.blockCount);
    let verified = 0;
    for (; verified < limit; verified++) {
        if (!current()) return 0;
        const offset = directStreamBlockOffset(verified, file.blockSize);
        const length = Math.min(file.blockSize, file.size - offset);
        if (offset + length > reader.size) break;
        const bytes = await reader.readSlice(offset, length);
        if (bytes.byteLength !== length || await hashStreamBlock(bytes) !== blockDigests[verified]) break;
    }
    return current() ? verified : 0;
}

/**
 * First block a resumed download may request: the cursor's block, clipped to
 * the prefix that verifies on the sink's committed file. Sinks without
 * `committed()` (native write-through) are trusted to hold the cursor's prefix.
 */
export async function resumeStreamStart({ sink, cursor, file, current = () => true }) {
    const target = Number.isSafeInteger(cursor?.nextBlock) ? cursor.nextBlock : 0;
    if (target === 0 || typeof sink?.committed !== 'function') return target;
    if (!Array.isArray(cursor.blockDigests)) return 0;
    let stored = null;
    try { stored = await sink.committed(); } catch { return 0; }
    if (!stored) return 0;
    return verifiedStreamPrefix({ source: stored, file, blockDigests: cursor.blockDigests, upTo: target, current }).catch(() => 0);
}

// Committed-prefix checkpoints double in spacing, bounding the extra copy work
// of browser writables to about one file length while capping reload loss.
export const DIRECT_STREAM_CHECKPOINT_MIN_BYTES = 64 * 1024 * 1024;

/** Returns an `afterBlock` hook that commits sink progress at doubling intervals. */
export function createStreamCheckpointer({ sink, file, startBlock = 0, minBytes = DIRECT_STREAM_CHECKPOINT_MIN_BYTES }) {
    let committed = Math.min(file.size, startBlock * file.blockSize);
    return async ({ bytes }) => {
        if (typeof sink?.checkpoint !== 'function' || bytes >= file.size) return false;
        const pending = bytes - committed;
        if (pending < minBytes || pending < committed) return false;
        await sink.checkpoint();
        committed = bytes;
        return true;
    };
}

/** Ends an unfinished sink: commit its blocks for a later resume, or discard them. */
export async function settleStreamSink(sink, { keep = false } = {}) {
    if (!sink) return 'none';
    if (keep && typeof sink.suspend === 'function') {
        try { await sink.suspend(); return 'kept'; } catch { /* Discard below. */ }
    }
    if (typeof sink.abort === 'function') await sink.abort().catch(() => {});
    return 'discarded';
}

/**
 * Streaming receiver: buffers at most ONE block (1 MiB or 4 MiB) in RAM,
 * verifies its SHA-256 digest against the authenticated block digest list,
 * writes the verified block to the disk sink, and advances the compact resume
 * cursor. Never holds the full file in memory.
 */
export function createStreamReceiver({ size, blockSize = directStreamBlockSize(size), rootDigest, blockDigests, sink, startBlock = 0, onBlockVerified = () => {} }) {
    const blockCount = directStreamBlockCount(size, blockSize);
    if (!Array.isArray(blockDigests) || blockDigests.length !== blockCount || !HEX64.test(rootDigest || '')
        || !Number.isSafeInteger(startBlock) || startBlock < 0 || startBlock > blockCount
        || !sink || typeof sink.write !== 'function' || typeof sink.close !== 'function') {
        throw Error('Invalid stream receiver');
    }
    let currentBlock = startBlock;
    let blockBuffer = null;
    let blockFilled = 0;
    let finished = false;
    let aborted = false;

    function expectedBlockLength(index) {
        const offset = directStreamBlockOffset(index, blockSize);
        return Math.min(blockSize, size - offset);
    }

    async function pushFrame(rawFrame) {
        if (finished || aborted) throw Error('Stream receiver closed');
        const frame = decodeStreamFrame(rawFrame);
        if (!frame || frame.blockIndex !== currentBlock || currentBlock >= blockCount) {
            aborted = true; blockBuffer = null; throw Error('Unexpected stream frame');
        }
        const need = expectedBlockLength(currentBlock);
        if (!blockBuffer) { blockBuffer = new Uint8Array(need); blockFilled = 0; }
        if (frame.offsetInBlock !== blockFilled || blockFilled + frame.bytes.byteLength > need) {
            aborted = true; blockBuffer = null; throw Error('Out-of-order stream frame');
        }
        blockBuffer.set(frame.bytes, blockFilled);
        blockFilled += frame.bytes.byteLength;
        if (blockFilled < need) return { blockVerified: false, blockIndex: currentBlock, bytes: directStreamBlockOffset(currentBlock, blockSize) + blockFilled };

        const completed = blockBuffer;
        blockBuffer = null; blockFilled = 0;
        if (currentBlock === 0 && isBlockedMagic(completed)) {
            aborted = true; throw Object.assign(Error('Blocked file type'), { code: 'file_invalid' });
        }
        const actualDigest = await hashStreamBlock(completed);
        if (actualDigest !== blockDigests[currentBlock]) {
            aborted = true; throw Object.assign(Error('Block integrity mismatch'), { code: 'invalid_frame' });
        }
        const offset = directStreamBlockOffset(currentBlock, blockSize);
        await sink.write(offset, completed);
        currentBlock++;
        const totalBytes = Math.min(size, offset + completed.byteLength);
        onBlockVerified({ nextBlock: currentBlock, blockCount, bytes: totalBytes, total: size });
        return { blockVerified: true, blockIndex: currentBlock - 1, nextBlock: currentBlock, bytes: totalBytes };
    }

    async function finalize() {
        if (finished || aborted || currentBlock !== blockCount || blockBuffer !== null) {
            throw Error('Stream incomplete');
        }
        const computedRoot = await computeMerkleRoot(blockDigests);
        if (computedRoot !== rootDigest) {
            aborted = true; throw Object.assign(Error('Merkle root mismatch'), { code: 'invalid_frame' });
        }
        await sink.close();
        finished = true;
        return { verified: true, size, rootDigest, blockCount };
    }

    async function abort() {
        aborted = true; blockBuffer = null;
        if (typeof sink.abort === 'function') await sink.abort();
    }

    return { pushFrame, finalize, abort, cursor: () => ({ nextBlock: currentBlock, blockCount, bytes: Math.min(size, currentBlock * blockSize) }) };
}

export function packBlockDigests(blockDigests) {
    if (!Array.isArray(blockDigests)) throw Error('Invalid block digest list');
    const packed = new Uint8Array(blockDigests.length * 32);
    for (let i = 0; i < blockDigests.length; i++) packed.set(fromHex(blockDigests[i]), i * 32);
    return packed;
}

export function unpackBlockDigests(packed) {
    const view = packed instanceof Uint8Array ? packed : new Uint8Array(packed);
    if (view.byteLength % 32 !== 0) throw Error('Invalid packed block digests');
    const count = view.byteLength / 32, out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = toHex(view.subarray(i * 32, (i + 1) * 32));
    return out;
}

export function encodeStreamManifestFrame(sliceOffset, totalBytes, sliceBytes) {
    const view = sliceBytes instanceof Uint8Array ? sliceBytes : new Uint8Array(sliceBytes);
    if (!Number.isSafeInteger(sliceOffset) || sliceOffset < 0 || !Number.isSafeInteger(totalBytes) || totalBytes < 0
        || totalBytes % 32 !== 0 || sliceOffset + view.byteLength > totalBytes || view.byteLength > DIRECT_STREAM_MAX_PAYLOAD
        || (totalBytes > 0 && !view.byteLength)) {
        throw Error('Invalid stream manifest frame');
    }
    const buffer = new ArrayBuffer(DIRECT_STREAM_FRAME_HEADER + view.byteLength);
    const header = new DataView(buffer);
    header.setUint32(0, MANIFEST_MAGIC);
    header.setUint32(4, sliceOffset);
    header.setUint32(8, totalBytes);
    header.setUint32(12, view.byteLength);
    if (view.byteLength) new Uint8Array(buffer, DIRECT_STREAM_FRAME_HEADER).set(view);
    return buffer;
}

export function decodeStreamManifestFrame(value) {
    if (!(value instanceof ArrayBuffer) || value.byteLength < DIRECT_STREAM_FRAME_HEADER
        || value.byteLength > DIRECT_STREAM_FRAME_HEADER + DIRECT_STREAM_MAX_PAYLOAD) return null;
    const header = new DataView(value);
    if (header.getUint32(0) !== MANIFEST_MAGIC) return null;
    const sliceOffset = header.getUint32(4), totalBytes = header.getUint32(8), payloadLength = header.getUint32(12);
    if (totalBytes % 32 !== 0 || payloadLength !== value.byteLength - DIRECT_STREAM_FRAME_HEADER
        || sliceOffset + payloadLength > totalBytes || (totalBytes > 0 && payloadLength < 1)) return null;
    return { sliceOffset, totalBytes, bytes: new Uint8Array(value, DIRECT_STREAM_FRAME_HEADER, payloadLength).slice() };
}

export function encodeStreamEnd({ transferId, sessionId, size, rootDigest, blockCount }) {
    if (typeof transferId !== 'string' || !transferId || typeof sessionId !== 'string' || !sessionId
        || !Number.isSafeInteger(size) || size < 0 || size > DIRECT_STREAM_MAX_BYTES
        || !HEX64.test(rootDigest || '') || !Number.isSafeInteger(blockCount) || blockCount < 0) {
        throw Error('Invalid stream end');
    }
    return JSON.stringify({ v: 4, kind: 'stream-end', transferId, sessionId, size, rootDigest, blockCount });
}

export function validStreamEnd(raw, expected) {
    if (typeof raw !== 'string' || raw.length > 512 || encoder.encode(raw).length > 512) return false;
    try {
        const parsed = JSON.parse(raw);
        return parsed?.v === 4 && parsed.kind === 'stream-end'
            && parsed.transferId === expected.transferId && parsed.sessionId === expected.sessionId
            && parsed.size === expected.size && parsed.rootDigest === expected.rootDigest
            && parsed.blockCount === expected.blockCount;
    } catch { return false; }
}

function waitChannelCapacity(channel, bytesNeeded, bufferLimit, current) {
    if (!current() || channel?.readyState !== 'open') return Promise.resolve(false);
    if ((channel.bufferedAmount || 0) + bytesNeeded <= bufferLimit) return Promise.resolve(true);
    return new Promise(resolve => {
        const low = () => { if ((channel.bufferedAmount || 0) + bytesNeeded <= bufferLimit) finish(true); };
        const closed = () => finish(false);
        const finish = ok => {
            channel.removeEventListener?.('bufferedamountlow', low);
            channel.removeEventListener?.('close', closed);
            channel.removeEventListener?.('error', closed);
            resolve(ok && current() && channel.readyState === 'open');
        };
        channel.addEventListener?.('bufferedamountlow', low);
        channel.addEventListener?.('close', closed);
        channel.addEventListener?.('error', closed);
        low();
    });
}

/**
 * R553-01 Sender pump: streams packed block-digest manifest frames followed by
 * block slices from startBlock..blockCount-1 over an ordered WebRTC DataChannel
 * with bounded bufferedAmount backpressure and optional final-frame padding.
 */
export async function pumpDirectStream({
    source, manifest, transferId, sessionId, channel,
    startBlock = 0, sendManifest = startBlock === 0,
    maxMessageSize = 65536, bufferLimit = DIRECT_STREAM_BUFFER_BYTES,
    padFinalFrame = false, current = () => true, onProgress = () => {},
}) {
    const reader = source instanceof Blob ? createFileStreamSource(source) : source;
    const payloadCap = directStreamFramePayloadSize(Math.min(maxMessageSize, DIRECT_STREAM_SEND_MESSAGE_BYTES));
    const { size, blockSize, blockCount, rootDigest, blockDigests } = manifest;
    if (!reader || reader.size !== size || blockCount !== directStreamBlockCount(size, blockSize)
        || !Array.isArray(blockDigests) || blockDigests.length !== blockCount) {
        throw Error('Invalid stream pump parameters');
    }
    if (sendManifest) {
        const packed = packBlockDigests(blockDigests);
        if (packed.byteLength === 0) {
            const frame = encodeStreamManifestFrame(0, 0, new Uint8Array(0));
            if (!await waitChannelCapacity(channel, frame.byteLength, bufferLimit, current)) return false;
            channel.send(frame);
        } else {
            for (let off = 0; off < packed.byteLength; off += payloadCap) {
                const slice = packed.subarray(off, Math.min(off + payloadCap, packed.byteLength));
                const frame = encodeStreamManifestFrame(off, packed.byteLength, slice);
                if (!await waitChannelCapacity(channel, frame.byteLength, bufferLimit, current)) return false;
                channel.send(frame);
            }
        }
    }
    for (let b = startBlock; b < blockCount; b++) {
        if (!current()) return false;
        const blockStart = directStreamBlockOffset(b, blockSize);
        const blockLen = Math.min(blockSize, size - blockStart);
        for (let offInBlock = 0; offInBlock < blockLen; offInBlock += payloadCap) {
            const chunkLen = Math.min(payloadCap, blockLen - offInBlock);
            const slice = await reader.readSlice(blockStart + offInBlock, chunkLen);
            if (!current()) return false;
            const isFinal = b === blockCount - 1 && offInBlock + chunkLen === blockLen;
            const padToBytes = padFinalFrame && isFinal ? payloadCap : 0;
            const frame = encodeStreamFrame(b, offInBlock, slice, { padToBytes });
            if (!await waitChannelCapacity(channel, frame.byteLength, bufferLimit, current)) return false;
            channel.send(frame);
            onProgress({ blockIndex: b, bytes: blockStart + offInBlock + chunkLen, total: size });
        }
    }
    const endText = encodeStreamEnd({ transferId, sessionId, size, rootDigest, blockCount });
    if (!await waitChannelCapacity(channel, encoder.encode(endText).byteLength, bufferLimit, current)) return false;
    channel.send(endText);
    return true;
}

/**
 * R553-01 Recipient consumer: serializes incoming manifest, block, and end frames,
 * verifies the block-digest manifest against rootDigest BEFORE accepting data,
 * verifies every block before writing to disk, and updates the compact cursor store.
 */
export function createDirectStreamConsumer({
    offer, sessionId, sink, cursorStore = null, self = null,
    initialDigests = null, startBlock = 0, current = () => true, onProgress = () => {}, onComplete = () => {}, onError = () => {},
    afterBlock = null,
}) {
    const file = offer?.file;
    if (!file || typeof offer.transferId !== 'string' || typeof sessionId !== 'string') throw Error('Invalid stream consumer');
    const expectedTotalManifestBytes = file.blockCount * 32;
    let blockDigests = Array.isArray(initialDigests) && initialDigests.length === file.blockCount ? initialDigests : null;
    let manifestBuf = blockDigests ? null : new Uint8Array(expectedTotalManifestBytes);
    let manifestFilled = 0;
    let receiver = null;
    let chain = Promise.resolve();
    let failed = false;
    let completed = false;
    // A resumed recipient already holds verified digests; a sender may still
    // repeat the manifest, which must match them byte for byte.
    let knownPacked = null;
    let repeatOpen = !!blockDigests;

    function ensureReceiver() {
        if (!receiver) {
            receiver = createStreamReceiver({
                size: file.size, blockSize: file.blockSize, rootDigest: file.rootDigest,
                blockDigests, sink, startBlock,
                onBlockVerified: info => onProgress(info),
            });
        }
        return receiver;
    }

    async function handleFrame(raw) {
        if (failed || completed || !current()) return false;
        if (typeof raw === 'string') {
            if (!blockDigests) throw Object.assign(Error('Missing stream manifest'), { code: 'invalid_frame' });
            const rec = ensureReceiver();
            if (!validStreamEnd(raw, { transferId: offer.transferId, sessionId, size: file.size, rootDigest: file.rootDigest, blockCount: file.blockCount })) {
                throw Object.assign(Error('Invalid stream end frame'), { code: 'invalid_frame' });
            }
            const result = await rec.finalize();
            if (cursorStore && self) await cursorStore.complete({ offer, self, sessionId, current });
            completed = true;
            onComplete(result);
            return true;
        }
        if (!blockDigests) {
            const mf = decodeStreamManifestFrame(raw);
            if (!mf || mf.totalBytes !== expectedTotalManifestBytes || mf.sliceOffset !== manifestFilled) {
                throw Object.assign(Error('Invalid stream manifest sequence'), { code: 'invalid_frame' });
            }
            if (mf.bytes.byteLength) manifestBuf.set(mf.bytes, manifestFilled);
            manifestFilled += mf.bytes.byteLength;
            if (manifestFilled < expectedTotalManifestBytes) return true;
            const unpacked = unpackBlockDigests(manifestBuf);
            const verifiedRoot = await computeMerkleRoot(unpacked);
            if (verifiedRoot !== file.rootDigest) {
                manifestBuf = null;
                throw Object.assign(Error('Stream manifest root mismatch'), { code: 'invalid_frame' });
            }
            blockDigests = unpacked;
            const packed = manifestBuf;
            manifestBuf = null;
            if (cursorStore && self) await cursorStore.setManifest({ offer, self, sessionId, packedDigests: packed, current });
            ensureReceiver();
            return true;
        }
        if (repeatOpen) {
            const mf = decodeStreamManifestFrame(raw);
            if (mf) {
                knownPacked ||= packBlockDigests(blockDigests);
                if (mf.totalBytes !== expectedTotalManifestBytes || mf.sliceOffset !== manifestFilled
                    || mf.bytes.some((byte, i) => byte !== knownPacked[mf.sliceOffset + i])) {
                    throw Object.assign(Error('Stream manifest changed'), { code: 'invalid_frame' });
                }
                manifestFilled += mf.bytes.byteLength;
                return true;
            }
            if (manifestFilled !== 0 && manifestFilled !== expectedTotalManifestBytes) {
                throw Object.assign(Error('Incomplete repeated manifest'), { code: 'invalid_frame' });
            }
            repeatOpen = false; knownPacked = null;
        }
        const rec = ensureReceiver();
        const step = await rec.pushFrame(raw);
        if (step.blockVerified && cursorStore && self) {
            await cursorStore.advance({ offer, self, sessionId, nextBlock: step.nextBlock, current });
        }
        if (step.blockVerified && afterBlock) await afterBlock({ nextBlock: step.nextBlock, bytes: step.bytes });
        return true;
    }

    function push(raw) {
        const job = chain.then(() => handleFrame(raw)).catch(async err => {
            if (!failed) {
                failed = true;
                if (receiver) await receiver.abort().catch(() => {});
                else if (typeof sink.abort === 'function') await sink.abort().catch(() => {});
                onError(err?.code || 'invalid_frame');
            }
            return false;
        });
        chain = job;
        return job;
    }

    return {
        push,
        cursor: () => receiver ? receiver.cursor() : { nextBlock: startBlock, blockCount: file.blockCount, bytes: Math.min(file.size, startBlock * file.blockSize) },
        abort: async () => { failed = true; if (receiver) await receiver.abort(); else if (typeof sink.abort === 'function') await sink.abort(); },
        // Stops consuming frames and leaves the sink to the caller.
        detach: () => { failed = true; },
    };
}

/**
 * R553-02 Compact IndexedDB stream cursor store under existing DB schema v6.
 * Stores only cursor progress and verified packed 32-byte block hashes — never
 * raw file bytes. Isolated from v1 inline checkpoints via distinct v4 owner/scope.
 */
export function createDirectStreamCursors({ dbApi = globalThis.indexedDB } = {}) {
    let _sealer = null, _sealRequired = false;
    const run = (mode, work, current) => directFileTransaction(dbApi, 'checkpoints', mode, work, current);
    const ownerFor = self => JSON.stringify(['proxion-direct-file-stream-cursors-v4', self.webId, self.deviceId]);
    const scopeFor = (self, peer) => JSON.stringify(['proxion-direct-file-stream-v4', self.webId, self.deviceId, peer.webId, peer.deviceId]);
    // Room cursors bind to the original offering device, not the serving one,
    // so progress survives failover to a consenting alternate source.
    const roomScopeFor = (self, roomId, from) => JSON.stringify(['proxion-room-direct-file-stream-v1', self.webId, self.deviceId, roomId, from.webId, from.deviceId]);
    const keyFor = (scope, transferId) => JSON.stringify([scope, transferId]);

    function bind(offer, self) {
        if (!offer?.file || typeof offer.transferId !== 'string' || !self?.webId || !self?.deviceId) {
            throw Error('Invalid stream cursor binding');
        }
        const isRoom = typeof offer.roomId === 'string';
        if (isRoom && (!offer.roomId || !offer.from?.webId || !offer.from?.deviceId)) throw Error('Invalid stream cursor binding');
        const scope = isRoom
            ? roomScopeFor(self, offer.roomId, offer.from)
            : scopeFor(self, offer.from?.webId === self.webId ? offer.to : offer.from);
        return { key: keyFor(scope, offer.transferId), scope, owner: ownerFor(self), transferId: offer.transferId, file: offer.file };
    }

    async function begin({ offer, self, sessionId, sinkMode = 'opfs', fileName = null, packedDigests = null, fileKey = null, current = () => true }) {
        if (_sealRequired && !_sealer) throw Object.assign(Error('Stream storage locked'), { code: 'stream_locked' });
        const b = bind(offer, self);
        if (packedDigests) {
            const unpacked = unpackBlockDigests(packedDigests);
            if (unpacked.length !== b.file.blockCount || await computeMerkleRoot(unpacked) !== b.file.rootDigest) {
                throw Error('Invalid initial stream manifest');
            }
        }
        const rawFileKey = fileKey instanceof Uint8Array ? fileKey
            : (_sealer && sinkMode === 'opfs' ? crypto.getRandomValues(new Uint8Array(32)) : null);
        const sealedFileKey = rawFileKey && _sealer ? await _sealer.seal(b64u(rawFileKey), 'opfs-file-key', b.transferId) : null;
        const plainFileKey = rawFileKey && !_sealer ? b64u(rawFileKey) : null;
        const plainName = fileName || b.file.name;
        const sealedFileName = _sealer ? await _sealer.seal(plainName, 'opfs-file-name', b.transferId) : null;
        return run('readwrite', (store, done, fail) => {
            const ownerReq = store.index('owner').getAll(b.owner);
            const scopeReq = store.index('scope').getAll(b.scope);
            let left = 2;
            const check = () => {
                if (--left) return;
                try {
                    const existing = scopeReq.result.find(r => r.key === b.key);
                    if (!existing) {
                        // Only unfinished downloads count; completion markers do not.
                        const active = rows => rows.filter(r => !r.completed).length;
                        if (active(scopeReq.result) >= DIRECT_STREAM_CURSOR_SCOPE_LIMIT || active(ownerReq.result) >= DIRECT_STREAM_CURSOR_OWNER_LIMIT) {
                            throw Object.assign(Error('Stream cursor limit reached'), { code: 'checkpoint_full' });
                        }
                    }
                    const row = existing || {
                        key: b.key, scope: b.scope, owner: b.owner, transferId: b.transferId, sessionId,
                        size: b.file.size, blockSize: b.file.blockSize, blockCount: b.file.blockCount,
                        rootDigest: b.file.rootDigest, nextBlock: 0, completed: false,
                        sinkMode, fileName: _sealer ? b.transferId : plainName,
                        ...(sealedFileName ? { sealedFileName } : {}),
                        ...(sealedFileKey ? { sealedFileKey } : {}),
                        ...(plainFileKey ? { plainFileKey } : {}),
                        packedDigests: packedDigests ? new Uint8Array(packedDigests) : null,
                    };
                    store.put(row);
                    done({ ...row, fileName: plainName, ...(rawFileKey ? { fileKey: rawFileKey } : {}) });
                } catch (err) { fail(err); }
            };
            ownerReq.onsuccess = check; scopeReq.onsuccess = check;
        }, current);
    }

    async function setManifest({ offer, self, sessionId, packedDigests, current = () => true }) {
        const b = bind(offer, self);
        const bytes = packedDigests instanceof Uint8Array ? packedDigests : new Uint8Array(packedDigests);
        const unpacked = unpackBlockDigests(bytes);
        if (unpacked.length !== b.file.blockCount || await computeMerkleRoot(unpacked) !== b.file.rootDigest) {
            throw Object.assign(Error('Stream cursor manifest mismatch'), { code: 'invalid_frame' });
        }
        return run('readwrite', (store, done, fail) => {
            const req = store.get(b.key);
            req.onsuccess = () => {
                const row = req.result;
                if (!row || row.sessionId !== sessionId || row.rootDigest !== b.file.rootDigest) { fail(Error('Stream cursor missing')); return; }
                const updated = { ...row, packedDigests: new Uint8Array(bytes) };
                store.put(updated); done(updated);
            };
        }, current);
    }

    async function advance({ offer, self, sessionId, nextBlock, current = () => true }) {
        const b = bind(offer, self);
        if (!Number.isSafeInteger(nextBlock) || nextBlock < 0 || nextBlock > b.file.blockCount) throw Error('Invalid stream cursor block');
        return run('readwrite', (store, done, fail) => {
            const req = store.get(b.key);
            req.onsuccess = () => {
                const row = req.result;
                if (!row || row.sessionId !== sessionId || nextBlock < row.nextBlock) { fail(Error('Stream cursor regression')); return; }
                const updated = { ...row, nextBlock };
                store.put(updated); done(updated);
            };
        }, current);
    }

    // Rebinds an existing cursor to a new download session. `nextBlock` may only
    // lower the cursor (to the prefix actually verified on disk).
    async function resume({ offer, self, sessionId, nextBlock, current = () => true }) {
        const b = bind(offer, self);
        if (typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(nextBlock) || nextBlock < 0) throw Error('Invalid stream cursor resume');
        return run('readwrite', (store, done, fail) => {
            const req = store.get(b.key);
            req.onsuccess = () => {
                const row = req.result;
                if (!row || row.completed || row.rootDigest !== b.file.rootDigest || nextBlock > row.nextBlock
                    || (nextBlock > 0 && !row.packedDigests)) { fail(Error('Stream cursor missing')); return; }
                const updated = { ...row, sessionId, nextBlock };
                store.put(updated); done(updated);
            };
        }, current);
    }

    async function complete({ offer, self, sessionId, current = () => true }) {
        const b = bind(offer, self);
        return run('readwrite', (store, done, fail) => {
            const req = store.get(b.key);
            req.onsuccess = () => {
                const row = req.result;
                if (!row || row.sessionId !== sessionId) { fail(Error('Stream cursor missing')); return; }
                // The marker no longer needs the block digests. It stays until
                // its file is removed: evicting it would orphan a saved file.
                const updated = { ...row, nextBlock: b.file.blockCount, completed: true, completedAt: Date.now(), packedDigests: null };
                store.put(updated); done(updated);
            };
        }, current);
    }

    async function load({ offer, self, current = () => true }) {
        const b = bind(offer, self);
        const row = await run('readonly', (store, done) => {
            const req = store.get(b.key); req.onsuccess = () => done(req.result || null);
        }, current);
        if (!row) return null;
        if (row.rootDigest !== b.file.rootDigest || row.size !== b.file.size || row.blockSize !== b.file.blockSize
            || row.blockCount !== b.file.blockCount || !Number.isSafeInteger(row.nextBlock)
            || row.nextBlock < 0 || row.nextBlock > b.file.blockCount) {
            throw Object.assign(Error('Stream cursor corrupt'), { code: 'checkpoint_corrupt' });
        }
        let fileKey = null;
        if (row.sealedFileKey) {
            if (!_sealer) throw Object.assign(Error('Stream cursor locked'), { code: 'stream_locked' });
            const opened = await _sealer.open(row.sealedFileKey, 'opfs-file-key', b.transferId);
            fileKey = unb64u(opened, 32);
            if (!fileKey) throw Object.assign(Error('Stream cursor key corrupt'), { code: 'checkpoint_corrupt' });
        } else if (row.plainFileKey) {
            fileKey = unb64u(row.plainFileKey, 32);
        }
        let fileName = row.fileName;
        if (row.sealedFileName) {
            if (!_sealer) throw Object.assign(Error('Stream cursor locked'), { code: 'stream_locked' });
            fileName = await _sealer.open(row.sealedFileName, 'opfs-file-name', b.transferId) || row.fileName;
        }
        let blockDigests = null;
        if (row.packedDigests) {
            blockDigests = unpackBlockDigests(row.packedDigests);
            if (blockDigests.length !== b.file.blockCount || await computeMerkleRoot(blockDigests) !== b.file.rootDigest) {
                throw Object.assign(Error('Stream cursor digests corrupt'), { code: 'checkpoint_corrupt' });
            }
        }
        return { ...row, fileName, ...(fileKey ? { fileKey } : {}), blockDigests, bytes: Math.min(row.size, row.nextBlock * row.blockSize) };
    }

    async function drop({ offer, self, current = () => true }) {
        const b = bind(offer, self);
        return run('readwrite', (store, done) => { store.delete(b.key); done(true); }, current);
    }

    // Transfer ids of every row in the shared store (all accounts), so a
    // storage sweep never treats a file it still describes as orphaned.
    async function transferIds({ current = () => true } = {}) {
        return run('readonly', (store, done) => {
            const req = store.getAll();
            req.onsuccess = () => done(new Set(req.result.map(row => String(row.transferId || '').toLowerCase()).filter(Boolean)));
        }, current);
    }

    function setSealer(sealer, { required = !!sealer } = {}) {
        _sealer = sealer || null;
        _sealRequired = !!sealer || !!required;
    }

    // With the same sealer for both, only rows still holding a plain file key or
    // name are sealed; a row the transfer rewrote meanwhile is left as it is.
    async function reseal(from, to, { current = () => true } = {}) {
        const leftovers = !!from && from === to;
        const rows = await run('readonly', (store, done) => {
            const req = store.getAll(); req.onsuccess = () => done(req.result || []);
        }, current);
        const updated = [];
        for (const row of rows) {
            if (!String(row.owner || '').includes('proxion-direct-file-stream-cursors-v4')) continue;
            if (leftovers && row.sealedFileName && !row.plainFileKey) continue;
            const next = { ...row };
            let rawKey = null;
            if (row.sealedFileKey) {
                if (!from) throw Error('stream-reseal-locked');
                const opened = await from.open(row.sealedFileKey, 'opfs-file-key', row.transferId);
                rawKey = unb64u(opened, 32);
                if (!rawKey) throw Error('stream-reseal-unreadable');
            } else if (row.plainFileKey) {
                rawKey = unb64u(row.plainFileKey, 32);
            }
            delete next.sealedFileKey;
            delete next.plainFileKey;
            if (rawKey) {
                if (to) next.sealedFileKey = await to.seal(b64u(rawKey), 'opfs-file-key', row.transferId);
                else next.plainFileKey = b64u(rawKey);
            }
            let name = row.fileName;
            if (row.sealedFileName) {
                if (!from) throw Error('stream-reseal-locked');
                name = await from.open(row.sealedFileName, 'opfs-file-name', row.transferId);
                if (!name) throw Error('stream-reseal-unreadable');
            }
            delete next.sealedFileName;
            if (to) {
                next.sealedFileName = await to.seal(name, 'opfs-file-name', row.transferId);
                next.fileName = row.transferId;
            } else {
                next.fileName = name;
            }
            updated.push({ next, prev: JSON.stringify(row) });
        }
        if (!updated.length) return true;
        return run('readwrite', (store, done) => {
            let left = updated.length;
            for (const { next, prev } of updated) {
                const req = store.get(next.key);
                req.onsuccess = () => {
                    if (JSON.stringify(req.result) === prev) store.put(next);
                    if (--left === 0) done(true);
                };
            }
        }, current);
    }

    return { begin, setManifest, advance, resume, complete, load, drop, transferIds, setSealer, isSealed: () => !!_sealer, isLocked: () => _sealRequired && !_sealer, reseal };
}

/**
 * Adapter bridging a Tauri/local-gateway native 64-bit stream sink (stream_sink.py)
 * into createDiskStreamSink({ customSink }) without buffering in IndexedDB or RAM.
 */
export function createGatewayStreamSink({ transferId, fileName, expectedSize, writeChunk, finalizeSink, abortSink, suspendSink, readChunk, storedSize }) {
    if (typeof writeChunk !== 'function' || typeof finalizeSink !== 'function') {
        throw Error('Invalid gateway stream sink bridge');
    }
    const sink = {
        isOpfs: false,
        isNative: true,
        async write(offset, bytes) {
            await writeChunk({ transferId, fileName, expectedSize, offset, bytes });
        },
        async close() {
            await finalizeSink({ transferId, fileName, expectedSize });
        },
        async abort() {
            if (typeof abortSink === 'function') await abortSink({ transferId, fileName });
        },
    };
    // With read-back, a resume verifies the stored part file like OPFS does.
    if (typeof suspendSink === 'function') sink.suspend = () => suspendSink({ transferId, fileName });
    if (typeof readChunk === 'function' && typeof storedSize === 'function') {
        sink.committed = async () => ({
            size: await storedSize(),
            readSlice: (offset, length) => readChunk({ transferId, offset, length }),
        });
    }
    return sink;
}
