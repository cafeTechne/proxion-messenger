import { describe, expect, it, vi, afterEach } from 'vitest';
import { createDirectFileRepair } from './direct-file-repair.js';
import { createDirectFileSession } from './direct-file-session.js';
import { decodeDirectFileControl, directFileScope } from './direct-file-protocol.js';
import { encodeDirectFileChunk, encodeDirectFileEnd, DIRECT_CHUNK_BYTES } from './direct-file-frames.js';
import { directRepairSession } from './direct-file-repair-protocol.js';
import { repairFixture } from './scripts/direct-file-repair-fixtures.mjs';
import { alice, bob, now } from './scripts/direct-file-fixtures.mjs';

const live = [];
afterEach(() => { live.splice(0).forEach(value => value.dispose()); vi.restoreAllMocks(); });
const wait = async fn => vi.waitFor(async () => expect(await fn()).toBeTruthy(), { interval: 5, timeout: 2000 });
class Channel extends EventTarget {
    constructor(label) { super(); Object.assign(this, { label, protocol: 'proxion-direct-file-v2', ordered: true, maxRetransmits: null, maxPacketLifeTime: null, readyState: 'open', bufferedAmount: 0 }); }
    fire(data) { this.onmessage?.({ data }); }
    send() {}
    close() { this.readyState = 'closed'; this.onclose?.(); }
}
function owner(h, index, overrides = {}) {
    const self = index ? bob : alice, peer = index ? alice : bob, store = h.stores[index], sent = [], pcs = [];
    let current = true, historyValid = true, clock = now, version = 1, source = index ? h.blob : null, refusedKind = null;
    const sendProtected = vi.fn(async request => {
        const value = decodeDirectFileControl(request.text);
        if (value?.kind === refusedKind) return { accepted: false, id: request.id };
        sent.push(value); return { accepted: true, id: request.id };
    });
    class Connection {
        constructor() { this.sctp = { maxMessageSize: 65536 }; pcs.push(this); }
        createDataChannel(label) { this.channel = new Channel(label); return this.channel; }
        async createOffer() { return { type: 'offer', sdp: (await import('./scripts/direct-file-fixtures.mjs')).sdp }; }
        async createAnswer() { return { type: 'answer', sdp: (await import('./scripts/direct-file-fixtures.mjs')).sdp }; }
        async setLocalDescription(value) { this.localDescription = value; }
        async setRemoteDescription(value) { this.remoteDescription = value; }
        close() { this.closed = true; }
    }
    const commitFile = vi.fn(async () => true), captures = vi.fn(async () => ({ valid: historyValid }));
    const service = createDirectFileRepair({ offer: h.value, self, epoch: 1, store, sendProtected, PC: Connection, rtcConfiguration: { iceServers: [] },
        resolvePeer: async () => ({ principal: peer, version: 1, recoveryVersion: version }), loadSource: async () => source,
        captureHistory: captures, historyCurrent: () => historyValid, commitFile, current: () => current, now: () => clock,
        sessionFactory: createDirectFileSession, ...overrides });
    live.push(service);
    return { service, sent, pcs, sendProtected, commitFile, captures,
        invalidate: () => { current = false; }, clearHistory: () => { historyValid = false; }, source: value => { source = value; },
        version: value => { version = value; }, advance: ms => { clock += ms; }, refuseKind: kind => { refusedKind = kind; } };
}
async function deliver(h, from, to, index) {
    while (from.sent.length) {
        const value = from.sent.shift(); await h.retain(index, value, 'ready');
        const result = await to.service.receive(value, value.from);
        if (result) await h.stores[index].applied(directFileScope(index ? bob : alice, value.from), value.eventId);
    }
}
async function ask(h, requester, source) {
    expect((await requester.service.action('recover')).ok).toBe(true);
    const request = requester.sent[0]; await deliver(h, requester, source, 1); return request;
}
async function approve(h, requester, source) {
    const request = await ask(h, requester, source);
    expect((await source.service.action('repair-allow', { requestId: request.eventId })).ok).toBe(true);
    const grant = source.sent.find(value => value.kind === 'repair-grant');
    await deliver(h, source, requester, 0); return { request, grant };
}
function sendFile(h, requester, pair, chunks = Infinity) {
    const synthetic = directRepairSession(h.value, pair.request, pair.grant);
    const channel = new Channel('proxion-direct-file-v2:' + pair.request.eventId + ':' + pair.request.eventId + ':' + pair.grant.eventId);
    requester.pcs.at(-1).ondatachannel({ channel });
    for (let index = pair.request.bytes / DIRECT_CHUNK_BYTES, count = 0; index * DIRECT_CHUNK_BYTES < h.bytes.length && count < chunks; index++, count++)
        channel.fire(encodeDirectFileChunk(index, h.bytes.slice(index * DIRECT_CHUNK_BYTES, (index + 1) * DIRECT_CHUNK_BYTES)));
    if (chunks === Infinity) channel.fire(encodeDirectFileEnd(synthetic.offer, pair.request.eventId, { resumeEventId: pair.request.eventId, ackEventId: pair.grant.eventId }));
    return channel;
}
describe('explicit recipient file recovery lifecycle', () => {
    it('opens no connection before consent, restores exact bytes and emits only new v3 completion metadata', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1);
        const request = await ask(h, a, b);
        expect(a.pcs).toHaveLength(0); expect(b.pcs).toHaveLength(0); expect(b.service.snapshot().recoveryCanApprove).toBe(true);
        expect((await b.service.action('repair-allow', { requestId: request.eventId })).ok).toBe(true);
        const grant = b.sent.find(value => value.kind === 'repair-grant'); expect(b.pcs).toHaveLength(1);
        await deliver(h, b, a, 0); expect(a.pcs).toHaveLength(1);
        sendFile(h, a, { request, grant }); await wait(() => a.service.snapshot().recoveryPhase === 'restored' && !a.service.snapshot().recoveryPending);
        expect(a.commitFile).toHaveBeenCalledTimes(1); expect(await a.commitFile.mock.calls[0][0].arrayBuffer()).toEqual(h.bytes.buffer);
        expect(a.sent.every(value => value.v === 3)).toBe(true);
        const completion = a.sent.find(value => value.kind === 'repair-complete'); expect(completion).toMatchObject({ originalTransferId: h.value.transferId, receiptEventId: h.receipt.eventId });
        expect(completion.eventId).not.toBe(h.receipt.eventId);
        expect(await h.stores[0].repairs.load(h.args(0))).toBeNull();
    });
    it('requires a new request and explicit consent after both devices reload, retaining only the ordered prefix', async () => {
        const h = await repairFixture({ size: 3 * DIRECT_CHUNK_BYTES + 9 }), a = owner(h, 0), b = owner(h, 1), first = await approve(h, a, b);
        sendFile(h, a, first, 1); await wait(() => a.service.snapshot().recoveryCheckpointBytes === DIRECT_CHUNK_BYTES);
        a.service.dispose(); b.service.dispose();
        const restoredA = owner(h, 0), restoredB = owner(h, 1); await restoredA.service.refresh(); await restoredB.service.refresh();
        expect(restoredA.pcs).toHaveLength(0); expect(restoredB.pcs).toHaveLength(0); expect(restoredB.service.snapshot().recoveryCanApprove).toBe(false);
        await h.retain(0, first.grant); await restoredA.service.receive(first.grant, bob); expect(restoredA.pcs).toHaveLength(0);
        expect((await restoredA.service.action('recover')).ok).toBe(true);
        const second = restoredA.sent.find(value => value.kind === 'repair-request');
        expect(second.attempt).toBe(2); expect(second.bytes).toBe(DIRECT_CHUNK_BYTES); expect(second.eventId).not.toBe(first.request.eventId);
        await deliver(h, restoredA, restoredB, 1);
        expect(restoredB.pcs).toHaveLength(0); expect(restoredB.service.snapshot().recoveryCanApprove).toBe(true);
        expect((await restoredB.service.action('repair-allow', { requestId: first.request.eventId })).ok).toBe(false);
        expect(restoredB.pcs).toHaveLength(0);
        await restoredB.service.action('repair-allow', { requestId: second.eventId }); const grant = restoredB.sent.find(value => value.kind === 'repair-grant');
        await deliver(h, restoredB, restoredA, 0); sendFile(h, restoredA, { request: second, grant });
        await wait(() => restoredA.service.snapshot().recoveryPhase === 'restored');
        expect(await restoredA.commitFile.mock.calls[0][0].arrayBuffer()).toEqual(h.bytes.buffer);
    });
    it('keeps a complete checkpoint after a history refusal and finishes locally after permission expires', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1), pair = await approve(h, a, b);
        a.commitFile.mockResolvedValueOnce(false); sendFile(h, a, pair);
        await wait(() => a.service.snapshot().recoveryPhase === 'waiting-storage');
        expect(a.sent.some(value => value.kind === 'repair-complete')).toBe(false);
        a.advance(120001); a.service.tick(); const before = a.sent.length;
        expect((await a.service.action('repair-save')).ok).toBe(true); expect(a.sent).toHaveLength(before);
        expect(a.service.snapshot().recoveryPhase).toBe('restored');
    });
    it('retries full local save immediately during permission and publishes completion only after custody succeeds', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1), pair = await approve(h, a, b);
        a.commitFile.mockResolvedValueOnce(false); sendFile(h, a, pair);
        await wait(() => a.service.snapshot().recoveryPhase === 'waiting-storage');
        expect(a.service.snapshot().recoveryBusy).toBe(false);
        expect(a.sent.some(value => value.kind === 'repair-complete')).toBe(false);
        expect((await a.service.action('repair-save')).ok).toBe(true);
        expect(a.service.snapshot().recoveryPhase).toBe('restored');
        expect(a.sent.filter(value => value.kind === 'repair-complete')).toHaveLength(1);
        expect(await h.stores[0].repairs.load(h.args(0))).toBeNull();
    });
    it('shows an interrupted recovery when history ownership cannot be captured after grant consumption', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1), request = await ask(h, a, b);
        await b.service.action('repair-allow', { requestId: request.eventId });
        a.service.dispose(); const restored = owner(h, 0, { captureHistory: async () => null });
        await restored.service.refresh(); await deliver(h, b, restored, 0);
        expect(restored.pcs).toHaveLength(0); expect(restored.service.snapshot().recoveryPhase).toBe('interrupted');
        expect(restored.service.snapshot().recoveryBusy).toBe(false);
    });
    it('withdraws permission immediately when the serving history is cleared', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1); await approve(h, a, b);
        b.clearHistory(); b.service.tick(); expect(b.pcs[0].closed).toBe(true); expect(b.service.snapshot().recoveryPhase).toBe('interrupted');
    });
    it('consumes late permission after Stop without resurrecting a connection', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1), request = await ask(h, a, b);
        await b.service.action('repair-allow', { requestId: request.eventId });
        expect((await a.service.action('repair-stop')).ok).toBe(true);
        await deliver(h, b, a, 0); expect(a.pcs).toHaveLength(0); expect(a.service.snapshot().recoveryPhase).toBe('cancelled');
    });
    it('retries one exact consent envelope after lost confirmation and revalidates the source before reconnecting', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1), request = await ask(h, a, b);
        b.sendProtected.mockResolvedValueOnce({ accepted: false });
        expect((await b.service.action('repair-allow', { requestId: request.eventId })).ok).toBe(false); expect(b.pcs).toHaveLength(0);
        const initial = b.sendProtected.mock.calls[0][0].text;
        expect((await b.service.action('repair-retry')).ok).toBe(true); expect(b.sendProtected.mock.calls[1][0].text).toBe(initial); expect(b.pcs).toHaveLength(1);
    });
    it('declines missing source bytes and incompatible peers without opening a connection or consuming a checkpoint slot', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1);
        a.version(0); expect((await a.service.action('recover')).reason).toBe('repair_unsupported');
        expect(await h.stores[0].repairs.load(h.args(0))).toBeNull(); a.version(1);
        const request = await ask(h, a, b); b.source(null);
        expect((await b.service.action('repair-allow', { requestId: request.eventId })).reason).toBe('source_missing');
        expect(b.pcs).toHaveLength(0); expect(b.sent[0]).toMatchObject({ kind: 'repair-refuse', reason: 'source_missing' });
        await deliver(h, b, a, 0); expect(a.service.snapshot().recoveryPhase).toBe('declined');
    });
    it('preserves restored and served completion states after reload instead of mapping closed rows to cancelled', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1);
        const pair = await approve(h, a, b);
        sendFile(h, a, pair);
        await wait(() => a.service.snapshot().recoveryPhase === 'restored' && !a.service.snapshot().recoveryPending);
        await deliver(h, a, b, 1);
        await wait(() => b.service.snapshot().recoveryPhase === 'served');
        await wait(async () => {
            const rowsA = (await h.stores[0].repairs.inspect(h.args(0))).rows;
            const rowsB = (await h.stores[1].repairs.inspect(h.args(1))).rows;
            return rowsA.at(-1)?.closed === true && rowsB.at(-1)?.closed === true;
        });
        a.service.dispose(); b.service.dispose();
        const reloadedA = owner(h, 0), reloadedB = owner(h, 1);
        await reloadedA.service.refresh(); await reloadedB.service.refresh();
        expect(reloadedA.service.snapshot().recoveryPhase).toBe('restored');
        expect(reloadedB.service.snapshot().recoveryPhase).toBe('served');
    });
    it('shows a restored file with a pending confirmation, not an interruption, after a reload inside the receipt window', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1);
        const pair = await approve(h, a, b);
        a.refuseKind('repair-complete');
        sendFile(h, a, pair);
        await wait(() => a.commitFile.mock.calls.length === 1);
        await wait(() => a.service.snapshot().recoveryPending);
        // Reload only once the completion control is durable, as after a real commit.
        await wait(async () => (await h.stores[0].repairs.inspect(h.args(0))).outgoing
            .some(item => decodeDirectFileControl(item.text, { allowExpired: true })?.kind === 'repair-complete'));
        a.service.dispose();
        const reloaded = owner(h, 0);
        await reloaded.service.refresh();
        expect(reloaded.service.snapshot()).toMatchObject({ recoveryPhase: 'restored', recoveryPending: true, recoveryRequestLive: false });
        expect((await reloaded.service.action('repair-stop')).ok).toBe(false);
        expect(reloaded.service.snapshot().recoveryPhase).toBe('restored');
        expect(await reloaded.service.action('repair-retry')).toEqual({ ok: true });
        expect(reloaded.sent.find(value => value.kind === 'repair-complete')).toMatchObject({ originalTransferId: h.value.transferId });
        await wait(async () => (await h.stores[0].repairs.inspect(h.args(0))).rows.at(-1)?.outcome === 'restored');
        reloaded.service.dispose();
        const again = owner(h, 0); await again.service.refresh();
        expect(again.service.snapshot()).toMatchObject({ recoveryPhase: 'restored', recoveryPending: false });
    });
    it('treats a committed file as restored after a reload that lost its completion control', async () => {
        for (const expired of [false, true]) {
            const h = await repairFixture(), b = owner(h, 1);
            let committed = false;
            // The file reaches history, then the page dies before the session stores its completion.
            const a = owner(h, 0, { commitFile: vi.fn(() => { committed = true; return new Promise(() => {}); }) });
            const pair = await approve(h, a, b);
            sendFile(h, a, pair);
            await wait(() => committed);
            a.service.dispose();
            expect((await h.stores[0].repairs.inspect(h.args(0))).outgoing
                .some(item => decodeDirectFileControl(item.text, { allowExpired: true })?.kind === 'repair-complete')).toBe(false);

            const stillMissing = owner(h, 0);
            await stillMissing.service.refresh();
            expect(stillMissing.service.snapshot().recoveryPhase).toBe('interrupted'); // no file, no claim
            stillMissing.service.dispose();

            const reloaded = owner(h, 0, { loadSource: async () => h.blob });
            if (expired) reloaded.advance(10 * 60 * 1000);
            await reloaded.service.refresh();
            expect(reloaded.service.snapshot()).toMatchObject({ recoveryPhase: 'restored', recoveryRequestLive: false });
            expect((await h.stores[0].repairs.inspect(h.args(0))).rows.at(-1)?.outcome).toBe('restored');
            const completion = reloaded.sent.find(value => value.kind === 'repair-complete');
            if (expired) expect(completion).toBeUndefined();
            else {
                expect(completion).toMatchObject({ originalTransferId: h.value.transferId, grantEventId: pair.grant.eventId, digest: h.value.file.digest });
                await deliver(h, reloaded, b, 1);
                await wait(() => b.service.snapshot().recoveryPhase === 'served');
            }
            reloaded.service.dispose();
        }
    });
    it('keeps a completed recovery visible as completed when Stop is pressed afterwards', async () => {
        const h = await repairFixture(), a = owner(h, 0), b = owner(h, 1);
        const pair = await approve(h, a, b);
        sendFile(h, a, pair);
        await wait(() => a.service.snapshot().recoveryPhase === 'restored' && !a.service.snapshot().recoveryPending);
        await a.service.action('repair-stop');
        expect(a.service.snapshot().recoveryPhase).toBe('restored');
    });
});
