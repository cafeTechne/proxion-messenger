// One accepted transfer owns one data-only connection. The host supplies a
// durable protected-control publisher and an account/device lifetime fence.
// No capture, HTTP attachment writer, text composer or legacy fallback lives here.
import { directFileControl, directFilePrincipal, directFileConversation, sameFilePrincipal, encodeDirectFileControl, directFileResumePair } from './direct-file-protocol.js';
import { createDirectFileState, createDirectFileResumeState, observeDirectFileControl, observeDirectFileLocal } from './direct-file-state.js';
import { DIRECT_FRAME_BYTES, DIRECT_CHUNK_BYTES, encodeDirectFileChunk, encodeDirectFileEnd, createDirectFileAssembler, verifyDirectFile, directFileDigest } from './direct-file-frames.js';
import { DIRECT_STREAM_BUFFER_BYTES, DIRECT_STREAM_FRAME_HEADER, DIRECT_STREAM_MAX_PAYLOAD, pumpDirectStream, createDirectStreamConsumer,
    resumeStreamStart, createStreamCheckpointer, settleStreamSink } from './direct-file-stream.js';
import { buildDirectFileIceConfig, isDirectFileCandidateAllowed, isDirectFileSdpAllowed, inspectSelectedRoute } from './connectivity.js';
import { wrapPqChannel, pqProtocol, PQ_PROTOCOL_SUFFIX } from './pq-channel.js';

export const DIRECT_BUFFER_BYTES = 65536;
export const DIRECT_CANDIDATE_LIMIT = 32;
export const DIRECT_SESSION_QUEUE_LIMIT = 64;
const finished = new Set(['saved', 'delivered', 'declined', 'cancelled']);
const encoder = new TextEncoder();

export function createDirectFileSession({ offer, self, authenticatedFrom, publish, loadSource, loadStreamSource, openStreamSink, streamCursors = null, commitReceived, journal = null, resume = null,
    current = () => true, onState = () => {}, onError = () => {}, PC = globalThis.RTCPeerConnection,
    rtcConfiguration, allowRelay = false, now = Date.now, uuid = () => crypto.randomUUID(),
    timeoutMs = 60000, setTimer = setTimeout, clearTimer = clearTimeout,
    // True when the peer device has advertised post-quantum protection: the
    // sender then seals the channel and the recipient refuses an unsealed one.
    pqPeer = () => false }) {
    const initial = { self, authenticatedFrom, now: now() }, pair = resume ? directFileResumePair(offer, resume.request, resume.ack, { now: now() }) : null;
    let state = resume ? createDirectFileResumeState(offer, initial, resume) : createDirectFileState(offer, initial);
    if (!state || typeof publish !== 'function' || !Number.isFinite(timeoutMs) || timeoutMs < 1) throw Error('Invalid direct file session');
    offer = state.offer;
    const isStream = state.stream === true;
    let disposed = false, operation = 0, pc = null, channel = null, timer = null, chain = Promise.resolve(), quantumSafe = false;
    let pumping = false, receiver = null, streamConsumer = null, streamSink = null, streamInitialDigests = null, receivedBlob = null, committing = null, receipt = null, receiptPending = false, queued = 0;
    let remoteDescription = null, descriptionSubmitted = false, acceptControl = null, endControl = null, endPending = false;
    const earlyCandidates = [], localCandidates = [], seenCandidates = new Set(), issued = new Map(), waits = new Set();
    let outgoing = Promise.resolve(), localCandidateCount = 0;
    let receiveChain = Promise.resolve(), receiveQueued = 0, receiveBytes = 0;
    let checkpointPresent = false, checkpointBytes = 0, checkpointComplete = false, checkpointIssue = null;
    let prefix = new ArrayBuffer(0), route = 'unknown';
    if (resume && state.role === 'recipient' && journal) { checkpointPresent = true; checkpointBytes = state.bytes; }
    const owner = () => !disposed && current() && !!directFileControl(offer, { now: now() });
    const active = () => owner() && !finished.has(state.phase) && state.phase !== 'failed';
    const snapshot = () => Object.freeze({ ...state, route, receiptPending, endPending, disposed, checkpointPresent, checkpointBytes, checkpointComplete, checkpointIssue, quantumSafe });
    const notify = () => { try { onState(snapshot()); } catch { /* Rendering cannot change custody. */ } };
    const report = reason => { try { onError(reason); } catch { /* Keep cleanup independent of UI. */ } };
    const local = (type, extra = {}) => { state = observeDirectFileLocal(state, { type, sessionId: state.sessionId, ...extra }); notify(); };
    function probeRoute(connection, epoch) {
        if (!connection || typeof connection.getStats !== 'function') return;
        Promise.resolve().then(() => connection.getStats()).then(stats => {
            if (!active() || epoch !== operation || pc !== connection) return;
            const next = inspectSelectedRoute(stats);
            if (next !== route) { route = next; notify(); }
        }).catch(() => {});
    }
    function stopConnection() {
        if (timer !== null) clearTimer(timer); timer = null;
        for (const finish of [...waits]) finish(false);
        earlyCandidates.length = 0; localCandidates.length = 0; route = 'unknown';
        if (channel) { channel.onopen = channel.onmessage = channel.onclose = channel.onerror = null; try { channel.close(); } catch { /* Closed. */ } }
        if (pc) { pc.onicecandidate = pc.ondatachannel = pc.onconnectionstatechange = pc.oniceconnectionstatechange = null; try { pc.close(); } catch { /* Closed. */ } }
        channel = null; pc = null; receiver?.clear(); receiver = null;
        // An unfinished download keeps its verified blocks for resume, unless
        // the transfer was cancelled or declined.
        if (streamSink && !['saved', 'delivered', 'verifying'].includes(state.phase)) {
            streamConsumer?.detach();
            settleStreamSink(streamSink, { keep: !!streamCursors && !['cancelled', 'declined'].includes(state.phase) }).catch(() => {});
        }
        streamConsumer = null; streamSink = null;
    }
    // A stream session renegotiates from scratch on accept/resume. A failed
    // connection has already dropped `pc`, but its description and candidate
    // state must not leak into the next connection.
    function restartNegotiation() {
        if (pc) { operation++; stopConnection(); }
        remoteDescription = null; descriptionSubmitted = false; seenCandidates.clear(); localCandidateCount = 0; pumping = false;
    }
    function fail(reason) {
        if (disposed || finished.has(state.phase) || state.phase === 'failed') return;
        operation++; receivedBlob = null; stopConnection(); local('failure', { reason }); report(reason);
    }
    function touch() {
        if (timer !== null) clearTimer(timer);
        if (!active()) { timer = null; return; }
        timer = setTimer(() => { timer = null; if (active()) fail('connection_failed'); else if (!owner()) dispose(); }, timeoutMs);
    }
    async function bound() {
        if (!owner()) return false;
        const conversation = await directFileConversation(state.self, state.peer);
        return owner() && conversation === offer.conversationId;
    }
    function make(kind, data) {
        const stamp = now(), ttl = ['signal', 'resume-signal', 'stream-signal'].includes(kind) ? 120000 : 7 * 86400000;
        const version = kind.startsWith('stream-') ? 4 : kind === 'resume-signal' ? 2 : 1;
        const control = directFileControl({ v: version, kind, eventId: uuid(), transferId: offer.transferId,
            conversationId: offer.conversationId, from: state.self, to: state.peer, createdAt: stamp,
            expiresAt: Math.min(offer.expiresAt, stamp + ttl), offerEventId: offer.eventId, ...data }, { now: stamp });
        if (!control || issued.size >= 96) throw Error('Direct file control limit');
        issued.set(control.eventId, encodeDirectFileControl(control, { now: stamp })); return control;
    }
    async function submit(control) {
        if (!owner()) return false;
        try { return (await publish(control))?.ok === true && owner(); } catch { return false; }
    }
    function signal(value) {
        let control;
        try { control = make(isStream ? 'stream-signal' : pair ? 'resume-signal' : 'signal', { sessionId: state.sessionId, signal: value, ...(state.connection || {}) }); }
        catch { fail('unsupported'); return Promise.resolve(false); }
        const epoch = operation, connection = pc;
        const job = outgoing.then(async () => {
            if (!active() || epoch !== operation || pc !== connection) return false;
            const ok = await submit(control);
            if (!ok && active()) fail('metadata_unconfirmed');
            return ok;
        });
        outgoing = job.catch(() => false); return job;
    }
    async function describe(type) {
        const connection = pc, epoch = operation;
        const value = type === 'offer' ? await connection.createOffer() : await connection.createAnswer();
        if (!active() || epoch !== operation) return false;
        await connection.setLocalDescription(value);
        if (!active() || epoch !== operation) return false;
        if (!await signal({ kind: 'description', type, sdp: value.sdp })) return false;
        descriptionSubmitted = true;
        for (const candidate of localCandidates.splice(0)) {
            if (!active() || !await signal(candidate)) return false;
        }
        return active();
    }
    function waitForCapacity(size) {
        const target = channel;
        if (!active() || target?.readyState !== 'open') return Promise.resolve(false);
        if (target.bufferedAmount + size <= DIRECT_BUFFER_BYTES) return Promise.resolve(true);
        return new Promise(resolve => {
            const low = () => { if (target.bufferedAmount + size <= DIRECT_BUFFER_BYTES) finish(true); };
            const closed = () => finish(false);
            const finish = ok => {
                target.removeEventListener('bufferedamountlow', low); target.removeEventListener('close', closed); target.removeEventListener('error', closed);
                waits.delete(finish); resolve(ok && active() && target.readyState === 'open');
            };
            waits.add(finish); target.addEventListener('bufferedamountlow', low); target.addEventListener('close', closed); target.addEventListener('error', closed);
            low();
        });
    }
    async function pump() {
        if (pumping || !active()) return;
        pumping = true; const epoch = operation, live = () => active() && epoch === operation;
        let sourceReady = false;
        try {
            if (isStream) {
                const streamData = await loadStreamSource?.({ offer, current: live });
                if (!live()) return;
                if (!streamData?.source || streamData.manifest?.rootDigest !== offer.file.rootDigest || streamData.manifest?.size !== offer.file.size) {
                    if (live()) fail('source_unavailable'); return;
                }
                sourceReady = true;
                const ok = await pumpDirectStream({
                    source: streamData.source, manifest: streamData.manifest,
                    transferId: offer.transferId, sessionId: state.sessionId, channel,
                    startBlock: state.startBlock || 0, sendManifest: true,
                    maxMessageSize: pc?.sctp?.maxMessageSize || 65536, bufferLimit: DIRECT_STREAM_BUFFER_BYTES,
                    padFinalFrame: true, current: live,
                    onProgress: ({ bytes }) => {
                        if (state.phase === 'connecting') local('channel-open');
                        local('progress', { bytes }); touch();
                    },
                });
                if (ok && live()) { local('sent'); touch(); }
                return;
            }
            const blob = await loadSource?.({ offer, current: live });
            if (!live()) return;
            if (!await verifyDirectFile(blob, offer.file, live)) { if (live()) fail('source_unavailable'); return; }
            if (pair && await directFileDigest(await blob.slice(0, pair.request.bytes).arrayBuffer()) !== pair.request.prefixDigest) { if (live()) fail('source_unavailable'); return; }
            if (!live()) return;
            sourceReady = true;
            for (let offset = pair?.request.bytes || 0, index = Math.ceil(offset / DIRECT_CHUNK_BYTES); offset < blob.size; offset += DIRECT_CHUNK_BYTES, index++) {
                const slice = new Uint8Array(await blob.slice(offset, offset + DIRECT_CHUNK_BYTES).arrayBuffer());
                if (!live()) return;
                const frame = encodeDirectFileChunk(index, slice);
                if (!await waitForCapacity(frame.byteLength) || !live()) return;
                channel.send(frame);
                if (state.phase === 'connecting') local('channel-open');
                local('progress', { bytes: Math.min(offset + DIRECT_CHUNK_BYTES, blob.size) }); touch();
            }
            const endFrame = encodeDirectFileEnd(offer, state.sessionId, state.connection);
            if (!await waitForCapacity(encoder.encode(endFrame).length) || !live()) return;
            channel.send(endFrame); local('sent'); touch();
        } catch { if (live()) fail(sourceReady ? 'connection_failed' : 'source_unavailable'); }
    }
    async function retryReceipt() {
        if (!owner() || !receipt || !state.received) return false;
        receiptPending = true; notify();
        const ok = await submit(receipt);
        if (owner() && ok) { receiptPending = false; notify(); }
        return ok;
    }
    function retryCommit() {
        if (committing) return committing;
        if (!active() || !receivedBlob || !['verifying', 'waiting-storage'].includes(state.phase)) return Promise.resolve(false);
        const blob = receivedBlob, epoch = operation, live = () => active() && epoch === operation;
        const job = (async () => {
            try {
                local('verify');
                if (!await verifyDirectFile(blob, offer.file, live)) { if (live()) fail('invalid_frame'); return false; }
                const result = await commitReceived?.({ offer, blob, sessionId: state.sessionId, current: live });
                if (!live()) return false;
                if (result?.committed !== true || result.transferId !== offer.transferId || result.offerEventId !== offer.eventId
                    || result.sessionId !== state.sessionId || result.digest !== offer.file.digest || result.size !== offer.file.size) throw Error('Local file commit unconfirmed');
                if (journal) {
                    try {
                        await journal.drop({ offer, self: state.self, sessionId: state.sessionId, current: live });
                        checkpointPresent = false; checkpointBytes = 0; checkpointComplete = false;
                    } catch { /* Full bytes and history already committed; retain cleanup work. */ }
                    if (!live()) return false;
                }
                receipt = make('receipt', { sessionId: state.sessionId, digest: offer.file.digest, size: offer.file.size, status: 'committed' });
                receiptPending = true; local('receiver-committed', { digest: result.digest, size: result.size });
                receivedBlob = null; stopConnection();
                await retryReceipt(); return true;
            } catch { if (live()) { local('storage-failed'); stopConnection(); report('storage_unconfirmed'); } return false; }
        })();
        committing = job;
        job.finally(() => { if (committing === job) committing = null; }).catch(() => {});
        return job;
    }
    function attach(incoming) {
        const label = channelLabel(), protocol = baseProtocol();
        const sealed = incoming.protocol === protocol + PQ_PROTOCOL_SUFFIX;
        // A sealed channel is always accepted; an unsealed one only from a peer
        // that never advertised post-quantum protection.
        if (!active() || channel || incoming.label !== label || !(sealed || incoming.protocol === protocol && !pqPeer())
            || incoming.ordered !== true || incoming.maxRetransmits != null || incoming.maxPacketLifeTime != null) {
            try { incoming.close(); } catch { /* Closed. */ } fail('unsupported'); return;
        }
        const target = sealed ? wrapPqChannel(incoming, { role: state.role, binding: `${label}|${protocol}` }) : incoming;
        quantumSafe = sealed;
        channel = target; channel.binaryType = 'arraybuffer'; channel.bufferedAmountLowThreshold = (isStream ? DIRECT_STREAM_BUFFER_BYTES : DIRECT_BUFFER_BYTES) / 2;
        if (state.role === 'recipient') {
            if (isStream) {
                streamConsumer = createDirectStreamConsumer({
                    offer, sessionId: state.sessionId, sink: streamSink, cursorStore: streamCursors,
                    self: state.self, initialDigests: streamInitialDigests, startBlock: state.startBlock || 0,
                    afterBlock: streamCursors ? createStreamCheckpointer({ sink: streamSink, file: offer.file, startBlock: state.startBlock || 0 }) : null,
                    current: () => active(),
                    onProgress: ({ bytes }) => {
                        if (state.phase === 'connecting') local('channel-open');
                        checkpointBytes = bytes; local('progress', { bytes }); touch();
                    },
                    onComplete: () => {
                        if (!active()) return;
                        if (timer !== null) clearTimer(timer); timer = null;
                        checkpointPresent = false; checkpointBytes = offer.file.size; checkpointComplete = true;
                        local('progress', { bytes: offer.file.size });
                        local('verify');
                        receipt = make('stream-complete', { sessionId: state.sessionId, rootDigest: offer.file.rootDigest, size: offer.file.size });
                        receiptPending = true;
                        local('receiver-committed', { rootDigest: offer.file.rootDigest, size: offer.file.size });
                        stopConnection();
                        retryReceipt();
                    },
                    onError: reason => { if (active()) fail(reason || 'invalid_frame'); },
                });
            } else {
                receiver = createDirectFileAssembler(offer, state.sessionId, { prefix, generation: state.connection });
            }
        }
        channel.onopen = () => {
            if (channel !== target) return;
            if (!active()) { stopConnection(); return; }
            if (pc?.sctp?.maxMessageSize && pc.sctp.maxMessageSize < DIRECT_FRAME_BYTES) { fail('unsupported'); return; }
            local('channel-open'); probeRoute(pc, operation); touch(); if (state.role === 'sender') pump();
        };
        const consume = async value => {
            const epoch = operation, live = () => active() && epoch === operation;
            if (!live() || channel !== target) return;
            if (isStream) { await streamConsumer.push(value); return; }
            const result = receiver.push(value);
            if (journal) {
                try {
                    const saved = typeof value === 'string'
                        ? await journal.finish({ offer, self: state.self, sessionId: state.sessionId, end: value, generation: state.connection, current: live })
                        : await journal.append({ offer, self: state.self, sessionId: state.sessionId, frame: value, generation: state.connection, current: live });
                    if (!live()) return;
                    checkpointBytes = saved.bytes; checkpointComplete = saved.ended;
                } catch { if (live()) { checkpointIssue = 'checkpoint_failed'; fail('checkpoint_unconfirmed'); } return; }
            }
            if (state.phase === 'connecting') local('channel-open');
            local('progress', { bytes: result.bytes }); touch();
            if (result.blob) {
                if (timer !== null) clearTimer(timer); timer = null;
                receivedBlob = result.blob; local('verify'); retryCommit();
            }
        };
        channel.onmessage = event => {
            if (!active() || channel !== target) return;
            if (state.role !== 'recipient') { fail('invalid_frame'); return; }
            const value = event.data, size = typeof value === 'string' ? encoder.encode(value).length : value instanceof ArrayBuffer ? value.byteLength : Infinity;
            if (isStream) {
                const maxFrame = typeof value === 'string' ? 512 : DIRECT_STREAM_FRAME_HEADER + DIRECT_STREAM_MAX_PAYLOAD;
                if (size > maxFrame || receiveQueued >= 256 || receiveBytes + size > 16 * 1024 * 1024) { fail('invalid_frame'); return; }
            } else {
                const frames = Math.ceil(offer.file.size / DIRECT_CHUNK_BYTES) + 1;
                if (size > (typeof value === 'string' ? 512 : DIRECT_FRAME_BYTES) || receiveQueued >= frames || receiveBytes + size > frames * DIRECT_FRAME_BYTES + 512) { fail('invalid_frame'); return; }
            }
            const retained = typeof value === 'string' ? value : value.slice(0);
            receiveQueued++; receiveBytes += size; touch();
            const work = receiveChain.then(() => consume(retained)).catch(() => { if (active()) fail('invalid_frame'); })
                .finally(() => { receiveQueued--; receiveBytes -= size; });
            receiveChain = work;
        };
        channel.onclose = channel.onerror = () => {
            const finish = () => { if (channel === target && active() && !['awaiting-receipt', 'verifying', 'waiting-storage'].includes(state.phase)) fail('connection_failed'); };
            if (state.role === 'recipient' && receiveQueued) receiveChain.then(finish).catch(finish); else finish();
        };
    }
    const baseProtocol = () => isStream ? 'proxion-direct-file-v4' : pair ? 'proxion-direct-file-v2' : 'proxion-direct-file-v1';
    const channelLabel = () => isStream
        ? `proxion-direct-file-v4:${offer.transferId}:${state.sessionId}`
        : `proxion-direct-file-v${pair ? 2 : 1}:${offer.transferId}:${state.sessionId}` + (pair ? ':' + pair.ack.eventId : '');
    function connect() {
        if (pc) return true;
        if (!active() || typeof PC !== 'function') { fail('unsupported'); return false; }
        let config;
        try { config = buildDirectFileIceConfig(rtcConfiguration, { allowRelay, now: now() }); }
        catch (error) { fail(error?.message === 'File relay unavailable' ? 'relay_required' : 'unsupported'); return false; }
        const connection = pc = new PC(config), epoch = operation;
        pc.onicecandidate = event => {
            if (!active() || pc !== connection || !event.candidate) return;
            const value = event.candidate.toJSON();
            if (!isDirectFileCandidateAllowed(value, { allowRelay })) return;
            if (++localCandidateCount > DIRECT_CANDIDATE_LIMIT) { fail('unsupported'); return; }
            const candidate = { kind: 'candidate', candidate: value.candidate, sdpMid: value.sdpMid, sdpMLineIndex: value.sdpMLineIndex,
                ...(value.usernameFragment === undefined ? {} : { usernameFragment: value.usernameFragment }) };
            if (!descriptionSubmitted) localCandidates.push(candidate); else signal(candidate);
        };
        pc.ondatachannel = event => {
            if (pc !== connection || !active()) { event.channel.close(); return; }
            if (state.role === 'recipient') attach(event.channel); else { event.channel.close(); fail('unsupported'); }
        };
        pc.onconnectionstatechange = () => {
            if (!active() || pc !== connection) return;
            if (pc.connectionState === 'failed') fail('connection_failed');
            else if (pc.connectionState === 'disconnected') local('disconnected');
            else if (pc.connectionState === 'connected') {
                probeRoute(connection, epoch);
                if (channel?.readyState === 'open') local('channel-open');
            }
        };
        pc.oniceconnectionstatechange = () => {
            if (!active() || pc !== connection) return;
            if (pc.iceConnectionState === 'failed') fail('connection_failed');
            else if (pc.iceConnectionState === 'disconnected') local('disconnected');
            else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') probeRoute(connection, epoch);
        };
        touch(); return true;
    }
    async function applySignal(value) {
        if (!active() || !['connecting', 'transferring'].includes(state.phase) || !connect()) return false;
        const connection = pc, epoch = operation, live = () => active() && epoch === operation;
        if (value.kind === 'candidate') {
            if (!isDirectFileCandidateAllowed(value, { allowRelay })) return false;
            const key = JSON.stringify(value);
            if (seenCandidates.has(key)) return true;
            if (seenCandidates.size >= DIRECT_CANDIDATE_LIMIT) { fail('unsupported'); return false; }
            seenCandidates.add(key);
            const { kind, ...candidate } = value;
            if (!remoteDescription) earlyCandidates.push(candidate);
            else await connection.addIceCandidate(candidate);
            return live();
        }
        const expected = state.role === 'sender' ? 'answer' : 'offer';
        if (value.type !== expected || !isDirectFileSdpAllowed(value.sdp, { allowRelay })) {
            fail('unsupported'); return false;
        }
        if (remoteDescription) {
            if (remoteDescription.sdp !== value.sdp || remoteDescription.type !== value.type) fail('unsupported');
            return active();
        }
        await connection.setRemoteDescription({ type: value.type, sdp: value.sdp });
        if (!live()) return false;
        remoteDescription = value;
        for (const candidate of earlyCandidates.splice(0)) {
            await connection.addIceCandidate(candidate); if (!live()) return false;
        }
        return state.role === 'recipient' ? describe('answer') : true;
    }
    const serialized = task => {
        if (disposed || queued >= DIRECT_SESSION_QUEUE_LIMIT) return Promise.resolve(false);
        queued++;
        const result = chain.then(task).catch(() => { if (active()) fail('connection_failed'); return false; }).finally(() => { queued--; });
        chain = result; return result;
    };
    function receive(value, identity) {
        const control = directFileControl(value, { now: now() }), verified = directFilePrincipal(identity);
        return serialized(async () => {
            if (!control || !verified || !await bound()) return false;
            const next = observeDirectFileControl(state, control, { authenticatedFrom: verified, now: now() });
            if (next === state) return false;
            const previousSession = state.sessionId; state = next; notify();
            if (finished.has(state.phase)) { operation++; stopConnection(); return true; }
            if (state.phase === 'failed') return false;
            if (control.kind === 'accept' && !previousSession) {
                if (!connect()) return false;
                attach(pc.createDataChannel(channelLabel(), { ordered: true, protocol: pqProtocol(baseProtocol(), pqPeer()) }));
                return active() && describe('offer');
            }
            if (['stream-accept', 'stream-resume'].includes(control.kind) && (!previousSession || control.kind === 'stream-resume')) {
                restartNegotiation();
                if (!connect()) return false;
                attach(pc.createDataChannel(channelLabel(), { ordered: true, protocol: pqProtocol(baseProtocol(), pqPeer()) }));
                return active() && describe('offer');
            }
            return ['signal', 'resume-signal', 'stream-signal'].includes(control.kind) ? applySignal(control.signal) : true;
        });
    }
    function announce() {
        return serialized(async () => {
            if (pair || state.role !== 'sender' || !await bound() || !active()) return false;
            const ok = await submit(offer); if (ok && active()) local('metadata-submitted'); return ok;
        });
    }
    function startResume() {
        return serialized(async () => {
            if (!pair || !await bound() || !active() || pc) return false;
            const epoch = operation, live = () => active() && epoch === operation;
            if (state.role === 'recipient') {
                if (!(resume.prefix instanceof Blob) || resume.prefix.size !== pair.request.bytes) return false;
                prefix = await resume.prefix.arrayBuffer();
                if (!live() || await directFileDigest(prefix) !== pair.request.prefixDigest || !live()) return false;
            }
            if (!connect()) return false;
            if (state.role === 'recipient') return true;
            attach(pc.createDataChannel(channelLabel(), { ordered: true, protocol: pqProtocol(baseProtocol(), pqPeer()) }));
            return active() && describe('offer');
        });
    }
    function accept({ attempt = 1 } = {}) {
        return serialized(async () => {
            if (state.role !== 'recipient' || !await bound() || !active()) return false;
            if (isStream) {
                restartNegotiation();
                let existing = null;
                if (streamCursors) {
                    try { existing = await streamCursors.load({ offer, self: state.self, current: active }); }
                    catch (error) { checkpointIssue = error?.code || 'checkpoint_failed'; notify(); return false; }
                    if (!active()) return false;
                }
                const sessionId = existing?.sessionId || state.sessionId || uuid();
                let startBlock = existing?.nextBlock || 0;
                const isResume = !!existing?.sessionId;
                try {
                    streamSink = await openStreamSink?.({ offer, sessionId, startBlock, startOffset: startBlock * offer.file.blockSize, cursor: existing, current: active });
                    if (!active() || !streamSink) { checkpointIssue = 'storage_failed'; notify(); return false; }
                    if (existing && !existing.completed && startBlock > 0) {
                        // Trust the cursor only as far as its blocks verify on disk.
                        const verified = await resumeStreamStart({ sink: streamSink, cursor: existing, file: offer.file, current: active });
                        if (!active()) return false;
                        if (verified < startBlock) {
                            await streamCursors.resume({ offer, self: state.self, sessionId, nextBlock: verified, current: active });
                            if (!active()) return false;
                            startBlock = verified;
                        }
                    }
                    if (streamCursors && !existing) {
                        await streamCursors.begin({ offer, self: state.self, sessionId, sinkMode: streamSink.isOpfs ? 'opfs' : 'handle', fileName: offer.file.name, fileKey: streamSink.fileKey || null, current: active });
                        if (!active()) return false;
                    }
                    streamInitialDigests = existing?.blockDigests || null;
                    checkpointPresent = true; checkpointBytes = Math.min(offer.file.size, startBlock * offer.file.blockSize); checkpointComplete = false; checkpointIssue = null;
                } catch (error) {
                    checkpointIssue = ['checkpoint_full', 'control_full', 'storage_quota_exceeded', 'stream_sink_unavailable', 'stream_in_use', 'stream_locked'].includes(error?.code) ? error.code : 'checkpoint_failed';
                    notify(); return false;
                }
                acceptControl = isResume
                    ? make('stream-resume', { sessionId, startBlock, attempt })
                    : make('stream-accept', { sessionId, startBlock });
                local('accept', { sessionId, startBlock });
                if (!connect()) return false;
                const ok = await submit(acceptControl); if (!ok && active()) fail('metadata_unconfirmed'); return ok;
            }
            if (state.sessionId) return false;
            if (!acceptControl) acceptControl = make('accept', { sessionId: uuid() });
            if (journal) {
                try {
                    const saved = await journal.begin({ offer, self: state.self, accept: acceptControl, current: active });
                    if (!active()) return false;
                    checkpointPresent = true; checkpointBytes = saved.bytes; checkpointComplete = saved.ended; checkpointIssue = null;
                } catch (error) {
                    checkpointIssue = ['checkpoint_full', 'control_full'].includes(error?.code) ? error.code : 'checkpoint_failed'; notify(); return false;
                }
            }
            local('accept', { sessionId: acceptControl.sessionId });
            if (!connect()) return false;
            const ok = await submit(acceptControl); if (!ok && active()) fail('metadata_unconfirmed'); return ok;
        });
    }
    async function end(kind) {
        if (!await bound() || !owner()) return false;
        const wireKind = isStream ? 'stream-cancel' : kind;
        const expectedReason = kind === 'decline' ? 'declined' : 'cancelled';
        if (!endControl) {
            if (finished.has(state.phase) || kind === 'decline' && (state.role !== 'recipient' || state.sessionId)) return false;
            endControl = make(wireKind, { reason: expectedReason }); endPending = true;
            operation++; local(kind); stopConnection(); receivedBlob = null;
        }
        if (endControl.kind !== wireKind || endControl.reason !== expectedReason) return false;
        const ok = await submit(endControl);
        if (owner() && ok) { endPending = false; notify(); }
        return ok;
    }
    function dispose() { disposed = true; operation++; receivedBlob = null; stopConnection(); notify(); }
    return { announce, accept, receive, startResume, cancel: () => end('cancel'), decline: () => end('decline'),
        retryCommit, retryReceipt, snapshot, dispose,
        authorizes: value => {
            try { return owner() && !!value && sameFilePrincipal(value.from, state.self) && sameFilePrincipal(value.to, state.peer)
                && issued.get(value.eventId) === encodeDirectFileControl(value, { now: now() }); } catch { return false; }
        } };
}
