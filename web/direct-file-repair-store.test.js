import { describe, expect, it, vi, afterEach } from 'vitest';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { directFileTransaction, DIRECT_FILE_DATABASE } from './direct-file-db.js';
import { createDirectFileStore } from './direct-file-store.js';
import { directRepairSession } from './direct-file-repair-protocol.js';
import { encodeDirectFileChunk, encodeDirectFileEnd, DIRECT_CHUNK_BYTES, directFileDigest } from './direct-file-frames.js';
import { directFileScope, encodeDirectFileControl } from './direct-file-protocol.js';
import { repairFixture } from './scripts/direct-file-repair-fixtures.mjs';
import { alice, bob, now, uuid, control } from './scripts/direct-file-fixtures.mjs';
afterEach(() => vi.restoreAllMocks());
const mutate = (h, index, table, work) => directFileTransaction(h.databases[index], table, 'readwrite', (store, done) => { work(store); done(true); });
describe('durable recipient consent and recovery prefixes', () => {
    it('upgrades version five without dropping retained sources, pending controls or archived completion authority', async () => {
        const h = await repairFixture(), scope = directFileScope(alice, bob);
        await h.stores[0].retainSource(scope, h.value.transferId, h.value.file, h.blob);
        await h.stores[0].journal.compact(alice, bob.webId);
        const next = { ...h.value, transferId: uuid(900), eventId: uuid(901) };
        await h.stores[0].admitOffer(scope, encodeDirectFileControl(next), h.blob);
        const schema = { sources: [['scope', 'scope']], controls: [['scope', 'scope']], inbox: [['scope', 'scope'], ['owner', 'owner']],
            checkpoints: [['scope', 'scope'], ['owner', 'owner']], checkpoint_chunks: [['transfer', 'transfer']], reconnects: [['transfer', 'transfer']],
            archives: [['owner', 'owner'], ['peerDate', ['peer', 'compactedAt']], ['lookup', ['peer', 'transferId']], ['events', 'events', { multiEntry: true }]], replays: [['owner', 'owner']] };
        const snapshot = await directFileTransaction(h.databases[0], Object.keys(schema), 'readonly', (stores, done) => {
            const rows = {}; for (const name of Object.keys(schema)) { const request = stores[name].getAll(); request.onsuccess = () => { rows[name] = request.result; if (Object.keys(rows).length === Object.keys(schema).length) done(rows); }; }
        });
        const old = new IDBFactory();
        await new Promise((resolve, reject) => {
            const request = old.open(DIRECT_FILE_DATABASE, 5);
            request.onupgradeneeded = () => {
                for (const [name, indices] of Object.entries(schema)) {
                    const store = request.result.createObjectStore(name, { keyPath: 'key' });
                    for (const [label, field, options] of indices) store.createIndex(label, field, options);
                    for (const row of snapshot[name]) store.put(row);
                }
            };
            request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error);
        });
        const upgraded = createDirectFileStore({ dbApi: old, keyRange: IDBKeyRange });
        expect(await (await upgraded.source(scope, h.value.transferId)).blob.arrayBuffer()).toEqual(h.bytes.buffer);
        expect((await upgraded.control(scope, next.eventId)).state).toBe('pending');
        expect((await upgraded.repairs.inspect(h.args(0))).receipt).toEqual(h.receipt);
        await upgraded.repairs.request({ ...h.args(0), control: await h.request() });
        expect((await upgraded.repairs.load(h.args(0))).bytes).toBe(0);
    });
    it('requires the exact original authenticated acceptance and receipt, including cold archive evidence', async () => {
        const h = await repairFixture();
        for (const index of [0, 1]) {
            const self = index ? bob : alice, peer = index ? alice : bob;
            expect((await h.stores[index].repairs.inspect(h.args(index))).receipt).toEqual(h.receipt);
            expect((await h.stores[index].journal.compact(self, peer.webId)).archived).toBe(1);
            expect((await h.stores[index].repairs.inspect(h.args(index))).receipt).toEqual(h.receipt);
        }
        await h.stores[0].repairs.request({ ...h.args(0), control: await h.request() });
        const missing = await repairFixture();
        await mutate(missing, 0, 'inbox', store => store.delete(JSON.stringify([directFileScope(alice, bob), missing.receipt.eventId])));
        await expect(missing.stores[0].repairs.inspect(missing.args(0))).rejects.toThrow('completion authority');
        await expect(missing.stores[0].repairs.request({ ...missing.args(0), control: await missing.request() })).rejects.toThrow();
        expect(await missing.stores[0].repairs.load(missing.args(0))).toBeNull();
    });
    it('consumes explicit permission once and never reopens a consumed grant after reload', async () => {
        const h = await repairFixture(), request = await h.request(), grant = h.grant(request);
        await h.stores[0].repairs.request({ ...h.args(0), control: request });
        await h.retain(1, request, 'pending');
        await expect(h.stores[1].repairs.receiveRequest({ ...h.args(1), control: request })).rejects.toThrow('Unauthenticated');
        await h.retain(1, request); await h.stores[1].repairs.receiveRequest({ ...h.args(1), control: request });
        await h.stores[1].repairs.respond({ ...h.args(1), request, control: grant });
        await expect(h.stores[1].repairs.consume({ ...h.args(1), request, grant })).rejects.toThrow('Unauthenticated');
        await h.retain(1, grant); await h.retain(0, grant);
        const results = await Promise.all([1, 2].map(() => h.stores[0].repairs.consume({ ...h.args(0), request, grant })));
        expect(results.filter(row => row.fresh)).toHaveLength(1);
        expect((await h.stores[0].repairs.consume({ ...h.args(0), request, grant })).fresh).toBe(false);
        await expect(h.stores[1].repairs.respond({ ...h.args(1), request, control: grant })).rejects.toThrow('consent changed');
    });
    it('bounds simultaneous requests atomically and preserves the attempt limit after checkpoints are removed', async () => {
        const h = await repairFixture();
        await h.stores[0].repairs.request({ ...h.args(0), control: await h.request(1) });
        const request = await h.request(2);
        const results = await Promise.allSettled([1, 2].map(() => h.stores[0].repairs.request({ ...h.args(0), control: request })));
        expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
        await expect(h.stores[0].repairs.request({ ...h.args(0), control: await h.request(3) })).rejects.toMatchObject({ code: 'repair_full' });
        for (const attempt of [1, 2]) await h.stores[0].repairs.close({ ...h.args(0), request: await h.request(attempt) });
        for (const attempt of [3, 4]) {
            const next = await h.request(attempt); await h.stores[0].repairs.request({ ...h.args(0), control: next });
            await h.stores[0].repairs.close({ ...h.args(0), request: next });
        }
        await h.stores[0].repairs.drop(h.args(0));
        expect((await h.stores[0].repairs.inspect(h.args(0))).attempt).toBe(4);
        await expect(h.stores[0].repairs.request({ ...h.args(0), control: await h.request(1) })).rejects.toThrow('Invalid');
    });
    it('serializes consent for the last connection slot without leaking a losing grant', async () => {
        const h = await repairFixture(), requests = await Promise.all([1, 2, 3].map(value => h.request(value)));
        for (const request of requests) { await h.retain(1, request); await h.stores[1].repairs.receiveRequest({ ...h.args(1), control: request }); }
        await h.stores[1].repairs.respond({ ...h.args(1), request: requests[0], control: h.grant(requests[0]) });
        const results = await Promise.allSettled(requests.slice(1).map(request => h.stores[1].repairs.respond({ ...h.args(1), request, control: h.grant(request) })));
        expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
        expect(results.find(row => row.status === 'rejected').reason.code).toBe('repair_full');
        const rows = (await h.stores[1].repairs.inspect(h.args(1))).rows;
        expect(rows.filter(row => row.responseText)).toHaveLength(2);
    });
    it('atomically refuses a full outgoing journal without leaking request or checkpoint custody', async () => {
        const h = await repairFixture();
        for (let i = 0; i < 127; i++) await h.retain(0, control(h.value, 'cancel', { eventId: uuid(1000 + i), reason: 'cancelled' }));
        await expect(h.stores[0].repairs.request({ ...h.args(0), control: await h.request() })).rejects.toMatchObject({ code: 'control_full' });
        const data = await h.stores[0].repairs.inspect(h.args(0)); expect(data.rows).toEqual([]); expect(data.checkpoint).toBeUndefined();
    });
    it('orders durable chunks, rejects gaps and preserves verified prefixes across a fresh request', async () => {
        const h = await repairFixture({ size: 2 * DIRECT_CHUNK_BYTES + 17 }), pair = await h.exchange();
        const args = { ...h.args(0), ...pair };
        await expect(h.stores[0].repairs.append({ ...args, frame: encodeDirectFileChunk(1, h.bytes.slice(0, DIRECT_CHUNK_BYTES)) })).rejects.toThrow();
        await h.stores[0].repairs.append({ ...args, frame: encodeDirectFileChunk(0, h.bytes.slice(0, DIRECT_CHUNK_BYTES)) });
        expect((await h.stores[0].repairs.load(h.args(0))).bytes).toBe(DIRECT_CHUNK_BYTES);
        await expect(h.stores[0].repairs.append({ ...args, frame: encodeDirectFileChunk(0, h.bytes.slice(0, DIRECT_CHUNK_BYTES)) })).rejects.toThrow();
        await h.stores[0].repairs.close({ ...h.args(0), request: pair.request });
        const request = await h.request(2, { bytes: DIRECT_CHUNK_BYTES, prefixDigest: await directFileDigest(h.bytes.slice(0, DIRECT_CHUNK_BYTES)) });
        const next = await h.exchange(request), synthetic = directRepairSession(h.value, next.request, next.grant);
        for (let index = 1; index * DIRECT_CHUNK_BYTES < h.bytes.length; index++)
            await h.stores[0].repairs.append({ ...h.args(0), ...next, frame: encodeDirectFileChunk(index, h.bytes.slice(index * DIRECT_CHUNK_BYTES, (index + 1) * DIRECT_CHUNK_BYTES)) });
        const end = encodeDirectFileEnd(synthetic.offer, next.request.eventId, { resumeEventId: next.request.eventId, ackEventId: next.grant.eventId });
        await h.stores[0].repairs.finish({ ...h.args(0), ...next, synthetic, end });
        const saved = await h.stores[0].repairs.load(h.args(0)); expect(saved.ended).toBe(true); expect(await saved.blob.arrayBuffer()).toEqual(h.bytes.buffer);
        await expect(h.stores[0].repairs.append({ ...args, frame: encodeDirectFileChunk(2, h.bytes.slice(-17)) })).rejects.toThrow();
    });
    it('rolls back a failed chunk write and rejects damaged retained bytes', async () => {
        const h = await repairFixture(), pair = await h.exchange(), add = IDBObjectStore.prototype.add;
        const spy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (...args) {
            if (this.name === 'repair_chunks') throw new DOMException('Full', 'QuotaExceededError');
            return add.apply(this, args);
        });
        await expect(h.stores[0].repairs.append({ ...h.args(0), ...pair, frame: encodeDirectFileChunk(0, h.bytes) })).rejects.toThrow();
        expect((await h.stores[0].repairs.load(h.args(0))).bytes).toBe(0); spy.mockRestore();
        await h.stores[0].repairs.append({ ...h.args(0), ...pair, frame: encodeDirectFileChunk(0, h.bytes) });
        await mutate(h, 0, 'repair_chunks', store => {
            const cursor = store.openCursor(); cursor.onsuccess = () => { const row = cursor.result; if (row) row.update({ ...row.value, bytes: new Uint8Array(h.bytes.length).buffer }); };
        });
        await expect(h.stores[0].repairs.load(h.args(0))).rejects.toMatchObject({ code: 'repair_checkpoint_failed' });
    });
    it('fences stopped grants before further bytes or completion and retains full local bytes after expiry', async () => {
        const h = await repairFixture(), pair = await h.exchange(), args = { ...h.args(0), ...pair };
        await h.stores[0].repairs.append({ ...args, frame: encodeDirectFileChunk(0, h.bytes) });
        const synthetic = directRepairSession(h.value, pair.request, pair.grant);
        const end = encodeDirectFileEnd(synthetic.offer, pair.request.eventId, { resumeEventId: pair.request.eventId, ackEventId: pair.grant.eventId });
        await h.stores[0].repairs.close({ ...h.args(0), request: pair.request });
        await expect(h.stores[0].repairs.finish({ ...args, synthetic, end })).rejects.toThrow('grant ended');
        expect((await h.stores[0].repairs.load(h.args(0))).bytes).toBe(h.bytes.length);
    });
    it('archives expired settled recovery metadata separately without hiding original file cards', async () => {
        const h = await repairFixture(), pair = await h.exchange();
        await h.stores[0].repairs.drop(h.args(0));
        expect((await h.stores[0].journal.compact(alice, bob.webId, { now })).archived).toBe(1);
        expect((await h.stores[0].journal.compact(alice, bob.webId, { now: now + 120001 })).archived).toBe(1);
        const recent = await h.stores[0].journal.recent(alice, bob.webId); expect(recent.map(row => row.transferId)).toEqual([h.value.transferId]);
        const archive = await h.stores[0].journal.lookup(alice, bob.webId, pair.request.transferId); expect(archive.protocol).toBe('repair');
        expect((await h.stores[0].repairs.inspect(h.args(0))).attempt).toBe(1);
    });
});
