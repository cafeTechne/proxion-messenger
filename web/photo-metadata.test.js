import { describe, expect, it } from 'vitest';
import { stripPhotoMetadata, _internal } from './photo-metadata.js';

const enc = new TextEncoder();
const bytes = (...parts) => {
    const arrays = parts.map(part => typeof part === 'string' ? enc.encode(part) : Uint8Array.from(part));
    const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
    let o = 0; for (const a of arrays) { out.set(a, o); o += a.length; }
    return out;
};
const seg = (marker, payload) => { const p = typeof payload === 'string' ? enc.encode(payload) : payload; const len = p.length + 2; return bytes([0xff, marker, len >> 8, len & 0xff], p); };
const contains = (hay, needle) => { const n = enc.encode(needle); outer: for (let i = 0; i + n.length <= hay.length; i++) { for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer; return true; } return false; };

// EXIF (big-endian) with Orientation=6 and a fake GPS payload after the IFD.
function exif(orientation) {
    const tiff = bytes([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0], 'GPS 52.5200N 13.4050E iPhone 15');
    return bytes('Exif\0\0', tiff);
}
function jpeg({ orientation = 6 } = {}) {
    return bytes([0xff, 0xd8], seg(0xe1, exif(orientation)), seg(0xe1, 'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>creator: Alice</x:xmpmeta>'),
        seg(0xe2, bytes('ICC_PROFILE\0', [1, 1, 9, 9, 9])), seg(0xfe, 'shot at home'), seg(0xdb, [0, 1, 2, 3]),
        [0xff, 0xda, 0, 4, 7, 7], 'SCANDATA', [0xff, 0xd9]);
}
const chunk = (type, data) => { const d = typeof data === 'string' ? enc.encode(data) : data; const len = d.length; return bytes([len >>> 24, (len >> 16) & 255, (len >> 8) & 255, len & 255], type, d, [0, 0, 0, 0]); };
const png = () => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], chunk('IHDR', new Uint8Array(13)), chunk('tEXt', 'Author\0Alice'),
    chunk('eXIf', 'GPS 52.52N'), chunk('tIME', new Uint8Array(7)), chunk('IDAT', 'PIXELS'), chunk('IEND', new Uint8Array(0)));
const riff = (type, data) => { const d = typeof data === 'string' ? enc.encode(data) : data; const pad = d.length & 1 ? [0] : []; return bytes(type, [d.length & 255, (d.length >> 8) & 255, 0, 0], d, pad); };
function webp() {
    const body = bytes(riff('VP8X', [0x0c, 0, 0, 0, 1, 0, 0, 1, 0, 0]), riff('VP8 ', 'FRAMEDATA'), riff('EXIF', 'GPS 52.52N'), riff('XMP ', '<x>Alice</x>'));
    const size = 4 + body.length;
    return bytes('RIFF', [size & 255, (size >> 8) & 255, 0, 0], 'WEBP', body);
}
const asBlob = (data, type) => new Blob([data], { type });
const read = async blob => new Uint8Array(await blob.arrayBuffer());

describe('photo metadata stripping', () => {
    it('removes EXIF, XMP and comments from JPEG, keeps colour profile, orientation and image data', async () => {
        const { blob, stripped } = await stripPhotoMetadata(asBlob(jpeg(), 'image/jpeg'));
        const out = await read(blob);
        expect(stripped).toBe(true);
        for (const secret of ['GPS', 'iPhone', 'Alice', 'shot at home', 'xmpmeta']) expect(contains(out, secret)).toBe(false);
        expect(contains(out, 'ICC_PROFILE')).toBe(true);
        expect(contains(out, 'SCANDATA')).toBe(true);
        expect([out[0], out[1]]).toEqual([0xff, 0xd8]);
        const app1 = out.subarray(2);
        expect(app1[1]).toBe(0xe1);
        expect(_internal.exifOrientation(app1.subarray(4, 4 + ((app1[2] << 8) | app1[3]) - 2))).toBe(6);
        expect(blob.type).toBe('image/jpeg');
    });

    it('adds no EXIF block when the orientation is the default', async () => {
        const out = await read((await stripPhotoMetadata(asBlob(jpeg({ orientation: 1 }), 'image/jpeg'))).blob);
        expect(contains(out, 'Exif')).toBe(false);
    });

    it('removes text, EXIF and time chunks from PNG', async () => {
        const { blob, stripped } = await stripPhotoMetadata(asBlob(png(), 'image/png'));
        const out = await read(blob);
        expect(stripped).toBe(true);
        for (const secret of ['Alice', 'GPS', 'tIME', 'tEXt', 'eXIf']) expect(contains(out, secret)).toBe(false);
        expect(contains(out, 'PIXELS')).toBe(true); expect(contains(out, 'IEND')).toBe(true);
    });

    it('removes EXIF and XMP from WebP and clears their flags', async () => {
        const { blob, stripped } = await stripPhotoMetadata(asBlob(webp(), 'image/webp'));
        const out = await read(blob);
        expect(stripped).toBe(true);
        expect(contains(out, 'GPS')).toBe(false); expect(contains(out, 'Alice')).toBe(false);
        expect(contains(out, 'FRAMEDATA')).toBe(true);
        const view = new DataView(out.buffer);
        expect(view.getUint32(4, true)).toBe(out.length - 8);
        expect(out[20] & 0x0c).toBe(0); // VP8X flags byte
    });

    it('leaves other types, clean images and malformed files unchanged', async () => {
        for (const [data, type] of [[enc.encode('%PDF-1.7 GPS'), 'application/pdf'], [bytes([0xff, 0xd8, 0xff, 0xda, 0, 2, 1]), 'image/jpeg'], [bytes([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]), 'image/jpeg'], [enc.encode('not a png'), 'image/png']]) {
            const input = asBlob(data, type);
            const result = await stripPhotoMetadata(input);
            expect(result.stripped).toBe(false);
            expect(result.blob).toBe(input);
        }
    });

    it('wipes udta/uuid and Exif/XMP items from ISOBMFF (HEIC/AVIF) containers in-place', async () => {
        const box = (type, payload) => {
            const out = new Uint8Array(8 + payload.length);
            new DataView(out.buffer).setUint32(0, out.length);
            out.set(enc.encode(type), 4);
            out.set(payload, 8);
            return out;
        };
        const ftyp = box('ftyp', enc.encode('avif\0\0\0\0avifmif1'));
        const udta = box('udta', enc.encode('GPS:37.7749,-122.4194'));
        const mdat = box('mdat', enc.encode('IMAGEDATA'));
        const isobmff = new Uint8Array(ftyp.length + udta.length + mdat.length);
        isobmff.set(ftyp, 0); isobmff.set(udta, ftyp.length); isobmff.set(mdat, ftyp.length + udta.length);

        const { blob, stripped } = await stripPhotoMetadata(asBlob(isobmff, 'image/avif'));
        const out = await read(blob);
        expect(stripped).toBe(true);
        expect(out.length).toBe(isobmff.length);
        expect(contains(out, 'GPS')).toBe(false);
        expect(contains(out, 'IMAGEDATA')).toBe(true);
    });
});
