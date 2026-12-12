import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDirectFileSession, DIRECT_BUFFER_BYTES, DIRECT_CANDIDATE_LIMIT, DIRECT_SESSION_QUEUE_LIMIT } from './direct-file-session.js';
import { DIRECT_CHUNK_BYTES, encodeDirectFileChunk, encodeDirectFileEnd } from './direct-file-frames.js';
import { directFileControl, directFileConversation, directStreamManifest } from './direct-file-protocol.js';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { hashFileStream } from './direct-file-stream.js';
import { createDirectFileStore } from './direct-file-store.js';
import { makeCommitDisk, sameBytes } from './scripts/stream-disk-fixture.mjs';
import { alice, bob, now, uuid, offer, control, sdp } from './scripts/direct-file-fixtures.mjs';
import { resumeFixture } from './scripts/direct-file-resume-fixtures.mjs';

class Channel extends EventTarget {
    constructor(label, options = {}) {
        super(); Object.assign(this, { label, protocol: 'proxion-direct-file-v1', ordered: true, maxRetransmits: null,
            maxPacketLifeTime: null, readyState: 'connecting', bufferedAmount: 0, sent: [], ...options });
    }
    fire(type, data) { const event = new Event(type); if (data !== undefined) event.data = data; this['on' + type]?.(event); this.dispatchEvent(event); }
    open() { this.readyState = 'open'; this.fire('open'); }
    send(data) { if (this.readyState !== 'open') throw Error('closed'); this.sent.push(data); this.bufferedAmount += typeof data === 'string' ? data.length : data.byteLength; }
    drain() { this.bufferedAmount = 0; this.fire('bufferedamountlow'); }
    close() { this.readyState = 'closed'; this.fire('close'); }
}
const sessions = [];
afterEach(() => { sessions.splice(0).forEach(session => session.dispose()); });
async function setup({ self = alice, ...over } = {}) {
    const value = over.offer || await offer(), blob = over.blob || new Blob(['direct bytes stay local']);
    const pcs = [], events = [], timers = new Map(); let id = 10, timerId = 0, valid = true;
    class Connection {
        constructor(config) { this.config = config; this.added = []; this.log = []; this.sctp = { maxMessageSize: 65536 }; pcs.push(this); }
        createDataChannel(label, options) { this.channel = new Channel(label, options); return this.channel; }
        async createOffer() { return { type: 'offer', sdp }; }
        async createAnswer() { return { type: 'answer', sdp }; }
        async setLocalDescription(description) { this.localDescription = description; this.log.push('local'); }
        async setRemoteDescription(description) { this.remoteDescription = description; this.log.push('remote'); }
        async addIceCandidate(candidate) { this.added.push(candidate); this.log.push('candidate'); }
        close() { this.closed = true; }
    }
    const publish = over.publish || vi.fn(async () => ({ ok: true }));
    const commit = over.commitReceived || vi.fn(async ({ offer: fileOffer, sessionId }) => ({ committed: true, transferId: fileOffer.transferId,
        offerEventId: fileOffer.eventId, sessionId, digest: fileOffer.file.digest, size: fileOffer.file.size }));
    const session = createDirectFileSession({ offer: value, self, authenticatedFrom: alice, PC: Connection,
        rtcConfiguration: { iceServers: [] }, now: () => now, uuid: () => uuid(id++), current: () => valid,
        loadSource: async () => blob, commitReceived: commit, publish, onState: snapshot => events.push(snapshot),
        setTimer: fn => { const handle = ++timerId; timers.set(handle, fn); return handle; }, clearTimer: handle => timers.delete(handle), ...over });
    sessions.push(session);
    const inbound = (kind, extra = {}) => control(value, kind, { eventId: uuid(id++), sessionId: session.snapshot().sessionId || uuid(4),
        from: self === alice ? bob : alice, to: self, ...extra });
    async function sender() {
        await session.announce(); expect(await session.receive(inbound('accept'), bob)).toBe(true);
        expect(await session.receive(inbound('signal', { signal: { kind: 'description', type: 'answer', sdp } }), bob)).toBe(true);
        pcs[0].channel.open(); return pcs[0].channel;
    }
    async function recipient() {
        expect(await session.accept()).toBe(true);
        expect(await session.receive(inbound('signal', { signal: { kind: 'description', type: 'offer', sdp } }), alice)).toBe(true);
        const channel = new Channel(`proxion-direct-file-v1:${value.transferId}:${session.snapshot().sessionId}`);
        pcs[0].ondatachannel({ channel }); channel.open(); return channel;
    }
    return { value, session, blob, pcs, events, publish, commit, timers, inbound, sender, recipient, invalidate: () => { valid = false; } };
}
function sendBytes(h, channel, bytes = new TextEncoder().encode('direct bytes stay local')) {
    for (let offset = 0, index = 0; offset < bytes.length; offset += DIRECT_CHUNK_BYTES, index++)
        channel.fire('message', encodeDirectFileChunk(index, bytes.subarray(offset, offset + DIRECT_CHUNK_BYTES)));
    channel.fire('message', encodeDirectFileEnd(h.value, h.session.snapshot().sessionId));
}
const wait = predicate => vi.waitFor(() => expect(predicate()).toBeTruthy(), { timeout: 2000, interval: 5 });
const checkpointJournal = () => ({
    begin: vi.fn(async () => ({ bytes: 0, ended: false })),
    append: vi.fn(async ({ offer: value }) => ({ bytes: value.file.size, ended: false })),
    finish: vi.fn(async ({ offer: value }) => ({ bytes: value.file.size, ended: true })), drop: vi.fn(async () => true),
});

describe('fresh connections for retained file prefixes', () => {
    it('sends only a fresh end when the recipient retained every byte but lost the previous end frame', async () => {
        const f = await resumeFixture({ chunks: 2, size: 2 * DIRECT_CHUNK_BYTES }), request = await f.request(), ack = f.response(request);
        const h = await setup({ offer: f.value, blob: f.blob, resume: { request, ack } }); await h.session.startResume();
        await h.session.receive(h.inbound('resume-signal', { v: 2, resumeEventId: request.eventId, ackEventId: ack.eventId, expiresAt: now + 120000,
            signal: { kind: 'description', type: 'answer', sdp } }), bob);
        h.pcs[0].channel.open(); await wait(() => h.session.snapshot().phase === 'awaiting-receipt');
        expect(h.pcs[0].channel.sent).toHaveLength(1); expect(JSON.parse(h.pcs[0].channel.sent[0])).toMatchObject({ kind: 'end', v: 2 });
    });
    it('publishes short-lived generation-bound signaling and sends only missing global chunk indices', async () => {
        const f = await resumeFixture(), request = await f.request(), ack = f.response(request), h = await setup({ offer: f.value, blob: f.blob, resume: { request, ack } });
        expect(await h.session.startResume()).toBe(true);
        expect(h.publish.mock.calls[0][0]).toMatchObject({ v: 2, kind: 'resume-signal', resumeEventId: request.eventId, ackEventId: ack.eventId });
        expect(h.publish.mock.calls[0][0].expiresAt - h.publish.mock.calls[0][0].createdAt).toBeLessThanOrEqual(120000);
        const answer = h.inbound('resume-signal', { v: 2, resumeEventId: request.eventId, ackEventId: ack.eventId,
            expiresAt: now + 120000, signal: { kind: 'description', type: 'answer', sdp } });
        expect(await h.session.receive(answer, bob)).toBe(true); h.pcs[0].channel.open(); await wait(() => h.session.snapshot().phase === 'awaiting-receipt');
        const frames = h.pcs[0].channel.sent.filter(value => value instanceof ArrayBuffer);
        expect(frames.map(frame => new DataView(frame).getUint32(4))).toEqual([1, 2]);
        expect(frames.reduce((sum, frame) => sum + frame.byteLength - 12, 0)).toBe(f.value.file.size - request.bytes);
        expect(JSON.parse(h.pcs[0].channel.sent.at(-1))).toMatchObject({ v: 2, resumeEventId: request.eventId, ackEventId: ack.eventId });
        expect(h.session.snapshot().delivered).toBe(false);
    });
    it('assembles retained and missing bytes before committing one exact original-session receipt', async () => {
        const f = await resumeFixture(), request = await f.request(), ack = f.response(request), resume = { request, ack, prefix: f.blob.slice(0, request.bytes) };
        const h = await setup({ self: bob, offer: f.value, resume }); expect(await h.session.startResume()).toBe(true);
        expect(await h.session.receive(h.inbound('resume-signal', { v: 2, resumeEventId: request.eventId, ackEventId: ack.eventId, expiresAt: now + 120000,
            signal: { kind: 'description', type: 'offer', sdp } }), alice)).toBe(true);
        const channel = new Channel(`proxion-direct-file-v2:${f.value.transferId}:${request.sessionId}:${ack.eventId}`, { protocol: 'proxion-direct-file-v2' });
        h.pcs[0].ondatachannel({ channel }); channel.open();
        for (let index = 1; index * DIRECT_CHUNK_BYTES < f.bytes.length; index++) channel.fire('message', encodeDirectFileChunk(index, f.bytes.subarray(index * DIRECT_CHUNK_BYTES, (index + 1) * DIRECT_CHUNK_BYTES)));
        channel.fire('message', encodeDirectFileEnd(f.value, request.sessionId, { resumeEventId: request.eventId, ackEventId: ack.eventId }));
        await wait(() => h.session.snapshot().received && !h.session.snapshot().receiptPending);
        expect(await h.commit.mock.calls[0][0].blob.arrayBuffer()).toEqual(f.bytes.buffer);
        const receipts = h.publish.mock.calls.map(([value]) => value).filter(value => value.kind === 'receipt');
        expect(receipts).toHaveLength(1); expect(receipts[0]).toMatchObject({ v: 1, sessionId: f.accept.sessionId, digest: f.value.file.digest, size: f.value.file.size });
    });
    it('refuses old SDP and mismatched generation signals before touching the fresh connection', async () => {
        const f = await resumeFixture(), request = await f.request(), ack = f.response(request), h = await setup({ self: bob, offer: f.value,
            resume: { request, ack, prefix: f.blob.slice(0, request.bytes) } }); await h.session.startResume();
        expect(await h.session.receive(h.inbound('signal', { signal: { kind: 'description', type: 'offer', sdp } }), alice)).toBe(false);
        expect(await h.session.receive(h.inbound('resume-signal', { v: 2, resumeEventId: request.eventId, ackEventId: uuid(99), expiresAt: now + 120000,
            signal: { kind: 'description', type: 'offer', sdp } }), alice)).toBe(false);
        expect(h.pcs[0].log).toEqual([]); expect(h.pcs).toHaveLength(1);
    });
    it('does not create a connection for a damaged retained prefix', async () => {
        const f = await resumeFixture(), request = await f.request(), ack = f.response(request), h = await setup({ self: bob, offer: f.value,
            resume: { request, ack, prefix: new Blob([new Uint8Array(request.bytes)]) } });
        expect(await h.session.startResume()).toBe(false); expect(h.pcs).toHaveLength(0); expect(h.commit).not.toHaveBeenCalled();
    });
});

describe('durable receive barriers', () => {
    it('reserves a durable acceptance before publishing it or opening a connection', async () => {
        const journal = checkpointJournal(); let release;
        journal.begin.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const h = await setup({ self: bob, journal }), pending = h.session.accept(); await wait(() => !!release);
        expect(h.publish).not.toHaveBeenCalled(); expect(h.pcs).toHaveLength(0); expect(h.session.snapshot().sessionId).toBe(null);
        release({ bytes: 0, ended: false }); expect(await pending).toBe(true);
        expect(h.session.snapshot()).toMatchObject({ checkpointPresent: true, checkpointBytes: 0, checkpointComplete: false });
        expect(journal.begin.mock.calls[0][0].accept).toEqual(h.publish.mock.calls[0][0]);
    });
    it('refuses acceptance on storage failure and retries the same immutable acceptance', async () => {
        const journal = checkpointJournal(); journal.begin.mockRejectedValueOnce(Object.assign(Error('full'), { code: 'checkpoint_full' }));
        const h = await setup({ self: bob, journal }); expect(await h.session.accept()).toBe(false);
        expect(h.session.snapshot()).toMatchObject({ phase: 'waiting-peer', checkpointIssue: 'checkpoint_full', sessionId: null });
        expect(h.publish).not.toHaveBeenCalled(); expect(h.pcs).toHaveLength(0);
        expect(await h.session.accept()).toBe(true); expect(journal.begin.mock.calls[1][0].accept).toEqual(journal.begin.mock.calls[0][0].accept);
    });
    it('orders durable chunks and the verified end before history and a receipt, even if the channel closes', async () => {
        const journal = checkpointJournal(); let append, end;
        journal.append.mockImplementationOnce(() => new Promise(resolve => { append = resolve; }));
        journal.finish.mockImplementationOnce(() => new Promise(resolve => { end = resolve; }));
        const h = await setup({ self: bob, journal }), channel = await h.recipient(); sendBytes(h, channel); channel.close();
        await wait(() => !!append); expect(h.session.snapshot().bytes).toBe(0); expect(journal.finish).not.toHaveBeenCalled(); expect(h.commit).not.toHaveBeenCalled();
        append({ bytes: h.value.file.size, ended: false }); await wait(() => !!end);
        expect(h.commit).not.toHaveBeenCalled(); expect(h.publish.mock.calls.some(([c]) => c.kind === 'receipt')).toBe(false);
        end({ bytes: h.value.file.size, ended: true }); await wait(() => h.session.snapshot().received);
        expect(h.commit).toHaveBeenCalledTimes(1); expect(journal.drop).toHaveBeenCalledWith(expect.objectContaining({ sessionId: h.session.snapshot().sessionId }));
        await wait(() => !h.session.snapshot().receiptPending); expect(h.publish.mock.calls.filter(([c]) => c.kind === 'receipt')).toHaveLength(1);
    });
    it('retains complete progress after a history refusal without confirming delivery', async () => {
        const journal = checkpointJournal(), h = await setup({ self: bob, journal, commitReceived: vi.fn(async () => { throw Error('history full'); }) });
        sendBytes(h, await h.recipient()); await wait(() => h.session.snapshot().phase === 'waiting-storage');
        expect(h.session.snapshot()).toMatchObject({ checkpointPresent: true, checkpointComplete: true, checkpointBytes: h.value.file.size, received: false });
        expect(journal.drop).not.toHaveBeenCalled(); expect(h.publish.mock.calls.some(([c]) => c.kind === 'receipt')).toBe(false);
    });
    it('never advances progress, commits history or sends a receipt when a chunk cannot be retained', async () => {
        const journal = checkpointJournal(); journal.append.mockRejectedValueOnce(Error('disk full'));
        const h = await setup({ self: bob, journal }); sendBytes(h, await h.recipient()); await wait(() => h.session.snapshot().phase === 'failed');
        expect(h.session.snapshot()).toMatchObject({ reason: 'checkpoint_unconfirmed', bytes: 0, received: false, checkpointPresent: true });
        expect(h.commit).not.toHaveBeenCalled(); expect(journal.finish).not.toHaveBeenCalled(); expect(journal.drop).not.toHaveBeenCalled();
        expect(h.publish.mock.calls.some(([c]) => c.kind === 'receipt')).toBe(false);
    });
    it.each(['cancel', 'owner'])('does not consume queued bytes after %s invalidates a held chunk write', async reason => {
        const journal = checkpointJournal(); let release;
        journal.append.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const h = await setup({ self: bob, journal }); sendBytes(h, await h.recipient()); await wait(() => !!release);
        if (reason === 'cancel') await h.session.cancel(); else h.invalidate();
        release({ bytes: h.value.file.size, ended: false }); await new Promise(resolve => setTimeout(resolve, 20));
        expect(h.commit).not.toHaveBeenCalled(); expect(journal.finish).not.toHaveBeenCalled(); expect(h.session.snapshot().checkpointBytes).toBe(0);
        expect(h.publish.mock.calls.some(([c]) => c.kind === 'receipt')).toBe(false);
    });
    it('keeps actual file custody when temporary checkpoint cleanup fails after the history commit', async () => {
        const journal = checkpointJournal(); journal.drop.mockRejectedValueOnce(Error('cleanup blocked'));
        const h = await setup({ self: bob, journal }); sendBytes(h, await h.recipient()); await wait(() => h.session.snapshot().received && !h.session.snapshot().receiptPending);
        expect(h.session.snapshot()).toMatchObject({ phase: 'saved', checkpointPresent: true, checkpointComplete: true });
        expect(h.publish.mock.calls.filter(([c]) => c.kind === 'receipt')).toHaveLength(1);
    });
});

describe('direct file session controller', () => {
    it('does not open a connection or claim file delivery for an advertised offer', async () => {
        const h = await setup(); expect(await h.session.announce()).toBe(true);
        expect(h.pcs).toHaveLength(0); expect(h.timers.size).toBe(0);
        expect(h.session.snapshot()).toMatchObject({ metadataSubmitted: true, delivered: false, phase: 'waiting-peer' });
        expect(h.publish).toHaveBeenCalledWith(h.value);
    });
    it('refuses unauthenticated, substituted and cross-conversation accepts before creating a connection', async () => {
        const h = await setup(), accept = h.inbound('accept');
        for (const [value, identity] of [[accept, null], [accept, alice], [{ ...accept, transferId: uuid(99) }, bob],
            [{ ...accept, to: bob }, bob], [{ ...accept, conversationId: 'a'.repeat(64) }, bob], [{ ...accept, expiresAt: now }, bob]])
            expect(await h.session.receive(value, identity)).toBe(false);
        expect(h.pcs).toHaveLength(0);
    });
    it('binds the initial offer conversation before publishing or accepting', async () => {
        const value = await offer({ conversationId: 'b'.repeat(64) });
        const sender = await setup({ offer: value }), recipient = await setup({ offer: value, self: bob });
        expect(await sender.session.announce()).toBe(false); expect(await recipient.session.accept()).toBe(false);
        expect(sender.publish).not.toHaveBeenCalled(); expect(recipient.pcs).toHaveLength(0);
    });
    it('uses a distinct data channel and waits for the exact recipient receipt after sending all bytes', async () => {
        const h = await setup(), channel = await h.sender();
        await wait(() => h.session.snapshot().phase === 'awaiting-receipt');
        expect(channel.sent).toHaveLength(2); expect(h.session.snapshot().delivered).toBe(false);
        expect(await h.session.receive(h.inbound('receipt', { digest: 'a'.repeat(64), size: h.value.file.size, status: 'committed' }), bob)).toBe(false);
        expect(await h.session.receive(h.inbound('receipt', { digest: h.value.file.digest, size: h.value.file.size, status: 'committed' }), bob)).toBe(true);
        expect(h.session.snapshot().delivered).toBe(true); expect(channel.readyState).toBe('closed'); expect(h.timers.size).toBe(0);
    });
    it('does not regress progress or open another connection for a repeated acceptance', async () => {
        const h = await setup(); await h.sender(); await wait(() => h.session.snapshot().phase === 'awaiting-receipt');
        expect(await h.session.receive(h.inbound('accept'), bob)).toBe(true);
        expect(h.session.snapshot().phase).toBe('awaiting-receipt'); expect(h.pcs).toHaveLength(1);
        expect(await h.session.receive(h.inbound('accept', { sessionId: uuid(900) }), bob)).toBe(false);
    });
    it('keeps the channel buffer bounded and resumes only after low-buffer notification', async () => {
        const blob = new Blob(['x'.repeat(180000)]), value = await offer();
        value.file = { ...value.file, size: blob.size, digest: [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('') };
        const h = await setup({ blob, offer: value }), channel = await h.sender();
        await wait(() => channel.sent.length >= 4);
        expect(channel.bufferedAmount).toBeLessThanOrEqual(DIRECT_BUFFER_BYTES); expect(channel.sent).toHaveLength(4);
        for (let index = 0; index < 10 && h.session.snapshot().phase !== 'awaiting-receipt'; index++) { channel.drain(); await new Promise(resolve => setTimeout(resolve, 5)); }
        expect(h.session.snapshot().phase).toBe('awaiting-receipt'); expect(h.session.snapshot().delivered).toBe(false);
    });
    it('releases a blocked buffer wait when cancelled and sends no additional bytes', async () => {
        const h = await setup(), channel = await h.sender(); channel.bufferedAmount = DIRECT_BUFFER_BYTES;
        await new Promise(resolve => setTimeout(resolve, 10)); const count = channel.sent.length;
        expect(await h.session.cancel()).toBe(true); channel.drain(); await Promise.resolve();
        expect(channel.sent).toHaveLength(count); expect(channel.readyState).toBe('closed');
        expect(h.session.snapshot()).toMatchObject({ phase: 'cancelled', delivered: false });
    });
    it('verifies the source again before sending any frame', async () => {
        const h = await setup({ loadSource: async () => new Blob(['substituted source']) }), channel = await h.sender();
        await wait(() => h.session.snapshot().phase === 'failed'); expect(channel.sent).toHaveLength(0);
        expect(h.session.snapshot().reason).toBe('source_unavailable');
    });
    it('fences an outstanding source read when the account changes', async () => {
        let release; const pending = new Promise(resolve => { release = resolve; });
        const h = await setup({ loadSource: () => pending }), channel = await h.sender();
        h.invalidate(); release(h.blob); await new Promise(resolve => setTimeout(resolve, 10));
        expect(channel.sent).toHaveLength(0); expect(h.session.snapshot().delivered).toBe(false);
        expect(await h.session.cancel()).toBe(false); h.session.dispose(); expect(channel.readyState).toBe('closed');
    });
    it('does not negotiate until the recipient explicitly accepts and supports decline without a connection', async () => {
        const h = await setup({ self: bob }); expect(h.pcs).toHaveLength(0);
        expect(await h.session.decline()).toBe(true); expect(h.pcs).toHaveLength(0);
        expect(h.session.snapshot().phase).toBe('declined'); expect(await h.session.accept()).toBe(false);
        expect(h.publish.mock.calls[0][0]).toMatchObject({ kind: 'decline', reason: 'declined' });
    });
    it('buffers bounded early ICE until the authenticated description arrives', async () => {
        const h = await setup({ self: bob }); await h.session.accept();
        const candidate = { kind: 'candidate', candidate: 'candidate:1 1 udp 1 127.0.0.1 9999 typ host', sdpMid: '0', sdpMLineIndex: 0 };
        expect(await h.session.receive(h.inbound('signal', { signal: candidate }), alice)).toBe(true);
        expect(h.pcs[0].added).toHaveLength(0);
        await h.session.receive(h.inbound('signal', { signal: { kind: 'description', type: 'offer', sdp } }), alice);
        expect(h.pcs[0].log.indexOf('candidate')).toBeGreaterThan(h.pcs[0].log.indexOf('remote'));
        expect(h.pcs[0].added).toHaveLength(1);
        await h.session.receive(h.inbound('signal', { signal: candidate }), alice); expect(h.pcs[0].added).toHaveLength(1);
    });
    it('rejects excessive ICE candidates without growing an unbounded queue', async () => {
        const h = await setup({ self: bob }); await h.session.accept();
        for (let index = 0; index <= DIRECT_CANDIDATE_LIMIT; index++) await h.session.receive(h.inbound('signal', {
            signal: { kind: 'candidate', candidate: `candidate:${index} 1 udp 1 127.0.0.1 9999 typ host`, sdpMid: '0', sdpMLineIndex: 0 } }), alice);
        expect(h.session.snapshot()).toMatchObject({ phase: 'failed', reason: 'unsupported' }); expect(h.pcs[0].closed).toBe(true);
    });
    it('ignores relay candidates and excludes call TURN settings unless file relay is explicitly allowed', async () => {
        const h = await setup({ self: bob, rtcConfiguration: { iceServers: [{ urls: ['stun:local.example', 'turn:relay.example'], username: 'unused' }] } });
        await h.session.accept(); expect(h.pcs[0].config.iceServers[0].urls).toEqual(['stun:local.example']);
        const relay = { kind: 'candidate', candidate: 'candidate:1 1 udp 1 127.0.0.1 9999 typ relay', sdpMid: '0', sdpMLineIndex: 0 };
        expect(await h.session.receive(h.inbound('signal', { signal: relay }), alice)).toBe(false);
        expect(h.pcs[0].added).toHaveLength(0);
    });
    it('allows an explicitly permitted file relay configuration', async () => {
        const h = await setup({ self: bob, allowRelay: true, rtcConfiguration: { iceServers: [{ urls: 'turn:relay.example' }], iceTransportPolicy: 'relay' } });
        await h.session.accept(); expect(h.pcs[0].config).toMatchObject({ iceTransportPolicy: 'relay', iceServers: [{ urls: ['turn:relay.example'] }] });
    });
    it('refuses an unsolicited extra channel and a changed remote description', async () => {
        const h = await setup({ self: bob }), channel = await h.recipient();
        const extra = new Channel(channel.label); h.pcs[0].ondatachannel({ channel: extra });
        expect(extra.readyState).toBe('closed'); expect(channel.readyState).toBe('closed'); expect(h.session.snapshot().phase).toBe('failed');
        const other = await setup({ self: bob }); await other.recipient();
        await other.session.receive(other.inbound('signal', { signal: { kind: 'description', type: 'offer', sdp: sdp.replace('1 1', '2 2') } }), alice);
        expect(other.session.snapshot().phase).toBe('failed');
    });
    it('waits for verified local commit before publishing a receipt', async () => {
        let release; const gate = new Promise(resolve => { release = resolve; });
        const commitReceived = vi.fn(async ({ offer: value, sessionId }) => { await gate; return { committed: true,
            transferId: value.transferId, offerEventId: value.eventId, sessionId, digest: value.file.digest, size: value.file.size }; });
        const h = await setup({ self: bob, commitReceived }), channel = await h.recipient(); sendBytes(h, channel);
        await wait(() => commitReceived.mock.calls.length === 1);
        expect(h.session.snapshot()).toMatchObject({ phase: 'verifying', received: false });
        expect(h.publish.mock.calls.some(([value]) => value.kind === 'receipt')).toBe(false);
        release(); await wait(() => h.session.snapshot().received && !h.session.snapshot().receiptPending);
        expect(h.session.snapshot().phase).toBe('saved'); expect(h.pcs[0].closed).toBe(true);
        const receipt = h.publish.mock.calls.find(([value]) => value.kind === 'receipt')[0];
        expect(receipt).toMatchObject({ from: bob, to: alice, digest: h.value.file.digest, status: 'committed' });
        expect(h.session.authorizes(receipt)).toBe(true); expect(h.session.authorizes({ ...receipt, digest: 'a'.repeat(64) })).toBe(false);
    });
    it('keeps a complete local file retryable after storage refusal and rejects mismatched commit acknowledgements', async () => {
        const commitReceived = vi.fn(async args => ({ committed: true, transferId: args.offer.transferId, offerEventId: args.offer.eventId,
            sessionId: args.sessionId, digest: args.offer.file.digest, size: args.offer.file.size + (commitReceived.mock.calls.length === 1 ? 1 : 0) }));
        const h = await setup({ self: bob, commitReceived }), channel = await h.recipient(); sendBytes(h, channel);
        await wait(() => h.session.snapshot().phase === 'waiting-storage');
        expect(h.session.snapshot().received).toBe(false); expect(h.timers.size).toBe(0);
        expect(h.publish.mock.calls.some(([value]) => value.kind === 'receipt')).toBe(false);
        expect(await h.session.retryCommit()).toBe(true); expect(h.session.snapshot().phase).toBe('saved'); expect(commitReceived).toHaveBeenCalledTimes(2);
    });
    it('preserves the exact receipt ID/text after a failed metadata publication', async () => {
        let receiptOk = false;
        const publish = vi.fn(async value => ({ ok: value.kind !== 'receipt' || receiptOk }));
        const h = await setup({ self: bob, publish }), channel = await h.recipient(); sendBytes(h, channel);
        await wait(() => h.session.snapshot().received); await h.session.retryCommit();
        expect(h.session.snapshot().receiptPending).toBe(true); receiptOk = true; expect(await h.session.retryReceipt()).toBe(true);
        const receipts = publish.mock.calls.filter(([value]) => value.kind === 'receipt').map(([value]) => value);
        expect(receipts).toHaveLength(2); expect(receipts[0]).toEqual(receipts[1]); expect(h.commit).toHaveBeenCalledTimes(1);
    });
    it('rejects altered bytes, premature endings and extra frames without committing a file', async () => {
        for (const invalid of ['digest', 'premature', 'extra']) {
            const h = await setup({ self: bob }), channel = await h.recipient();
            if (invalid === 'premature') channel.fire('message', encodeDirectFileEnd(h.value, h.session.snapshot().sessionId));
            else {
                const bytes = new TextEncoder().encode('direct bytes stay local'); if (invalid === 'digest') bytes[0]++;
                sendBytes(h, channel, bytes);
                if (invalid === 'extra') channel.fire('message', encodeDirectFileChunk(1, new Uint8Array(1)));
            }
            await wait(() => h.session.snapshot().phase === 'failed'); expect(h.commit).not.toHaveBeenCalled();
            expect(h.publish.mock.calls.some(([value]) => value.kind === 'receipt')).toBe(false);
        }
    });
    it('fences a commit acknowledgement after cancellation or account replacement', async () => {
        for (const action of ['cancel', 'account']) {
            let release; const gate = new Promise(resolve => { release = resolve; }); let callbackCurrent;
            const h = await setup({ self: bob, commitReceived: async args => { callbackCurrent = args.current; await gate;
                return { committed: true, transferId: args.offer.transferId, offerEventId: args.offer.eventId,
                    sessionId: args.sessionId, digest: args.offer.file.digest, size: args.offer.file.size }; } });
            const channel = await h.recipient(); sendBytes(h, channel); await wait(() => callbackCurrent);
            if (action === 'cancel') await h.session.cancel(); else h.invalidate();
            expect(callbackCurrent()).toBe(false); release(); await new Promise(resolve => setTimeout(resolve, 10));
            expect(h.session.snapshot().received).toBe(false); expect(h.publish.mock.calls.some(([value]) => value.kind === 'receipt')).toBe(false);
        }
    });
    it('reports timeouts without false delivery and still recognizes an exact delayed recipient receipt', async () => {
        const h = await setup(); await h.sender(); await wait(() => h.session.snapshot().phase === 'awaiting-receipt');
        [...h.timers.values()][0](); expect(h.session.snapshot()).toMatchObject({ phase: 'failed', delivered: false });
        expect(await h.session.receive(h.inbound('receipt', { digest: h.value.file.digest, size: h.value.file.size, status: 'committed' }), bob)).toBe(true);
        expect(h.session.snapshot().delivered).toBe(true);
    });
    it('stops negotiation after a refused protected publication without any upload fallback', async () => {
        const publish = vi.fn(async value => ({ ok: value.kind !== 'signal' }));
        const h = await setup({ publish }); await h.session.announce(); expect(await h.session.receive(h.inbound('accept'), bob)).toBe(false);
        expect(h.session.snapshot()).toMatchObject({ phase: 'failed', reason: 'metadata_unconfirmed', delivered: false });
        expect(h.pcs[0].channel.sent).toHaveLength(0);
        for (const [value] of publish.mock.calls) expect(directFileControl(value, { now })).not.toBe(null);
    });
    it('snapshots queued controls rather than trusting later caller mutations', async () => {
        const h = await setup(), accept = h.inbound('accept'), identity = { ...bob };
        const pending = h.session.receive(accept, identity); accept.sessionId = uuid(999); identity.webId = alice.webId;
        expect(await pending).toBe(true); expect(h.session.snapshot().sessionId).toBe(uuid(4));
        expect(h.session.authorizes({ bad: true })).toBe(false);
    });
    it('disposes event handlers, timers and backpressure waiters without publishing controls', async () => {
        const h = await setup(), channel = await h.sender(); channel.bufferedAmount = DIRECT_BUFFER_BYTES;
        const count = h.publish.mock.calls.length; h.session.dispose(); channel.drain();
        expect(channel.onmessage).toBe(null); expect(h.pcs[0].onicecandidate).toBe(null); expect(h.timers.size).toBe(0);
        expect(h.publish).toHaveBeenCalledTimes(count); expect(h.session.snapshot().disposed).toBe(true);
    });
    it('refuses unreliable, wrongly bound or undersized channels before sending bytes', async () => {
        for (const options of [{ ordered: false }, { maxRetransmits: 1 }, { maxPacketLifeTime: 100 }, { label: 'other-transfer' }, { protocol: 'other-protocol' }]) {
            const h = await setup({ self: bob }); await h.session.accept();
            const channel = new Channel(`proxion-direct-file-v1:${h.value.transferId}:${h.session.snapshot().sessionId}`, options);
            h.pcs[0].ondatachannel({ channel }); expect(h.session.snapshot().reason).toBe('unsupported'); expect(channel.readyState).toBe('closed');
        }
        const h = await setup(); await h.session.receive(h.inbound('accept'), bob);
        h.pcs[0].sctp.maxMessageSize = 100; h.pcs[0].channel.open();
        expect(h.session.snapshot().reason).toBe('unsupported'); expect(h.pcs[0].channel.sent).toHaveLength(0);
    });
    it('does not bypass direct-only policy through candidates embedded inside SDP', async () => {
        const h = await setup({ self: bob }); await h.session.accept();
        const relayed = sdp + 'a=candidate:1 1 udp 1 127.0.0.1 9999 typ relay\r\n';
        expect(await h.session.receive(h.inbound('signal', { signal: { kind: 'description', type: 'offer', sdp: relayed } }), alice)).toBe(false);
        expect(h.pcs[0].remoteDescription).toBeUndefined(); expect(h.session.snapshot().reason).toBe('unsupported');
    });
    it('ignores callbacks queued by a closed connection while preserving storage retry', async () => {
        const h = await setup({ self: bob, commitReceived: async () => { throw Error('quota'); } }), channel = await h.recipient();
        const oldCandidate = h.pcs[0].onicecandidate, oldState = h.pcs[0].onconnectionstatechange, oldMessage = channel.onmessage;
        sendBytes(h, channel); await wait(() => h.session.snapshot().phase === 'waiting-storage');
        const count = h.publish.mock.calls.length;
        oldCandidate({ candidate: { toJSON: () => ({ candidate: 'candidate:1 1 udp 1 127.0.0.1 9999 typ host', sdpMid: '0', sdpMLineIndex: 0 }) } });
        expect(() => oldState()).not.toThrow(); expect(() => oldMessage({ data: new ArrayBuffer(20) })).not.toThrow();
        await h.session.receive(h.inbound('signal', { signal: { kind: 'candidate', candidate: 'candidate:2 1 udp 1 127.0.0.1 9998 typ host', sdpMid: '0', sdpMLineIndex: 0 } }), alice);
        expect(h.pcs).toHaveLength(1);
        expect(h.publish).toHaveBeenCalledTimes(count); expect(h.session.snapshot().phase).toBe('waiting-storage');
    });
    it('bounds queued controls while a metadata publication is stalled and still permits cancellation', async () => {
        let release; const gate = new Promise(resolve => { release = resolve; });
        const h = await setup({ publish: async value => { if (value.kind === 'offer') await gate; return { ok: true }; } });
        const announced = h.session.announce(), accept = h.inbound('accept');
        const pending = Array.from({ length: DIRECT_SESSION_QUEUE_LIMIT + 8 }, () => h.session.receive(accept, bob));
        expect(await Promise.all(pending.slice(DIRECT_SESSION_QUEUE_LIMIT))).toEqual(Array(8).fill(false));
        expect(await h.session.cancel()).toBe(true); release(); await announced; await Promise.all(pending);
        expect(h.pcs).toHaveLength(0); expect(h.session.snapshot().phase).toBe('cancelled');
    });
    it('counts valid data arriving during a transient disconnected state and still commits exactly once', async () => {
        const h = await setup({ self: bob }), channel = await h.recipient();
        h.pcs[0].connectionState = 'disconnected'; h.pcs[0].onconnectionstatechange();
        expect(h.session.snapshot().phase).toBe('connecting'); sendBytes(h, channel);
        await wait(() => h.session.snapshot().received); expect(h.commit).toHaveBeenCalledTimes(1);
    });
    it('does not lose sender progress when bytes resume before the connected callback', async () => {
        const h = await setup(), channel = await h.sender();
        h.pcs[0].connectionState = 'disconnected'; h.pcs[0].onconnectionstatechange();
        await wait(() => h.session.snapshot().phase === 'awaiting-receipt');
        expect(h.session.snapshot().bytes).toBe(h.value.file.size); expect(channel.sent).toHaveLength(2);
    });
    it.each(['cancel', 'decline'])('retries the exact %s control after a lost metadata acknowledgement', async kind => {
        let confirmed = false;
        const publish = vi.fn(async () => ({ ok: confirmed })), h = await setup({ self: bob, publish });
        expect(await h.session[kind]()).toBe(false);
        expect(h.session.snapshot()).toMatchObject({ phase: kind === 'cancel' ? 'cancelled' : 'declined', endPending: true });
        confirmed = true; expect(await h.session[kind]()).toBe(true);
        expect(h.session.snapshot().endPending).toBe(false); expect(publish).toHaveBeenCalledTimes(2);
        expect(publish.mock.calls[0][0]).toEqual(publish.mock.calls[1][0]); expect(h.pcs).toHaveLength(0);
    });
    it('classifies verified direct and relayed routes from selected candidate pair stats and ignores stale resolutions', async () => {
        const h = await setup({ self: bob });
        let resolveStats;
        await h.session.accept();
        h.pcs[0].getStats = () => new Promise(resolve => { resolveStats = resolve; });
        await h.session.receive(h.inbound('signal', { signal: { kind: 'description', type: 'offer', sdp } }), alice);
        const channel = new Channel(`proxion-direct-file-v1:${h.value.transferId}:${h.session.snapshot().sessionId}`);
        h.pcs[0].ondatachannel({ channel }); channel.open();
        expect(h.session.snapshot().route).toBe('unknown');
        await wait(() => typeof resolveStats === 'function');
        resolveStats(new Map([
            ['t1', { id: 't1', type: 'transport', selectedCandidatePairId: 'p1' }],
            ['p1', { id: 'p1', type: 'candidate-pair', localCandidateId: 'l1', remoteCandidateId: 'r1' }],
            ['l1', { id: 'l1', type: 'local-candidate', candidateType: 'srflx' }],
            ['r1', { id: 'r1', type: 'remote-candidate', candidateType: 'host' }],
        ]));
        await wait(() => h.session.snapshot().route === 'direct');
        // Stale getStats promise resolving after cancellation must not mutate route.
        let resolveStale;
        h.pcs[0].getStats = () => new Promise(resolve => { resolveStale = resolve; });
        h.pcs[0].iceConnectionState = 'completed'; h.pcs[0].oniceconnectionstatechange();
        await wait(() => typeof resolveStale === 'function');
        await h.session.cancel();
        resolveStale(new Map([
            ['p2', { id: 'p2', type: 'candidate-pair', selected: true, localCandidateId: 'l2', remoteCandidateId: 'r2' }],
            ['l2', { id: 'l2', type: 'local-candidate', candidateType: 'relay' }],
            ['r2', { id: 'r2', type: 'remote-candidate', candidateType: 'host' }],
        ]));
        await Promise.resolve();
        expect(h.session.snapshot().route).toBe('unknown');
    });
    it('handles ICE connection failure distinctly and retains no receipt', async () => {
        const h = await setup({ self: bob });
        await h.recipient();
        h.pcs[0].iceConnectionState = 'failed'; h.pcs[0].oniceconnectionstatechange();
        expect(h.session.snapshot()).toMatchObject({ phase: 'failed', reason: 'connection_failed', route: 'unknown', received: false });
        expect(h.commit).not.toHaveBeenCalled();
    });
    it('transfers a v4 stream-offer end-to-end over the shared session controller to a disk sink with zero Blob buffering', async () => {
        const payload = new Uint8Array(1024 * 1024 + 12345);
        for (let i = 0; i < payload.length; i++) payload[i] = (i * 29 + 3) & 0xff;
        const blob = new Blob([payload], { type: 'application/zip' });
        const hashed = await hashFileStream(blob);
        const conv = await directFileConversation(alice, bob);
        const streamOffer = directFileControl({
            v: 4, kind: 'stream-offer', eventId: uuid(80), transferId: uuid(81),
            conversationId: conv, from: alice, to: bob, createdAt: now, expiresAt: now + 3600000,
            file: directStreamManifest({
                name: 'dataset.zip', mime: 'application/zip', size: payload.length,
                blockSize: hashed.blockSize, blockCount: hashed.blockCount, rootDigest: hashed.rootDigest,
                kind: 'file', spoiler: false,
            }),
        }, { now });

        const disk = new Uint8Array(payload.length);
        let sinkClosed = false;
        const sink = {
            isOpfs: false,
            write: vi.fn(async (offset, bytes) => { disk.set(bytes, offset); }),
            close: vi.fn(async () => { sinkClosed = true; }),
            abort: vi.fn(async () => {}),
        };

        const senderSide = await setup({
            self: alice, offer: streamOffer,
            loadStreamSource: async () => ({ source: blob, manifest: hashed }),
        });
        const recipientSide = await setup({
            self: bob, offer: streamOffer,
            openStreamSink: async () => sink,
        });

        expect(await senderSide.session.announce()).toBe(true);
        expect(await recipientSide.session.accept()).toBe(true);
        const acceptCtrl = recipientSide.publish.mock.calls.find(([c]) => c.kind === 'stream-accept')[0];
        expect(await senderSide.session.receive(acceptCtrl, bob)).toBe(true);

        const sdpOffer = senderSide.publish.mock.calls.find(([c]) => c.kind === 'stream-signal')[0];
        expect(await recipientSide.session.receive(sdpOffer, alice)).toBe(true);
        const sdpAnswer = recipientSide.publish.mock.calls.find(([c]) => c.kind === 'stream-signal')[0];
        expect(await senderSide.session.receive(sdpAnswer, bob)).toBe(true);

        // Pipe sender's v4 DataChannel frames directly into recipient's v4 DataChannel!
        const recvChannel = new Channel(senderSide.pcs[0].channel.label, { protocol: 'proxion-direct-file-v4' });
        recipientSide.pcs[0].ondatachannel({ channel: recvChannel });
        recvChannel.open();
        senderSide.pcs[0].channel.send = data => {
            senderSide.pcs[0].channel.sent.push(data);
            recvChannel.fire('message', data);
        };
        senderSide.pcs[0].channel.open();

        await wait(() => recipientSide.session.snapshot().phase === 'saved' && !recipientSide.session.snapshot().receiptPending);
        expect(sinkClosed).toBe(true);
        expect(disk).toEqual(payload);

        const completeCtrl = recipientSide.publish.mock.calls.find(([c]) => c.kind === 'stream-complete')[0];
        expect(await senderSide.session.receive(completeCtrl, bob)).toBe(true);
        expect(senderSide.session.snapshot()).toMatchObject({ phase: 'delivered', delivered: true, bytes: payload.length });
    });

    describe('R565 verified v4 stream resume', () => {
        const MiB = 1024 * 1024;
        async function streamWorld() {
            const payload = new Uint8Array(2 * MiB + 777);
            for (let i = 0; i < payload.length; i++) payload[i] = (i * 41 + 9) & 0xff;
            const blob = new Blob([payload], { type: 'application/zip' });
            const hashed = await hashFileStream(blob);
            const streamOffer = directFileControl({
                v: 4, kind: 'stream-offer', eventId: uuid(180), transferId: uuid(181),
                conversationId: await directFileConversation(alice, bob), from: alice, to: bob, createdAt: now, expiresAt: now + 3600000,
                file: directStreamManifest({ name: 'set.zip', mime: 'application/zip', size: payload.length,
                    blockSize: hashed.blockSize, blockCount: hashed.blockCount, rootDigest: hashed.rootDigest, kind: 'file', spoiler: false }),
            }, { now });
            const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
            const disk = makeCommitDisk(payload.length);
            const sender = await setup({ self: alice, offer: streamOffer, loadStreamSource: async () => ({ source: blob, manifest: hashed }) });
            expect(await sender.session.announce()).toBe(true);
            let ids = 1000;
            const recipient = () => {
                let next = (ids += 1000);
                return setup({ self: bob, offer: streamOffer, streamCursors: store.streams, openStreamSink: async () => disk.open(), uuid: () => uuid(next++) });
            };
            return { payload, streamOffer, store, disk, sender, recipient };
        }
        const latest = (side, kinds) => side.publish.mock.calls.map(([c]) => c).filter(c => kinds.includes(c.kind)).at(-1);
        async function link(sender, recipient) {
            expect(await sender.session.receive(latest(recipient, ['stream-accept', 'stream-resume']), bob)).toBe(true);
            expect(await recipient.session.receive(latest(sender, ['stream-signal']), alice)).toBe(true);
            expect(await sender.session.receive(latest(recipient, ['stream-signal']), bob)).toBe(true);
            const out = sender.pcs.at(-1).channel;
            const into = new Channel(out.label, { protocol: 'proxion-direct-file-v4' });
            recipient.pcs.at(-1).ondatachannel({ channel: into });
            into.open();
            out.send = data => { out.sent.push(data); into.fire('message', data); };
            out.open();
        }
        async function interrupted(w) {
            const first = await w.recipient();
            expect(await first.session.accept()).toBe(true);
            const hold = w.disk.holdAt(2 * MiB);
            await link(w.sender, first);
            await hold.hit;
            await vi.waitFor(async () => expect((await w.store.streams.load({ offer: w.streamOffer, self: bob }))?.nextBlock).toBe(2), { timeout: 2000, interval: 5 });
            first.pcs[0].iceConnectionState = 'failed'; first.pcs[0].oniceconnectionstatechange();
            hold.release();
            expect(first.session.snapshot().phase).toBe('failed');
            first.session.dispose();
        }

        it('keeps verified blocks through an interruption and re-sends only missing ones', async () => {
            const w = await streamWorld();
            await interrupted(w);
            expect(w.disk.bytes.length).toBe(2 * MiB);
            const second = await w.recipient();
            expect(await second.session.accept()).toBe(true);
            expect(latest(second, ['stream-resume'])).toMatchObject({ startBlock: 2 });
            await link(w.sender, second);
            await wait(() => second.session.snapshot().phase === 'saved');
            expect(sameBytes(w.disk.bytes, w.payload)).toBe(true);
            expect(w.disk.writes).toEqual([0, MiB, 2 * MiB]);
        });

        it('lowers the resume block and cursor to the prefix that verifies on disk', async () => {
            const w = await streamWorld();
            await interrupted(w);
            w.disk.corrupt(MiB + 5);
            const second = await w.recipient();
            expect(await second.session.accept()).toBe(true);
            expect(latest(second, ['stream-resume'])).toMatchObject({ startBlock: 1 });
            expect((await w.store.streams.load({ offer: w.streamOffer, self: bob })).nextBlock).toBe(1);
            await link(w.sender, second);
            await wait(() => second.session.snapshot().phase === 'saved');
            expect(sameBytes(w.disk.bytes, w.payload)).toBe(true);
        });

        it('lets a sender whose connection failed accept a resumed session', async () => {
            const w = await streamWorld();
            await interrupted(w);
            const senderPc = w.sender.pcs.at(-1);
            senderPc.iceConnectionState = 'failed'; senderPc.oniceconnectionstatechange();
            expect(w.sender.session.snapshot().phase).toBe('failed');
            const second = await w.recipient();
            expect(await second.session.accept()).toBe(true);
            await link(w.sender, second);
            await wait(() => second.session.snapshot().phase === 'saved');
            expect(sameBytes(w.disk.bytes, w.payload)).toBe(true);
        });

        it('discards uncommitted blocks when the recipient cancels', async () => {
            const w = await streamWorld();
            const first = await w.recipient();
            expect(await first.session.accept()).toBe(true);
            const hold = w.disk.holdAt(2 * MiB);
            await link(w.sender, first);
            await hold.hit;
            expect(await first.session.cancel()).toBe(true);
            hold.release();
            expect(first.session.snapshot().phase).toBe('cancelled');
            expect(w.disk.bytes.length).toBe(0);
        });
    });
});

describe('post-quantum sealed DM channels', () => {
    function link(a, b) {
        for (const [from, to] of [[a, b], [b, a]]) {
            const send = from.send.bind(from);
            from.send = data => { send(data); queueMicrotask(() => { if (to.readyState === 'open') to.fire('message', data); }); };
        }
    }
    it('transfers a file through the sealed layer when both devices advertise it', async () => {
        const r = await setup({ self: bob, pqPeer: () => true });
        expect(await r.session.accept()).toBe(true);
        const sessionId = r.session.snapshot().sessionId;
        const s = await setup({ offer: r.value, pqPeer: () => true });
        await s.session.announce();
        expect(await s.session.receive(s.inbound('accept', { sessionId }), bob)).toBe(true);
        expect(await s.session.receive(s.inbound('signal', { sessionId, signal: { kind: 'description', type: 'answer', sdp } }), bob)).toBe(true);
        const rawSender = s.pcs[0].channel;
        expect(rawSender.protocol).toBe('proxion-direct-file-v1+pq1');
        expect(await r.session.receive(r.inbound('signal', { signal: { kind: 'description', type: 'offer', sdp } }), alice)).toBe(true);
        const rawRecipient = new Channel(rawSender.label, { protocol: rawSender.protocol });
        link(rawSender, rawRecipient);
        r.pcs[0].ondatachannel({ channel: rawRecipient });
        rawSender.open(); rawRecipient.open();
        await wait(() => r.commit.mock.calls.length === 1);
        expect(await r.commit.mock.calls[0][0].blob.text()).toBe('direct bytes stay local');
        expect(r.session.snapshot().quantumSafe).toBe(true);
        expect(s.session.snapshot().quantumSafe).toBe(true);
        const wire = rawSender.sent.map(data => typeof data === 'string' ? data : new TextDecoder().decode(data)).join('');
        expect(wire).not.toContain('direct bytes stay local');
        expect(wire).not.toContain(r.value.transferId);
    });

    it('refuses an unsealed channel from a device that advertised post-quantum protection', async () => {
        const h = await setup({ self: bob, pqPeer: () => true }); await h.session.accept();
        const channel = new Channel(`proxion-direct-file-v1:${h.value.transferId}:${h.session.snapshot().sessionId}`);
        h.pcs[0].ondatachannel({ channel });
        expect(h.session.snapshot().reason).toBe('unsupported');
        expect(channel.readyState).toBe('closed');
    });

    it('still accepts a sealed channel when this device has no record for the sender, and unsealed ones stay unchanged', async () => {
        const h = await setup({ self: bob }); await h.session.accept();
        const channel = new Channel(`proxion-direct-file-v1:${h.value.transferId}:${h.session.snapshot().sessionId}`, { protocol: 'proxion-direct-file-v1+pq1' });
        h.pcs[0].ondatachannel({ channel });
        expect(h.session.snapshot().reason).not.toBe('unsupported');
        const plain = await setup();
        await plain.session.receive(plain.inbound('accept'), bob);
        expect(plain.pcs[0].channel.protocol).toBe('proxion-direct-file-v1');
    });
});

describe('file transfer route in sessions', () => {
    it('reports relay_required when only a relay is allowed and none is configured', async () => {
        const h = await setup({ rtcConfiguration: { iceServers: [], iceTransportPolicy: 'relay' }, allowRelay: true });
        await h.session.announce();
        await h.session.receive(h.inbound('accept'), bob);
        expect(h.session.snapshot()).toMatchObject({ phase: 'failed', reason: 'relay_required' });
        expect(h.pcs).toHaveLength(0); // no connection, so no address was revealed
    });
});
