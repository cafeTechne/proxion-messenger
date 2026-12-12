// Remove location, camera and editing metadata from photos before they are sent,
// without re-encoding the image. Phones write GPS coordinates, device model and
// timestamps into EXIF/XMP, and every copy of the file carries them to whoever
// it reaches next.
//
//   JPEG: drops APP1 (EXIF, XMP), APP2-APP15 except ICC colour profiles (APP2
//         "ICC_PROFILE") and Adobe colour transform (APP14 "Adobe"), and COM. A
//         non-default EXIF orientation is kept as a one-entry EXIF block, so the
//         picture is not shown rotated.
//   PNG:  drops eXIf, tEXt, zTXt, iTXt and tIME chunks.
//   WebP: drops EXIF and XMP chunks and clears their VP8X flags.
// Anything else (and anything malformed) is returned unchanged with
// `stripped: false`.

const JPEG_SOI = 0xffd8;

const u8 = value => value instanceof Uint8Array ? value : new Uint8Array(value);
const ascii = (bytes, start, length) => String.fromCharCode(...bytes.subarray(start, start + length));

function concat(parts) {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
}

// EXIF orientation (1..8) from an APP1 "Exif\0\0" payload, or 1.
function exifOrientation(payload) {
    if (payload.length < 14 || ascii(payload, 0, 6) !== 'Exif\0\0') return 1;
    const tiff = payload.subarray(6), view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
    const little = ascii(tiff, 0, 2) === 'II';
    if (!little && ascii(tiff, 0, 2) !== 'MM') return 1;
    const ifd = view.getUint32(4, little);
    if (ifd + 2 > tiff.length) return 1;
    const count = view.getUint16(ifd, little);
    for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > tiff.length) return 1;
        if (view.getUint16(entry, little) === 0x0112) {
            const value = view.getUint16(entry + 8, little);
            return value >= 1 && value <= 8 ? value : 1;
        }
    }
    return 1;
}

// A minimal big-endian EXIF APP1 segment holding only the orientation tag.
function orientationSegment(orientation) {
    const body = new Uint8Array([
        0x45, 0x78, 0x69, 0x66, 0, 0, // "Exif\0\0"
        0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, // TIFF header, IFD0 at 8
        0, 1, // one entry
        0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, // Orientation, SHORT, 1 value
        0, 0, 0, 0, // no next IFD
    ]);
    const length = body.length + 2;
    return concat([new Uint8Array([0xff, 0xe1, length >> 8, length & 0xff]), body]);
}

function stripJpeg(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 4 || view.getUint16(0) !== JPEG_SOI) return null;
    const kept = [bytes.subarray(0, 2)];
    let offset = 2, orientation = 1, removed = 0;
    while (offset + 4 <= bytes.length) {
        if (bytes[offset] !== 0xff) return null;
        const marker = bytes[offset + 1];
        if (marker === 0xda) { // start of scan: the rest is image data
            const out = [...kept];
            if (orientation !== 1) out.splice(1, 0, orientationSegment(orientation));
            out.push(bytes.subarray(offset));
            return removed ? { bytes: concat(out), removed } : { bytes, removed: 0 };
        }
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { kept.push(bytes.subarray(offset, offset + 2)); offset += 2; continue; }
        const length = view.getUint16(offset + 2);
        if (length < 2 || offset + 2 + length > bytes.length) return null;
        const segment = bytes.subarray(offset, offset + 2 + length), payload = segment.subarray(4);
        const isApp = marker >= 0xe1 && marker <= 0xef;
        const keepApp = (marker === 0xe2 && ascii(payload, 0, 12) === 'ICC_PROFILE\0') || (marker === 0xee && ascii(payload, 0, 5) === 'Adobe');
        if (marker === 0xe1 && ascii(payload, 0, 6) === 'Exif\0\0') orientation = exifOrientation(payload);
        if ((isApp && !keepApp) || marker === 0xfe) removed++;
        else kept.push(segment);
        offset += 2 + length;
    }
    return null;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
function stripPng(bytes) {
    if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const kept = [bytes.subarray(0, 8)];
    let offset = 8, removed = 0;
    while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset), type = ascii(bytes, offset + 4, 4), end = offset + 12 + length;
        if (end > bytes.length) return null;
        if (PNG_DROP.has(type)) removed++; else kept.push(bytes.subarray(offset, end));
        offset = end;
        if (type === 'IEND') return removed ? { bytes: concat(kept), removed } : { bytes, removed: 0 };
    }
    return null;
}

function stripWebp(bytes) {
    if (bytes.length < 12 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunks = [];
    let offset = 12, removed = 0;
    while (offset + 8 <= bytes.length) {
        const type = ascii(bytes, offset, 4), size = view.getUint32(offset + 4, true), end = offset + 8 + size + (size & 1);
        if (offset + 8 + size > bytes.length) return null;
        if (type === 'EXIF' || type === 'XMP ') removed++;
        else chunks.push(bytes.slice(offset, Math.min(end, bytes.length)));
        offset = end;
    }
    if (!removed) return { bytes, removed: 0 };
    for (const chunk of chunks) {
        if (ascii(chunk, 0, 4) === 'VP8X' && chunk.length >= 9) chunk[8] &= ~0x0c; // clear EXIF (0x08) and XMP (0x04) flags
    }
    const body = concat(chunks), header = new Uint8Array(12);
    header.set([0x52, 0x49, 0x46, 0x46]);
    new DataView(header.buffer).setUint32(4, 4 + body.length, true);
    header.set([0x57, 0x45, 0x42, 0x50], 8);
    return { bytes: concat([header, body]), removed };
}

/**
 * Returns `{ blob, stripped }`. `stripped` is true when metadata was removed;
 * unsupported or malformed images come back unchanged.
 */
export async function stripPhotoMetadata(blob) {
    const type = (blob?.type || '').toLowerCase();
    const strip = type === 'image/jpeg' || type === 'image/jpg' ? stripJpeg : type === 'image/png' ? stripPng : type === 'image/webp' ? stripWebp : null;
    if (!strip) return { blob, stripped: false };
    let result = null;
    try { result = strip(u8(await blob.arrayBuffer())); } catch { result = null; }
    if (!result || !result.removed) return { blob, stripped: false };
    return { blob: new Blob([result.bytes], { type: blob.type }), stripped: true };
}

export const _internal = { stripJpeg, stripPng, stripWebp, exifOrientation };
