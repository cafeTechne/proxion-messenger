import { describe, it, expect } from 'vitest';
import { DIRECT_CHUNK_BYTES, DIRECT_FRAME_BYTES, createDirectFileAssembler, encodeDirectFileChunk, encodeDirectFileEnd, verifyDirectFile } from './direct-file-frames.js';
import { offer, uuid } from './scripts/direct-file-fixtures.mjs';

async function fixture(size = 50000) {
    const bytes = new Uint8Array(size).map((_, index) => index % 251), value = await offer();
    value.file = { ...value.file, size, digest: [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('') };
    const frames = [];
    for (let offset = 0, index = 0; offset < size; offset += DIRECT_CHUNK_BYTES, index++) frames.push(encodeDirectFileChunk(index, bytes.subarray(offset, offset + DIRECT_CHUNK_BYTES)));
    return { value, bytes, frames, end: encodeDirectFileEnd(value, uuid(4)), receiver: createDirectFileAssembler(value, uuid(4)) };
}
describe('direct data-channel framing', () => {
    it.each([0, 1, DIRECT_CHUNK_BYTES, DIRECT_CHUNK_BYTES + 1, 2 * 1024 * 1024])('reconstructs and verifies exactly %i bytes with bounded frames', async size => {
        const h = await fixture(size);
        for (const frame of h.frames) { expect(frame.byteLength).toBeLessThanOrEqual(DIRECT_FRAME_BYTES); expect(h.receiver.push(frame).blob).toBe(null); }
        const result = h.receiver.push(h.end);
        expect(result.bytes).toBe(size); expect(new Uint8Array(await result.blob.arrayBuffer())).toEqual(h.bytes);
        expect(await verifyDirectFile(result.blob, h.value.file)).toBe(true);
        expect(() => h.receiver.push(h.end)).toThrow();
    });
    it('rejects a missing range, duplicate index, short middle chunk and extra bytes', async () => {
        const h = await fixture();
        expect(() => h.receiver.push(h.frames[1])).toThrow();
        for (const frame of [h.frames[0], encodeDirectFileChunk(1, new Uint8Array(1))]) {
            const receiver = createDirectFileAssembler(h.value, uuid(4)); receiver.push(h.frames[0]);
            expect(() => receiver.push(frame)).toThrow();
        }
        const full = await fixture(1); full.receiver.push(full.frames[0]);
        expect(() => full.receiver.push(encodeDirectFileChunk(1, new Uint8Array(1)))).toThrow();
    });
    it('refuses malformed headers, oversized or empty frames and non-wire objects', async () => {
        const h = await fixture();
        const magic = h.frames[0].slice(0); new DataView(magic).setUint32(0, 0);
        const length = h.frames[0].slice(0); new DataView(length).setUint32(8, 1);
        for (const bad of [magic, length, new ArrayBuffer(12), new ArrayBuffer(DIRECT_FRAME_BYTES + 1), new Uint8Array(12), new Blob(['x']), null, {}, 'x'.repeat(513)]) {
            const receiver = createDirectFileAssembler(h.value, uuid(4)); expect(() => receiver.push(bad)).toThrow();
            expect(() => receiver.push(h.frames[0])).toThrow();
        }
    });
    it('binds the end frame to complete bytes and the exact manifest/session', async () => {
        const h = await fixture(); expect(() => h.receiver.push(h.end)).toThrow();
        for (const change of [{ v: 2 }, { kind: 'receipt' }, { sessionId: uuid(8) }, { transferId: uuid(9) }, { size: 1 }, { digest: 'a'.repeat(64) }, { payload: 'hidden' }]) {
            const receiver = createDirectFileAssembler(h.value, uuid(4)); h.frames.forEach(frame => receiver.push(frame));
            expect(() => receiver.push(JSON.stringify({ ...JSON.parse(h.end), ...change }))).toThrow();
        }
    });
    it('snapshots accepted bytes and rejects altered content at verification', async () => {
        const h = await fixture(1); h.receiver.push(h.frames[0]); new Uint8Array(h.frames[0])[12] = 99;
        expect(await verifyDirectFile(h.receiver.push(h.end).blob, h.value.file)).toBe(true);
        expect(await verifyDirectFile(new Blob([new Uint8Array([99])]), h.value.file)).toBe(false);
        expect(await verifyDirectFile(new Blob([h.bytes]), h.value.file, () => false)).toBe(false);
        expect(await verifyDirectFile(new Blob([h.bytes, h.bytes]), h.value.file)).toBe(false);
    });
    it('refuses blocked executable bytes even with a matching declared digest', async () => {
        const h = await fixture(4), bytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46]);
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        expect(await verifyDirectFile(new Blob([bytes]), { ...h.value.file, digest })).toBe(false);
    });
    it('bounds producer frames and invalidates released receive buffers', async () => {
        const h = await fixture(); h.receiver.clear(); expect(() => h.receiver.push(h.frames[0])).toThrow();
        for (const [index, bytes] of [[-1, new Uint8Array(1)], [0, new Uint8Array(0)], [0, new Uint8Array(DIRECT_CHUNK_BYTES + 1)], [0.5, new Uint8Array(1)]])
            expect(() => encodeDirectFileChunk(index, bytes)).toThrow();
    });
    it('keeps the original manifest if a caller mutates its object during assembly or verification', async () => {
        const h = await fixture(1), file = { ...h.value.file };
        const verifying = verifyDirectFile(new Blob([h.bytes]), file); file.digest = 'f'.repeat(64);
        h.value.file.size = 3; h.value.transferId = uuid(999);
        h.receiver.push(h.frames[0]); expect((h.receiver.push(h.end)).blob.size).toBe(1);
        expect(await verifying).toBe(true);
    });
});
