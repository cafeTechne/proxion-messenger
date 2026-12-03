// Bounded framing for one ordered, reliable data channel. These frames never
// enter a pod message; the channel is bound to one authenticated offer/session.
import { directFileId, directFileManifest, metadataObject } from './direct-file-protocol.js';
import { isBlockedMagic } from './e2e-secondary.js';

export const DIRECT_FRAME_BYTES = 16384;
export const DIRECT_CHUNK_BYTES = DIRECT_FRAME_BYTES - 12;
const MAGIC = 0x50584631; // PXF1
const encoder = new TextEncoder();
export async function verifyDirectFile(blob, file, current = () => true) {
    file = directFileManifest(file);
    if (!file || !(blob instanceof Blob) || blob.size !== file.size || !current()) return false;
    const bytes = await blob.arrayBuffer();
    if (!current() || bytes.byteLength !== file.size || isBlockedMagic(new Uint8Array(bytes))) return false;
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return current() && digest === file.digest;
}
export function encodeDirectFileChunk(index, bytes) {
    if (!Number.isSafeInteger(index) || index < 0 || index > 0xffffffff || !(bytes instanceof Uint8Array)
        || !bytes.length || bytes.length > DIRECT_CHUNK_BYTES) throw Error('Invalid direct file chunk');
    const buffer = new ArrayBuffer(12 + bytes.length), header = new DataView(buffer);
    header.setUint32(0, MAGIC); header.setUint32(4, index); header.setUint32(8, bytes.length);
    new Uint8Array(buffer, 12).set(bytes); return buffer;
}
export function encodeDirectFileEnd(offer, sessionId) {
    if (!directFileManifest(offer?.file) || !directFileId(offer.transferId) || !directFileId(sessionId)) throw Error('Invalid direct file end');
    return JSON.stringify({ v: 1, kind: 'end', transferId: offer.transferId, sessionId, size: offer.file.size, digest: offer.file.digest });
}
export function validDirectFileEnd(value, offer, sessionId) {
    if (typeof value !== 'string' || value.length > 512 || encoder.encode(value).length > 512) return false;
    try {
        const end = JSON.parse(value);
        return metadataObject(end, ['v', 'kind', 'transferId', 'sessionId', 'size', 'digest']) && end.v === 1 && end.kind === 'end'
            && end.transferId === offer.transferId && end.sessionId === sessionId && end.size === offer.file.size && end.digest === offer.file.digest;
    } catch { return false; }
}
export function decodeDirectFileChunk(value) {
    if (!(value instanceof ArrayBuffer) || value.byteLength <= 12 || value.byteLength > DIRECT_FRAME_BYTES) return null;
    const header = new DataView(value), size = header.getUint32(8);
    return header.getUint32(0) === MAGIC && size === value.byteLength - 12
        ? { index: header.getUint32(4), bytes: value.slice(12) } : null;
}
export function createDirectFileAssembler(offer, sessionId) {
    if (!directFileManifest(offer?.file) || !directFileId(offer.transferId) || !directFileId(sessionId)) throw Error('Invalid direct file receive');
    offer = { transferId: offer.transferId, file: directFileManifest(offer.file) };
    const parts = []; let length = 0, sequence = 0, ended = false, refused = false;
    const invalid = () => { refused = true; parts.length = 0; throw Error('Invalid direct file frame'); };
    function push(value) {
        if (ended || refused) return invalid();
        if (typeof value === 'string') {
            if (!validDirectFileEnd(value, offer, sessionId) || length !== offer.file.size) return invalid();
            ended = true;
            const blob = new Blob(parts, { type: offer.file.mime }); parts.length = 0;
            return { bytes: length, blob };
        }
        const chunk = decodeDirectFileChunk(value), size = chunk?.bytes.byteLength;
        if (!chunk || chunk.index !== sequence || size !== Math.min(DIRECT_CHUNK_BYTES, offer.file.size - length)) return invalid();
        // Snapshot the bytes: callers cannot mutate a previously accepted chunk.
        parts.push(chunk.bytes); length += size; sequence++;
        return { bytes: length, blob: null };
    }
    return { push, clear: () => { parts.length = 0; refused = true; } };
}
