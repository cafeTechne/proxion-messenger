import { describe, expect, it } from 'vitest';
import { DIRECT_FILE_PREFIX, DIRECT_RESUME_PREFIX, directFileControl, encodeDirectFileControl, decodeDirectFileControl,
    directFileResumeRequest, directFileResumePair, directFileResumeResponse, DIRECT_RESUME_ATTEMPTS } from './direct-file-protocol.js';
import { DIRECT_CHUNK_BYTES, encodeDirectFileChunk, encodeDirectFileEnd, createDirectFileAssembler } from './direct-file-frames.js';
import { resumeFixture } from './scripts/direct-file-resume-fixtures.mjs';
import { alice, bob, now, uuid, control, sdp } from './scripts/direct-file-fixtures.mjs';

describe('separately versioned reconnect metadata and framing', () => {
    it('preserves v1 offers and receipts while round-tripping v2 reconnect controls canonically', async () => {
        const h = await resumeFixture(), request = await h.request(), ack = h.response(request);
        expect(encodeDirectFileControl(h.value).startsWith(DIRECT_FILE_PREFIX)).toBe(true);
        for (const value of [request, ack, h.response(request, { reason: 'source_missing' }), control(h.value, 'resume-signal', { v: 2, sessionId: h.accept.sessionId,
            resumeEventId: request.eventId, ackEventId: ack.eventId, signal: { kind: 'description', type: 'offer', sdp }, expiresAt: now + 120000 })]) {
            const text = encodeDirectFileControl(value); expect(text.startsWith(DIRECT_RESUME_PREFIX)).toBe(true); expect(decodeDirectFileControl(text)).toEqual(value);
            expect(decodeDirectFileControl(text.replace(DIRECT_RESUME_PREFIX, DIRECT_FILE_PREFIX))).toBe(null);
        }
        expect(directFileControl({ ...request, v: 1 })).toBe(null); expect(directFileControl({ ...h.value, v: 2 })).toBe(null);
    });
    it('binds both event challenges, principals, session, attempt, prefix and original offer', async () => {
        const h = await resumeFixture(), request = await h.request(), ack = h.response(request);
        expect(directFileResumePair(h.value, request, ack)).toEqual({ request, ack });
        for (const change of [{ resumeEventId: uuid(99) }, { sessionId: uuid(99) }, { attempt: 2 }, { bytes: 0 }, { prefixDigest: 'a'.repeat(64) },
            { from: bob }, { to: alice }, { transferId: uuid(99) }, { offerEventId: uuid(99) }, { expiresAt: request.expiresAt + 1 }])
            expect(directFileResumePair(h.value, request, { ...ack, ...change })).toBe(null);
        for (const change of [{ attempt: 0 }, { attempt: DIRECT_RESUME_ATTEMPTS + 1 }, { bytes: -1 }, { bytes: 2 ** 30 }, { expiresAt: now + 120001 }, { data_b64: 'bytes' }, { chunks: [] }])
            expect(directFileControl({ ...request, ...change }, { now })).toBe(null);
    });
    it('allows aligned prefixes and an entire file waiting only for its end, never arbitrary gaps', async () => {
        const h = await resumeFixture();
        expect(directFileResumeRequest(h.value, await h.request(1, { bytes: 1 }))).toBe(null);
        expect(directFileResumeRequest(h.value, await h.request(1, { bytes: h.value.file.size }))).not.toBe(null);
        expect(directFileResumeRequest(h.value, await h.request(1, { bytes: DIRECT_CHUNK_BYTES * 3 }))).toBe(null);
    });
    it('treats a refusal as negotiation feedback rather than transfer cancellation or receipt', async () => {
        const h = await resumeFixture(), request = await h.request(), response = h.response(request, { reason: 'prefix_changed' });
        expect(directFileResumeResponse(h.value, request, response)).toEqual({ request, response });
        expect(directFileResumePair(h.value, request, response)).toBe(null);
        expect(directFileControl({ ...response, reason: 'committed' })).toBe(null);
        expect(directFileControl({ ...response, bytes: 0 })).toBe(null);
    });
    it('reconstructs the exact file from a snapshotted prefix and only missing global chunk indices', async () => {
        const h = await resumeFixture(), request = await h.request(), ack = h.response(request), generation = { resumeEventId: request.eventId, ackEventId: ack.eventId };
        const prefix = h.bytes.slice(0, DIRECT_CHUNK_BYTES).buffer, receiver = createDirectFileAssembler(h.value, request.sessionId, { prefix, generation });
        new Uint8Array(prefix).fill(0);
        for (let index = 1; index * DIRECT_CHUNK_BYTES < h.bytes.length; index++) receiver.push(encodeDirectFileChunk(index, h.bytes.subarray(index * DIRECT_CHUNK_BYTES, (index + 1) * DIRECT_CHUNK_BYTES)));
        const saved = receiver.push(encodeDirectFileEnd(h.value, request.sessionId, generation)); expect(await saved.blob.arrayBuffer()).toEqual(h.bytes.buffer);
    });
    it('rejects old ends, connection substitutions and attempts to resend the already retained prefix', async () => {
        const h = await resumeFixture(), request = await h.request(), ack = h.response(request), generation = { resumeEventId: request.eventId, ackEventId: ack.eventId };
        const receiver = () => createDirectFileAssembler(h.value, request.sessionId, { prefix: h.bytes.slice(0, DIRECT_CHUNK_BYTES).buffer, generation });
        expect(() => receiver().push(encodeDirectFileEnd(h.value, request.sessionId))).toThrow();
        expect(() => receiver().push(encodeDirectFileEnd(h.value, request.sessionId, { ...generation, ackEventId: uuid(99) }))).toThrow();
        expect(() => receiver().push(encodeDirectFileChunk(0, h.bytes.subarray(0, DIRECT_CHUNK_BYTES)))).toThrow();
        expect(() => createDirectFileAssembler(h.value, request.sessionId, { prefix: new ArrayBuffer(1), generation })).toThrow();
    });
});
