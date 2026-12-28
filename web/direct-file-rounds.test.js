import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createDirectFileStore } from './direct-file-store.js';
import { DIRECT_CHUNK_BYTES, encodeDirectFileChunk, encodeDirectFileEnd } from './direct-file-frames.js';
import { directFileScope, encodeDirectFileControl, DIRECT_RESUME_ATTEMPTS } from './direct-file-protocol.js';
import { resumeFixture, inbox } from './scripts/direct-file-resume-fixtures.mjs';
import { alice, bob, now, uuid, control, sdp } from './scripts/direct-file-fixtures.mjs';

describe('durable monotone reconnect admission', () => {
    it('reserves the request with the prefix write fence and retains exact intent across reload', async () => {
        const h = await resumeFixture(), request = await h.reserve();
        const restored = createDirectFileStore({ dbApi: h.recipientDb, keyRange: IDBKeyRange }), info = await restored.reconnects.inspect(h.base);
        expect(info.latest).toMatchObject({ attempt: 1, requestText: encodeDirectFileControl(request), used: false });
        expect((await restored.checkpoints.load(h.base)).bytes).toBe(DIRECT_CHUNK_BYTES);
        await expect(h.recipient.checkpoints.append({ ...h.base, sessionId: request.sessionId, frame: encodeDirectFileChunk(1, h.bytes.subarray(DIRECT_CHUNK_BYTES, 2 * DIRECT_CHUNK_BYTES)) })).rejects.toThrow();
        expect((await restored.control(h.recipientScope, request.eventId)).state).toBe('pending');
    });
    it('consumes a source acknowledgement before connection startup and never replaces it on replay', async () => {
        const h = await resumeFixture(), request = await h.reserve(), ack = h.response(request);
        expect((await h.source.reconnects.acknowledge({ ...h.sourceBase, request, ack })).fresh).toBe(true);
        const restored = createDirectFileStore({ dbApi: h.sourceDb, keyRange: IDBKeyRange });
        const replay = await restored.reconnects.acknowledge({ ...h.sourceBase, request, ack: { ...ack, eventId: uuid(99) } });
        expect(replay.fresh).toBe(false); expect(replay.row.responseText).toBe(encodeDirectFileControl(ack));
        expect(await restored.control(h.sourceScope, uuid(99))).toBe(null);
    });
    it('consumes the recipient connection before startup and only lets the new pair append or finish', async () => {
        const h = await resumeFixture(), request = await h.reserve(), ack = await h.connect(request);
        const restored = createDirectFileStore({ dbApi: h.recipientDb, keyRange: IDBKeyRange });
        expect((await restored.reconnects.connect({ ...h.base, request, ack })).fresh).toBe(false);
        const generation = { resumeEventId: request.eventId, ackEventId: ack.eventId }, args = { ...h.base, sessionId: request.sessionId, generation };
        const frame = encodeDirectFileChunk(1, h.bytes.subarray(DIRECT_CHUNK_BYTES, 2 * DIRECT_CHUNK_BYTES));
        await expect(restored.checkpoints.append({ ...args, generation: { ...generation, ackEventId: uuid(99) }, frame })).rejects.toThrow();
        await restored.checkpoints.append({ ...args, frame });
        await restored.checkpoints.append({ ...args, frame: encodeDirectFileChunk(2, h.bytes.subarray(2 * DIRECT_CHUNK_BYTES)) });
        await expect(restored.checkpoints.finish({ ...args, end: encodeDirectFileEnd(h.value, request.sessionId) })).rejects.toThrow();
        await restored.checkpoints.finish({ ...args, end: encodeDirectFileEnd(h.value, request.sessionId, generation) });
        expect(await restored.checkpoints.load(h.base)).toMatchObject({ complete: true, prefixDigest: h.value.file.digest });
        expect((await restored.outgoingTo(bob, alice.webId)).some(row => row.kind === 'receipt')).toBe(false);
    });
    it('requires ready authenticated request and response records before admitting either side', async () => {
        const h = await resumeFixture(), request = await h.request(), ack = h.response(request);
        await h.recipient.reconnects.request({ ...h.base, control: request }); await inbox(h.source, alice, request, false);
        await expect(h.source.reconnects.acknowledge({ ...h.sourceBase, request, ack })).rejects.toThrow('Unauthenticated');
        await inbox(h.recipient, bob, ack, false);
        await expect(h.recipient.reconnects.connect({ ...h.base, request, ack })).rejects.toThrow('Unauthenticated');
        expect((await h.recipient.reconnects.inspect(h.base)).latest.used).toBe(false);
    });
    it('atomically chooses one concurrent request for a single attempt without orphan controls', async () => {
        const h = await resumeFixture(), requests = [await h.request(), await h.request(1, { eventId: uuid(999) })];
        const results = await Promise.allSettled(requests.map(value => h.recipient.reconnects.request({ ...h.base, control: value })));
        expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
        for (let i = 0; i < results.length; i++) expect(!!await h.recipient.control(h.recipientScope, requests[i].eventId)).toBe(results[i].status === 'fulfilled');
        expect((await h.recipient.reconnects.inspect(h.base)).rows).toHaveLength(1);
    });
    it('advances at most the attempt limit, retaining every previous control and ignoring lower source attempts', async () => {
        const h = await resumeFixture(), first = await h.reserve();
        for (let attempt = 2; attempt <= DIRECT_RESUME_ATTEMPTS; attempt++) await h.reserve(await h.request(attempt));
        const last = await h.request(DIRECT_RESUME_ATTEMPTS), ack = h.response(last);
        expect((await h.source.reconnects.acknowledge({ ...h.sourceBase, request: last, ack })).fresh).toBe(true);
        expect((await h.source.reconnects.acknowledge({ ...h.sourceBase, request: first, ack: h.response(first) })).fresh).toBe(false);
        await expect(h.recipient.reconnects.request({ ...h.base, control: { ...last, eventId: uuid(999) } })).rejects.toMatchObject({ code: 'resume_limit' });
        expect((await h.recipient.reconnects.inspect(h.base)).rows).toHaveLength(DIRECT_RESUME_ATTEMPTS);
        expect((await h.recipient.outgoingTo(bob, alice.webId)).map(row => row.kind).filter(kind => kind === 'resume')).toHaveLength(DIRECT_RESUME_ATTEMPTS);
        expect((await h.recipient.control(h.recipientScope, h.accept.eventId)).state).toBe('submitted');
    });
    it('does not reserve metadata or change the prefix fence when the control journal is full', async () => {
        const h = await resumeFixture(), request = await h.request();
        for (let i = 0; i < 127; i++) await h.recipient.putControl(h.recipientScope, encodeDirectFileControl(control(h.value, 'signal', {
            from: bob, to: alice, sessionId: h.accept.sessionId, eventId: uuid(4000 + i), signal: { kind: 'description', type: 'answer', sdp } })));
        await expect(h.recipient.reconnects.request({ ...h.base, control: request })).rejects.toMatchObject({ code: 'control_full' });
        expect((await h.recipient.reconnects.inspect(h.base)).rows).toEqual([]);
        expect((await h.recipient.checkpoints.info(h.base)).generation).toBeUndefined();
    });
    it('journals a source refusal as consumed feedback, leaving the prefix and original acceptance intact', async () => {
        const h = await resumeFixture(), request = await h.reserve(), refusal = h.response(request, { reason: 'source_missing' });
        expect((await h.source.reconnects.acknowledge({ ...h.sourceBase, request, ack: refusal })).fresh).toBe(true);
        await inbox(h.recipient, bob, refusal);
        expect((await h.recipient.reconnects.connect({ ...h.base, request, ack: refusal })).fresh).toBe(true);
        expect((await h.recipient.checkpoints.load(h.base)).bytes).toBe(DIRECT_CHUNK_BYTES);
        const next = await h.request(2); await h.recipient.reconnects.request({ ...h.base, control: next });
        expect((await h.recipient.reconnects.inspect(h.base)).latest.attempt).toBe(2);
    });
    it('refuses new admission after cancellation, expiry or loss of the current account', async () => {
        const h = await resumeFixture(), request = await h.request();
        await expect(h.recipient.reconnects.request({ ...h.base, control: request, current: () => false })).rejects.toThrow();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 180000);
        try { await expect(h.recipient.reconnects.request({ ...h.base, control: request })).rejects.toThrow(); } finally { clock.mockRestore(); }
        await inbox(h.recipient, bob, control(h.value, 'cancel', { eventId: uuid(99), reason: 'cancelled' }));
        await expect(h.recipient.reconnects.request({ ...h.base, control: request })).rejects.toThrow('acceptance');
        expect((await h.recipient.checkpoints.load(h.base)).bytes).toBe(DIRECT_CHUNK_BYTES);
    });
    it('upgrades schema 3 with exact prefix and authority records preserved', async () => {
        const h = await resumeFixture(), tables = ['sources', 'controls', 'inbox', 'checkpoints', 'checkpoint_chunks'];
        const oldDb = await new Promise(resolve => { const r = h.recipientDb.open('proxion-direct-files-v1'); r.onsuccess = () => resolve(r.result); });
        const records = await new Promise(resolve => {
            const tx = oldDb.transaction(tables), result = {};
            for (const name of tables) { const r = tx.objectStore(name).getAll(); r.onsuccess = () => { result[name] = r.result; }; }
            tx.oncomplete = () => resolve(result);
        }); oldDb.close();
        const dbApi = new IDBFactory(), db = await new Promise(resolve => {
            const r = dbApi.open('proxion-direct-files-v1', 3); r.onupgradeneeded = () => {
                for (const name of tables) { const store = r.result.createObjectStore(name, { keyPath: 'key' });
                    if (name === 'checkpoint_chunks') store.createIndex('transfer', 'transfer');
                    else { store.createIndex('scope', 'scope'); if (['inbox', 'checkpoints'].includes(name)) store.createIndex('owner', 'owner'); }
                }
            }; r.onsuccess = () => resolve(r.result);
        });
        await new Promise(resolve => { const tx = db.transaction(tables, 'readwrite'); for (const name of tables) for (const row of records[name]) tx.objectStore(name).put(row); tx.oncomplete = resolve; }); db.close();
        const restored = createDirectFileStore({ dbApi, keyRange: IDBKeyRange });
        expect((await restored.checkpoints.load(h.base)).bytes).toBe(DIRECT_CHUNK_BYTES);
        expect((await restored.reconnects.inspect(h.base)).rows).toEqual([]);
        await restored.reconnects.request({ ...h.base, control: await h.request() });
        expect((await restored.control(directFileScope(bob, alice), h.accept.eventId)).state).toBe('submitted');
    });
});
