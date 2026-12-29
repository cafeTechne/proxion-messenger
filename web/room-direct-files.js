// Live Solid room direct-transfer controller (R555-01, R555-02).
// Connects room-direct-file.js membership authorization and fair fanout scheduling
// to per-device WebRTC DataChannels, reusing connectivity.js, direct-file-frames.js
// (inline <= 2 MiB), and direct-file-stream.js (streaming > 2 MiB up to 2 TiB).
import { sanitizeFilename } from './e2e-secondary.js';
import {
    directFilePrincipal, sameFilePrincipal, directFileManifest, directStreamManifest, DIRECT_FILE_BYTES,
} from './direct-file-protocol.js';
import {
    DIRECT_CHUNK_BYTES, DIRECT_FRAME_BYTES, encodeDirectFileChunk, encodeDirectFileEnd,
    createDirectFileAssembler, verifyDirectFile,
} from './direct-file-frames.js';
import {
    DIRECT_STREAM_MAX_BYTES, DIRECT_STREAM_BUFFER_BYTES, DIRECT_STREAM_FRAME_HEADER, DIRECT_STREAM_MAX_PAYLOAD,
    hashFileStream, pumpDirectStream, createDirectStreamConsumer, createDiskStreamSink,
    resumeStreamStart, createStreamCheckpointer, settleStreamSink, checkStoredStreamFile, readStoredStream, openStoredStream,
} from './direct-file-stream.js';
import {
    buildDirectFileIceConfig, isDirectFileCandidateAllowed, isDirectFileSdpAllowed, inspectSelectedRoute,
} from './connectivity.js';
import { wrapPqChannel, pqProtocol, PQ_PROTOCOL_SUFFIX } from './pq-channel.js';
import { resolveStreamFileName, removeStreamFile } from './opfs-stream-sink.js';
import {
    roomDirectFileControl, encodeRoomDirectFileControl, decodeRoomDirectFileControl,
    authorizeRoomDirectTransfer, createRoomFanoutScheduler, padOfferSize, offerDigestCommitment, liveSignerDevices,
} from './room-direct-file.js';

const CHANNEL_PROTOCOL_INLINE = 'proxion-room-file-v1';
const CHANNEL_PROTOCOL_STREAM = 'proxion-room-stream-v1';
const INLINE_BUFFER_BYTES = 65536;
const CANDIDATE_LIMIT = 32;
const encoder = new TextEncoder();
// Abort reasons that keep a resumable partial file and cursor. Cancellation,
// room closure and self removal discard both.
const RESUMABLE_ENDINGS = new Set(['interrupted', 'stopped', 'replaced']);

// Default streams land in OPFS under `<transferId>-<name>` (createDiskStreamSink).
async function defaultRemoveStoredFile(offer) {
    const dir = await globalThis.navigator?.storage?.getDirectory?.();
    if (!dir) return;
    await removeStreamFile(offer, { getRoot: async () => dir });
}

function defaultCheckStoredFile(offer, { encrypted = false } = {}) {
    return resolveStreamFileName(offer).then(name => checkStoredStreamFile(name, offer.file.size, { encrypted }));
}

async function defaultOpenStoredFile(offer) {
    const dir = await globalThis.navigator?.storage?.getDirectory?.();
    if (!dir) return null;
    return (await dir.getFileHandle(await resolveStreamFileName(offer, { getRoot: async () => dir }))).getFile();
}

export function createRoomDirectFiles({
    getSelf,
    getRoom,
    getLiveSigners,
    isBlocked = () => false,
    publishRoomOffer,
    sendPeerControl,
    commitInlineFile,
    openStreamSink,
    streamCursors = null,
    openStoredFile = defaultOpenStoredFile,
    removeStoredFile = defaultRemoveStoredFile,
    checkStoredFile = defaultCheckStoredFile,
    // Called once when a member answers this device's source query.
    onSourceAvailable = null,
    // True for a member device that advertised post-quantum file protection.
    pqPeer = () => false,
    shareMinutes = 30,
    onChange = () => {},
    PC = globalThis.RTCPeerConnection,
    rtcConfiguration,
    allowRelay = false,
    now = Date.now,
    uuid = () => crypto.randomUUID(),
}) {
    const offers = new Map(); // transferId -> { offer, source, streamManifest, serving }
    const senderPeers = new Map(); // sessionKey -> peerSession
    const downloaderPeers = new Map(); // transferId -> downloaderSession
    const alternateSources = new Map(); // transferId -> Map<principalTag, { principal, leaseUntil }>
    const revokedOffers = new Set(); // transferId
    const sourceQueries = new Map(); // transferId -> { until, answered }
    const shareTimers = new Map(); // transferId -> timeout
    const QUERY_INTERVAL = 120000;
    let stopped = false;

    const principalTag = p => `${p.webId}#${p.deviceId}`;
    const isStreamSource = v => v instanceof Blob || (!!v && typeof v.readSlice === 'function' && Number.isSafeInteger(v.size) && v.size >= 0);

    const notify = () => { try { onChange(); } catch { /* UI cannot alter custody. */ } };
    const sessionKey = (roomId, transferId, sessionId) => `${roomId}:${transferId}:${sessionId}`;

    function checkAuth({ offer, downloader, provider = null, revoked = false }) {
        if (stopped) return { allowed: false, reason: 'revoked' };
        const room = getRoom?.(offer.roomId);
        const effectiveOffer = provider && provider.webId !== offer.from.webId ? { ...offer, from: provider } : offer;
        return authorizeRoomDirectTransfer({
            room, offer: effectiveOffer, downloader, liveSigners: getLiveSigners, isBlocked, revoked, now: now(),
        });
    }

    // `stamp` lets a caller that derived times (a lease's end) use the same clock
    // reading; a later reading could fall after `leaseUntil` and fail validation.
    function makeControl(kind, data, stamp = now()) {
        const self = directFilePrincipal(getSelf?.());
        if (!self) throw Error('Room direct-file identity unavailable');
        const ttl = kind === 'room-source-lease' ? 60000
            : ['room-request', 'room-grant', 'room-refuse', 'room-signal', 'room-source-query'].includes(kind) ? 120000 : 7 * 86400000;
        const ctrl = roomDirectFileControl({
            v: 1, kind, eventId: uuid(), createdAt: stamp, expiresAt: stamp + ttl, from: self, ...data,
        }, { now: stamp });
        if (!ctrl) throw Error('Invalid room direct-file control: ' + kind);
        return ctrl;
    }

    function openPeerConnection(onCandidate, onDataChannel, onFailed, onRoute) {
        const config = buildDirectFileIceConfig(rtcConfiguration, { allowRelay, now: now() });
        const pc = new PC(config);
        let candidateCount = 0;
        pc.onicecandidate = ev => {
            if (!ev?.candidate) return;
            const json = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate;
            if (!isDirectFileCandidateAllowed(json, { allowRelay })) return;
            if (++candidateCount > CANDIDATE_LIMIT) { onFailed('unsupported'); return; }
            onCandidate({
                kind: 'candidate', candidate: json.candidate, sdpMid: json.sdpMid ?? '0',
                sdpMLineIndex: json.sdpMLineIndex ?? 0,
                ...(json.usernameFragment === undefined ? {} : { usernameFragment: json.usernameFragment }),
            });
        };
        if (onDataChannel) pc.ondatachannel = onDataChannel;
        const checkState = state => {
            if (state === 'failed') onFailed('connection_failed');
            else if ((state === 'connected' || state === 'completed') && typeof pc.getStats === 'function') {
                Promise.resolve().then(() => pc.getStats()).then(stats => onRoute(inspectSelectedRoute(stats))).catch(() => {});
            }
        };
        pc.onconnectionstatechange = () => checkState(pc.connectionState);
        pc.oniceconnectionstatechange = () => checkState(pc.iceConnectionState);
        return pc;
    }

    function waitBuffer(channel, needed, limit, live) {
        if (!live() || channel?.readyState !== 'open') return Promise.resolve(false);
        if ((channel.bufferedAmount || 0) + needed <= limit) return Promise.resolve(true);
        return new Promise(resolve => {
            const low = () => { if ((channel.bufferedAmount || 0) + needed <= limit) done(true); };
            const end = () => done(false);
            const done = ok => {
                channel.removeEventListener?.('bufferedamountlow', low);
                channel.removeEventListener?.('close', end);
                channel.removeEventListener?.('error', end);
                resolve(ok && live() && channel.readyState === 'open');
            };
            channel.addEventListener?.('bufferedamountlow', low);
            channel.addEventListener?.('close', end);
            channel.addEventListener?.('error', end);
            low();
        });
    }

    function closePc(pc, channel) {
        if (channel) { channel.onopen = channel.onmessage = channel.onclose = channel.onerror = null; try { channel.close(); } catch { /* Closed. */ } }
        if (pc) { pc.onicecandidate = pc.ondatachannel = pc.onconnectionstatechange = pc.oniceconnectionstatechange = null; try { pc.close(); } catch { /* Closed. */ } }
    }

    function startSenderSession({ offer, request, complete, fail }) {
        const key = sessionKey(offer.roomId, offer.transferId, request.sessionId);
        const held = offers.get(offer.transferId);
        if (!held?.source || held.serving === false) {
            const refuse = makeControl('room-refuse', {
                roomId: offer.roomId, transferId: offer.transferId, offerEventId: offer.eventId,
                requestEventId: request.eventId, sessionId: request.sessionId, to: request.from, reason: 'source_missing',
            });
            Promise.resolve(sendPeerControl(request.from, encodeRoomDirectFileControl(refuse, { now: now() }))).catch(() => {});
            queueMicrotask(fail);
            return { abort() {} };
        }

        let closed = false, pc = null, channel = null, remoteDescSet = false, route = 'unknown';
        const earlyCandidates = [], pendingLocalCandidates = [];
        let descSent = false;
        const selfProvider = directFilePrincipal(getSelf?.());
        const live = () => !stopped && !closed && held.serving !== false
            && checkAuth({ offer, downloader: request.from, provider: selfProvider }).allowed;

        const teardown = () => {
            if (closed) return;
            closed = true;
            senderPeers.delete(key);
            closePc(pc, channel);
            pc = null; channel = null;
            notify();
        };

        const sendSignal = sig => {
            if (!live()) return;
            const ctrl = makeControl('room-signal', {
                roomId: offer.roomId, transferId: offer.transferId, offerEventId: offer.eventId,
                sessionId: request.sessionId, to: request.from, signal: sig,
            });
            Promise.resolve(sendPeerControl(request.from, encodeRoomDirectFileControl(ctrl, { now: now() }))).catch(() => { teardown(); fail(); });
        };

        try {
            pc = openPeerConnection(
                cand => { if (!descSent) pendingLocalCandidates.push(cand); else sendSignal(cand); },
                ev => { try { ev.channel.close(); } catch { /* Sender opens channel. */ } teardown(); fail(); },
                () => { teardown(); fail(); },
                r => { if (live() && r !== 'unknown') { route = r; notify(); } },
            );
            const protocol = offer.mode === 'stream' ? CHANNEL_PROTOCOL_STREAM : CHANNEL_PROTOCOL_INLINE;
            const label = `${protocol}:${offer.roomId}:${offer.transferId}:${request.sessionId}`;
            const sealed = pqPeer(request.from);
            const raw = pc.createDataChannel(label, { ordered: true, protocol: pqProtocol(protocol, sealed) });
            channel = sealed ? wrapPqChannel(raw, { role: 'sender', binding: `${label}|${protocol}` }) : raw;
            channel.binaryType = 'arraybuffer';
            channel.bufferedAmountLowThreshold = (offer.mode === 'stream' ? DIRECT_STREAM_BUFFER_BYTES : INLINE_BUFFER_BYTES) / 2;

            channel.onopen = async () => {
                if (!live()) { teardown(); fail(); return; }
                try {
                    if (offer.mode === 'stream') {
                        const ok = await pumpDirectStream({
                            source: held.source, manifest: held.streamManifest,
                            transferId: offer.transferId, sessionId: request.sessionId, channel,
                            startBlock: request.startBlock, sendManifest: true,
                            maxMessageSize: pc?.sctp?.maxMessageSize || 65536,
                            bufferLimit: DIRECT_STREAM_BUFFER_BYTES, padFinalFrame: true, current: live,
                        });
                        if (!ok && live()) { teardown(); fail(); }
                    } else {
                        if (!await verifyDirectFile(held.source, offer.file, live)) { teardown(); fail(); return; }
                        for (let off = 0, idx = 0; off < held.source.size; off += DIRECT_CHUNK_BYTES, idx++) {
                            const slice = new Uint8Array(await held.source.slice(off, off + DIRECT_CHUNK_BYTES).arrayBuffer());
                            if (!live()) { teardown(); fail(); return; }
                            const frame = encodeDirectFileChunk(idx, slice);
                            if (!await waitBuffer(channel, frame.byteLength, INLINE_BUFFER_BYTES, live)) { teardown(); fail(); return; }
                            channel.send(frame);
                        }
                        const endFrame = encodeDirectFileEnd(offer, request.sessionId);
                        if (!await waitBuffer(channel, encoder.encode(endFrame).byteLength, INLINE_BUFFER_BYTES, live)) { teardown(); fail(); return; }
                        channel.send(endFrame);
                    }
                } catch { teardown(); fail(); }
            };
        } catch {
            teardown(); queueMicrotask(fail);
            return { abort: teardown };
        }

        const peerSession = {
            offer, request, get route() { return route; },
            abort: () => { teardown(); fail(); },
            async onSignal(sig) {
                if (!live() || !pc) return false;
                if (sig.kind === 'candidate') {
                    if (!isDirectFileCandidateAllowed(sig, { allowRelay })) return false;
                    const { kind: _k, ...cand } = sig;
                    if (!remoteDescSet) earlyCandidates.push(cand);
                    else await pc.addIceCandidate(cand);
                    return live();
                }
                if (sig.type !== 'answer' || !isDirectFileSdpAllowed(sig.sdp, { allowRelay })) { teardown(); fail(); return false; }
                await pc.setRemoteDescription({ type: 'answer', sdp: sig.sdp });
                remoteDescSet = true;
                for (const c of earlyCandidates.splice(0)) { if (!live()) return false; await pc.addIceCandidate(c); }
                return live();
            },
            onComplete(ctrl) {
                const expected = offer.mode === 'stream' ? offer.file.rootDigest : offer.file.digest;
                if (ctrl.integrityDigest === expected && ctrl.size === offer.file.size) {
                    teardown();
                    complete({ integrityDigest: ctrl.integrityDigest, size: ctrl.size });
                    return true;
                }
                return false;
            },
        };
        senderPeers.set(key, peerSession);

        (async () => {
            try {
                const grant = makeControl('room-grant', {
                    roomId: offer.roomId, transferId: offer.transferId, offerEventId: offer.eventId,
                    requestEventId: request.eventId, sessionId: request.sessionId, to: request.from, startBlock: request.startBlock,
                });
                await sendPeerControl(request.from, encodeRoomDirectFileControl(grant, { now: now() }));
                if (!live() || !pc) return;
                const sdpOffer = await pc.createOffer();
                if (!live() || !pc) return;
                await pc.setLocalDescription(sdpOffer);
                if (!live() || !pc) return;
                sendSignal({ kind: 'description', type: 'offer', sdp: sdpOffer.sdp });
                descSent = true;
                for (const c of pendingLocalCandidates.splice(0)) sendSignal(c);
            } catch { teardown(); fail(); }
        })();

        return { abort: peerSession.abort };
    }

    const scheduler = createRoomFanoutScheduler({
        getSelf,
        authorize: ({ offer, downloader, revoked }) => checkAuth({
            offer, downloader, provider: directFilePrincipal(getSelf?.()), revoked,
        }),
        startSession: startSenderSession,
    });

    async function offerFile(roomId, blob, metadata = {}) {
        const self = directFilePrincipal(getSelf?.());
        const room = getRoom?.(roomId);
        if (stopped || !self || !room || room.verified !== true || room.closed === true) return { ok: false, reason: 'not_member' };
        const members = new Set([room.owner, ...(room.members || [])].filter(Boolean));
        if (!members.has(self.webId)) return { ok: false, reason: 'not_member' };
        if (!isStreamSource(blob)) return { ok: false, reason: 'file_invalid' };
        if (blob.size <= DIRECT_FILE_BYTES && !(blob instanceof Blob)) return { ok: false, reason: 'file_invalid' };
        if (blob.size > DIRECT_STREAM_MAX_BYTES) return { ok: false, reason: 'file_too_large' };

        const isStream = blob.size > DIRECT_FILE_BYTES;
        let file = null, streamManifest = null;
        if (isStream) {
            streamManifest = await hashFileStream(blob);
            file = directStreamManifest({
                name: sanitizeFilename(metadata.name || 'file'), mime: metadata.mime || blob.type,
                size: blob.size, blockSize: streamManifest.blockSize, blockCount: streamManifest.blockCount,
                rootDigest: streamManifest.rootDigest, kind: 'file', spoiler: metadata.spoiler === true,
            });
        } else {
            const bytes = await blob.arrayBuffer();
            const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
            file = directFileManifest({
                name: sanitizeFilename(metadata.name || 'file'), mime: metadata.mime || blob.type,
                size: blob.size, digest, kind: metadata.kind || 'file', spoiler: metadata.spoiler === true,
                ...(metadata.kind === 'voice' ? { durationMs: metadata.durationMs } : {}),
            });
        }
        if (!file) return { ok: false, reason: 'file_invalid' };

        const transferId = uuid();
        const saltBytes = crypto.getRandomValues(new Uint8Array(32));
        const offerSalt = [...saltBytes].map(b => b.toString(16).padStart(2, '0')).join('');
        const rawDigest = isStream ? file.rootDigest : file.digest;
        const offerCommitment = await offerDigestCommitment(rawDigest, offerSalt);
        const offer = makeControl('room-offer', {
            roomId, transferId, mode: isStream ? 'stream' : 'inline', file,
            paddedSize: padOfferSize(file.size), offerSalt, offerCommitment,
        });
        offers.set(transferId, { offer, source: blob, streamManifest, serving: true });
        const published = await publishRoomOffer(roomId, encodeRoomDirectFileControl(offer, { now: now() }));
        if (!published) { offers.delete(transferId); return { ok: false, reason: 'metadata_unconfirmed' }; }
        notify();
        return { ok: true, transferId, offer };
    }

    async function readSource(transferId, isCurrent = () => true) {
        const held = offers.get(transferId);
        const self = directFilePrincipal(getSelf?.());
        if (stopped || !held?.offer || !held.source || !self || revokedOffers.has(transferId)) return null;
        const room = getRoom?.(held.offer.roomId);
        const members = new Set([room?.owner, ...(room?.members || [])].filter(Boolean));
        if (!room?.verified || room.closed || !members.has(self.webId)) return null;
        if (held.offer.mode === 'stream') {
            if (!isStreamSource(held.source) || held.source.size !== held.offer.file.size) return null;
            const hashed = await hashFileStream(held.source, { blockSize: held.offer.file.blockSize });
            if (!isCurrent() || stopped || hashed.rootDigest !== held.offer.file.rootDigest) return null;
            return {
                blob: held.source,
                mode: 'stream',
                digest: held.offer.file.rootDigest,
                file: { ...held.offer.file },
                current: () => !stopped && !revokedOffers.has(transferId) && isCurrent(),
            };
        }
        if (!(held.source instanceof Blob) || !await verifyDirectFile(held.source, held.offer.file, () => !stopped && isCurrent())) {
            return null;
        }
        return {
            blob: held.source,
            mode: 'inline',
            digest: held.offer.file.digest,
            file: { ...held.offer.file },
            current: () => !stopped && !revokedOffers.has(transferId) && isCurrent(),
        };
    }

    function eligibleSources(transferId) {
        const held = offers.get(transferId);
        const self = directFilePrincipal(getSelf?.());
        if (!held?.offer || revokedOffers.has(transferId)) return [];
        const offer = held.offer;
        const stamp = now();
        const out = [offer.from];
        const leases = alternateSources.get(transferId);
        if (leases) {
            for (const [tag, entry] of leases) {
                if (entry.leaseUntil <= stamp) { leases.delete(tag); continue; }
                if (self && sameFilePrincipal(entry.principal, self)) continue;
                const verdict = checkAuth({ offer, downloader: self || offer.from, provider: entry.principal });
                if (verdict.allowed || (self && entry.principal.webId !== self.webId)) {
                    out.push(entry.principal);
                }
            }
        }
        return out;
    }

    async function enableSourceServing(transferId, source, { broadcast = null } = {}) {
        const held = offers.get(transferId);
        const self = directFilePrincipal(getSelf?.());
        if (stopped || !held?.offer || !self || revokedOffers.has(transferId)) {
            return { ok: false, reason: 'unavailable' };
        }
        const room = getRoom?.(held.offer.roomId);
        const members = new Set([room?.owner, ...(room?.members || [])].filter(Boolean));
        if (!room?.verified || room.closed || !members.has(self.webId)) {
            return { ok: false, reason: 'not_member' };
        }
        if (held.offer.mode === 'stream') {
            if (!isStreamSource(source) || source.size !== held.offer.file.size) {
                return { ok: false, reason: 'source_changed' };
            }
            const hashed = await hashFileStream(source, { blockSize: held.offer.file.blockSize });
            if (hashed.rootDigest !== held.offer.file.rootDigest) return { ok: false, reason: 'source_changed' };
            held.source = source;
            held.streamManifest = hashed;
        } else {
            if (!(source instanceof Blob) || !await verifyDirectFile(source, held.offer.file, () => !stopped)) {
                return { ok: false, reason: 'source_changed' };
            }
            held.source = source;
        }
        held.serving = true;
        const stamp = now();
        const lease = makeControl('room-source-lease', {
            roomId: held.offer.roomId,
            transferId,
            offerEventId: held.offer.eventId,
            available: true,
            leaseUntil: stamp + 60000,
        }, stamp);
        const encoded = encodeRoomDirectFileControl(lease, { now: stamp });
        if (typeof broadcast === 'function') await broadcast(encoded, lease);
        notify();
        return { ok: true, lease, encoded };
    }

    async function disableSourceServing(transferId, { broadcast = null } = {}) {
        const held = offers.get(transferId);
        const self = directFilePrincipal(getSelf?.());
        if (!held?.offer || !self) return { ok: false, reason: 'unavailable' };
        held.serving = false;
        if (!sameFilePrincipal(held.offer.from, self)) {
            held.source = null;
            held.streamManifest = null;
        }
        for (const peer of [...senderPeers.values()]) {
            if (peer.offer.transferId === transferId) peer.abort();
        }
        const stamp = now();
        const lease = makeControl('room-source-lease', {
            roomId: held.offer.roomId,
            transferId,
            offerEventId: held.offer.eventId,
            available: false,
            leaseUntil: stamp,
        }, stamp);
        const encoded = encodeRoomDirectFileControl(lease, { now: stamp });
        if (typeof broadcast === 'function') await broadcast(encoded, lease);
        notify();
        return { ok: true, lease, encoded };
    }

    // Forget stored stream progress for an offer this device downloads.
    // Completed cursors are this device's "saved" markers and survive
    // revocation or leaving the room; unfinished ones are dropped.
    function dropCursor(offer, { keepCompleted = true } = {}) {
        const self = directFilePrincipal(getSelf?.());
        if (!streamCursors || !self || offer?.mode !== 'stream' || sameFilePrincipal(offer.from, self)) return Promise.resolve();
        return Promise.resolve().then(async () => {
            if (keepCompleted) {
                const row = await streamCursors.load({ offer, self }).catch(() => null);
                if (row?.completed) return;
            }
            await streamCursors.drop({ offer, self });
            const held = offers.get(offer.transferId);
            if (held && (!keepCompleted || !held.stored?.completed)) { held.stored = null; notify(); }
        }).catch(() => {});
    }

    // Reflect a stored cursor (saved or partially downloaded) on a known offer.
    async function syncStored(held) {
        const self = directFilePrincipal(getSelf?.());
        const offer = held?.offer;
        if (!streamCursors || !self || offer?.mode !== 'stream' || sameFilePrincipal(offer.from, self)) return;
        let row = null;
        try { row = await streamCursors.load({ offer, self }); } catch { row = null; }
        if (offers.get(offer.transferId) !== held) return;
        // A saved marker is only as good as the file behind it: the browser
        // may have cleared it, or another tab removed it.
        if (row?.completed && !await storedCopyPresent(offer, self, row)) row = null;
        if (offers.get(offer.transferId) !== held) return;
        held.stored = row?.completed ? { completed: true, bytes: offer.file.size }
            : row?.nextBlock > 0 ? { completed: false, bytes: row.bytes } : null;
        notify();
    }

    // Checks a completed download's saved file. A missing or wrong-sized file
    // loses its marker (and a damaged file is removed) so the row offers a
    // fresh download instead of a Save that cannot work.
    async function storedCopyPresent(offer, self, row) {
        let state;
        try { state = await checkStoredFile(offer, { encrypted: !!row?.fileKey }); } catch { return true; /* OPFS unusable now: keep the marker. */ }
        if (state === 'present') return true;
        try {
            if (state === 'damaged') await removeStoredFile(offer);
            await streamCursors.drop({ offer, self });
        } catch { /* Retried on the next check. */ }
        return false;
    }

    // Resolve where a stream download starts: an explicit block, or the stored
    // cursor clipped to the prefix that verifies on disk.
    async function prepareStreamResume(offer, self, sessionId, requested) {
        let cursor = null;
        if (streamCursors) {
            try { cursor = await streamCursors.load({ offer, self }); } catch { cursor = null; }
            // A fresh download replaces a completion marker or an unusable cursor.
            if (cursor?.completed || (cursor && cursor.nextBlock > 0 && !cursor.blockDigests)) {
                await streamCursors.drop({ offer, self }).catch(() => {});
                cursor = null;
                const held = offers.get(offer.transferId);
                if (held) held.stored = null;
            }
        }
        const explicit = Number.isSafeInteger(requested);
        const target = explicit ? requested : (cursor?.nextBlock || 0);
        const fileKey = cursor?.fileKey || (streamCursors?.isSealed?.() ? crypto.getRandomValues(new Uint8Array(32)) : null);
        let sink;
        try {
            sink = await (openStreamSink
                ? openStreamSink({ offer, sessionId, startBlock: target, startOffset: target * offer.file.blockSize, cursor })
                : createDiskStreamSink({ fileName: await resolveStreamFileName(offer), startOffset: target * offer.file.blockSize, expectedSize: offer.file.size, fileKey, fileId: offer.transferId }));
        } catch (err) {
            return { ok: false, reason: err?.code || 'storage_failed' };
        }
        const startBlock = explicit ? target : await resumeStreamStart({ sink, cursor, file: offer.file });
        let tracked = false;
        if (streamCursors) {
            // Every stored stream file needs a cursor row: it marks the file as
            // ours for resume, the saved marker and the orphan sweep.
            try {
                if (cursor && !explicit) {
                    await streamCursors.resume({ offer, self, sessionId, nextBlock: startBlock });
                } else {
                    if (cursor) await streamCursors.drop({ offer, self });
                    await streamCursors.begin({ offer, self, sessionId, sinkMode: sink?.isOpfs ? 'opfs' : 'handle', fileName: offer.file.name, fileKey: sink?.fileKey || fileKey || null });
                }
                tracked = true;
            } catch (error) {
                await settleStreamSink(sink, { keep: true });
                return { ok: false, reason: error?.code === 'checkpoint_full' ? 'checkpoint_full' : 'checkpoint_failed' };
            }
        }
        return {
            ok: true, sink, startBlock, tracked,
            initialDigests: startBlock > 0 && cursor && !explicit ? cursor.blockDigests : null,
        };
    }

    // The user's file-transfer route applies to every new connection.
    function setRoute(next = {}) { rtcConfiguration = next.rtcConfiguration; allowRelay = next.allowRelay === true; }

    async function requestDownload(offerInput, { startBlock: requestedBlock, attempt = 1, sourcePrincipal = null } = {}) {
        try { buildDirectFileIceConfig(rtcConfiguration, { allowRelay, now: now() }); } catch (error) {
            return { ok: false, reason: error?.message === 'File relay unavailable' ? 'relay_required' : 'unsupported' };
        }
        const offer = typeof offerInput === 'string' ? decodeRoomDirectFileControl(offerInput, { now: now() }) : roomDirectFileControl(offerInput, { now: now() });
        const self = directFilePrincipal(getSelf?.());
        if (!offer || offer.kind !== 'room-offer' || !self) return { ok: false, reason: 'unsupported' };
        const provider = sourcePrincipal ? directFilePrincipal(sourcePrincipal) : offer.from;
        if (!provider) return { ok: false, reason: 'unsupported' };
        if (!sameFilePrincipal(provider, offer.from)) {
            const leases = alternateSources.get(offer.transferId);
            const leaseEntry = leases?.get(principalTag(provider));
            if (!leaseEntry || leaseEntry.leaseUntil <= now()) return { ok: false, reason: 'source_missing' };
        }
        const baseVerdict = checkAuth({ offer, downloader: self });
        if (!baseVerdict.allowed) return { ok: false, reason: baseVerdict.reason };
        const providerVerdict = checkAuth({ offer, downloader: self, provider });
        if (!providerVerdict.allowed) return { ok: false, reason: providerVerdict.reason };

        const existing = downloaderPeers.get(offer.transferId);
        if (existing && !existing.finished) await existing.abort('replaced');

        const sessionId = uuid();
        let closed = false, finished = false, pc = null, channel = null, remoteDescSet = false, route = 'unknown', bytes = 0, phase = 'requesting';
        const earlyCandidates = [], pendingLocalCandidates = [];
        let descSent = false, streamSink = null, startBlock = Number.isSafeInteger(requestedBlock) ? requestedBlock : 0;
        let initialDigests = null, cursorTracked = false, sinkSettled = null, quantumSafe = false;
        const live = () => !stopped && !closed && !finished
            && checkAuth({ offer, downloader: self }).allowed
            && checkAuth({ offer, downloader: self, provider }).allowed;

        if (offer.mode === 'stream') {
            const prepared = await prepareStreamResume(offer, self, sessionId, requestedBlock);
            if (!prepared.ok) return prepared;
            ({ sink: streamSink, startBlock, initialDigests, tracked: cursorTracked } = prepared);
            bytes = startBlock * offer.file.blockSize;
        }

        // Keep (suspend) or discard (abort) the partial file and its cursor.
        const settleSink = keep => {
            if (!streamSink || sinkSettled) return sinkSettled;
            sinkSettled = (async () => {
                const result = await settleStreamSink(streamSink, { keep: keep && cursorTracked });
                if (result === 'discarded' && cursorTracked) await streamCursors.drop({ offer, self }).catch(() => {});
                const held = offers.get(offer.transferId);
                if (held) held.stored = result === 'kept' && bytes > 0 ? { completed: false, bytes } : null;
            })();
            return sinkSettled;
        };

        // keep: transport loss or a declined source leaves the verified prefix
        // reusable; integrity and protocol failures discard it.
        const teardown = async (abortSink = false, keep = false) => {
            if (closed) return sinkSettled;
            closed = true;
            closePc(pc, channel);
            pc = null; channel = null;
            if (abortSink) await settleSink(keep);
            notify();
        };

        const sendSignal = sig => {
            if (!live()) return;
            const ctrl = makeControl('room-signal', {
                roomId: offer.roomId, transferId: offer.transferId, offerEventId: offer.eventId,
                sessionId, to: provider, signal: sig,
            });
            Promise.resolve(sendPeerControl(provider, encodeRoomDirectFileControl(ctrl, { now: now() }))).catch(() => { phase = 'failed'; teardown(true, true); });
        };

        pc = openPeerConnection(
            cand => { if (!descSent) pendingLocalCandidates.push(cand); else sendSignal(cand); },
            ev => {
                const incoming = ev.channel;
                const expectedProtocol = offer.mode === 'stream' ? CHANNEL_PROTOCOL_STREAM : CHANNEL_PROTOCOL_INLINE;
                const expectedLabel = `${expectedProtocol}:${offer.roomId}:${offer.transferId}:${sessionId}`;
                // Sealed channels are always accepted; unsealed ones only from a
                // member that never advertised post-quantum protection.
                const sealed = incoming.protocol === expectedProtocol + PQ_PROTOCOL_SUFFIX;
                if (!live() || channel || !(sealed || incoming.protocol === expectedProtocol && !pqPeer(provider))
                    || incoming.label !== expectedLabel || incoming.ordered !== true) {
                    try { incoming.close(); } catch { /* Closed. */ }
                    phase = 'failed'; teardown(true); return;
                }
                const target = sealed ? wrapPqChannel(incoming, { role: 'recipient', binding: `${expectedLabel}|${expectedProtocol}` }) : incoming;
                quantumSafe = sealed;
                channel = target; channel.binaryType = 'arraybuffer';
                if (offer.mode === 'stream') {
                    const consumer = createDirectStreamConsumer({
                        offer, sessionId, sink: streamSink, startBlock, current: live,
                        cursorStore: cursorTracked ? streamCursors : null, self, initialDigests,
                        afterBlock: cursorTracked ? createStreamCheckpointer({ sink: streamSink, file: offer.file, startBlock }) : null,
                        onProgress: info => { phase = 'transferring'; bytes = info.bytes; notify(); },
                        onComplete: async () => {
                            if (!live()) return;
                            finished = true; bytes = offer.file.size; phase = 'saved';
                            const held = offers.get(offer.transferId);
                            if (held) held.stored = { completed: true, bytes: offer.file.size };
                            await teardown(false);
                            const receipt = makeControl('room-complete', {
                                roomId: offer.roomId, transferId: offer.transferId, offerEventId: offer.eventId,
                                sessionId, to: provider, size: offer.file.size, integrityDigest: offer.file.rootDigest,
                            });
                            await Promise.resolve(sendPeerControl(provider, encodeRoomDirectFileControl(receipt, { now: now() }))).catch(() => {});
                            notify();
                        },
                        onError: () => { phase = 'failed'; teardown(true); },
                    });
                    channel.onmessage = msgEv => {
                        const val = msgEv.data;
                        const sz = typeof val === 'string' ? encoder.encode(val).byteLength : val instanceof ArrayBuffer ? val.byteLength : Infinity;
                        if (sz > (typeof val === 'string' ? 512 : DIRECT_STREAM_FRAME_HEADER + DIRECT_STREAM_MAX_PAYLOAD)) {
                            phase = 'failed'; teardown(true); return;
                        }
                        consumer.push(typeof val === 'string' ? val : val.slice(0));
                    };
                } else {
                    const assembler = createDirectFileAssembler(offer, sessionId);
                    let chain = Promise.resolve();
                    channel.onmessage = msgEv => {
                        const val = msgEv.data;
                        const sz = typeof val === 'string' ? encoder.encode(val).byteLength : val instanceof ArrayBuffer ? val.byteLength : Infinity;
                        if (sz > (typeof val === 'string' ? 512 : DIRECT_FRAME_BYTES)) { phase = 'failed'; teardown(true); return; }
                        const copy = typeof val === 'string' ? val : val.slice(0);
                        chain = chain.then(async () => {
                            if (!live()) return;
                            const step = assembler.push(copy);
                            phase = 'transferring'; bytes = step.bytes; notify();
                            if (step.blob) {
                                if (!await verifyDirectFile(step.blob, offer.file, live)) { phase = 'failed'; await teardown(true); return; }
                                if (commitInlineFile && !await commitInlineFile({ offer, blob: step.blob, sessionId })) { phase = 'failed'; await teardown(true); return; }
                                finished = true; bytes = offer.file.size; phase = 'saved';
                                await teardown(false);
                                const receipt = makeControl('room-complete', {
                                    roomId: offer.roomId, transferId: offer.transferId, offerEventId: offer.eventId,
                                    sessionId, to: provider, size: offer.file.size, integrityDigest: offer.file.digest,
                                });
                                await Promise.resolve(sendPeerControl(provider, encodeRoomDirectFileControl(receipt, { now: now() }))).catch(() => {});
                                notify();
                            }
                        }).catch(() => { phase = 'failed'; teardown(true); });
                    };
                }
            },
            () => { phase = 'failed'; teardown(true, true); },
            r => { if (live() && r !== 'unknown') { route = r; notify(); } },
        );

        const dl = {
            offer, provider, sessionId,
            get finished() { return finished; },
            snapshot: () => ({ transferId: offer.transferId, roomId: offer.roomId, sessionId, phase, bytes, size: offer.file.size, route, quantumSafe }),
            abort: async reason => {
                if (finished) return;
                const keep = RESUMABLE_ENDINGS.has(reason);
                if (!closed) phase = reason === 'cancelled' ? 'cancelled' : 'interrupted';
                await teardown(true, keep);
                if (!keep && cursorTracked) await dropCursor(offer);
            },
            async onGrant(ctrl) {
                if (ctrl.sessionId !== sessionId) return false;
                phase = 'connecting'; notify(); return true;
            },
            onRefuse(ctrl) {
                if (ctrl.sessionId !== sessionId) return false;
                phase = 'declined'; teardown(true, true); return true;
            },
            async onSignal(sig) {
                if (!live() || !pc) return false;
                if (sig.kind === 'candidate') {
                    if (!isDirectFileCandidateAllowed(sig, { allowRelay })) return false;
                    const { kind: _k, ...cand } = sig;
                    if (!remoteDescSet) earlyCandidates.push(cand);
                    else await pc.addIceCandidate(cand);
                    return live();
                }
                if (sig.type !== 'offer' || !isDirectFileSdpAllowed(sig.sdp, { allowRelay })) { phase = 'failed'; teardown(true); return false; }
                // The connection can be torn down during any await (a refused channel).
                const conn = pc, same = () => live() && pc === conn;
                await conn.setRemoteDescription({ type: 'offer', sdp: sig.sdp });
                if (!same()) return false;
                remoteDescSet = true;
                for (const c of earlyCandidates.splice(0)) { if (!same()) return false; await conn.addIceCandidate(c); }
                if (!same()) return false;
                const answer = await conn.createAnswer();
                if (!same()) return false;
                await conn.setLocalDescription(answer);
                if (!same()) return false;
                sendSignal({ kind: 'description', type: 'answer', sdp: answer.sdp });
                descSent = true;
                for (const c of pendingLocalCandidates.splice(0)) sendSignal(c);
                return live();
            },
        };
        downloaderPeers.set(offer.transferId, dl);

        const reqCtrl = makeControl('room-request', {
            roomId: offer.roomId, transferId: offer.transferId, offerEventId: offer.eventId,
            sessionId, to: provider, startBlock, attempt,
        });
        await sendPeerControl(provider, encodeRoomDirectFileControl(reqCtrl, { now: now() }));
        notify();
        return { ok: true, sessionId };
    }

    async function receiveControl(rawText, authenticatedFrom) {
        if (stopped) return false;
        const ctrl = typeof rawText === 'string' ? decodeRoomDirectFileControl(rawText, { now: now() }) : roomDirectFileControl(rawText, { now: now() });
        const self = directFilePrincipal(getSelf?.());
        if (!ctrl || !self || !sameFilePrincipal(ctrl.from, authenticatedFrom)) return false;

        if (ctrl.kind === 'room-offer') {
            const verdict = checkAuth({ offer: ctrl, downloader: self });
            if (!verdict.allowed && ctrl.from.webId !== self.webId) return false;
            if (!offers.has(ctrl.transferId)) {
                const held = { offer: ctrl, source: null, streamManifest: null, serving: false, stored: null };
                offers.set(ctrl.transferId, held);
                syncStored(held);
            }
            notify();
            return true;
        }
        if (ctrl.kind === 'room-source-lease') {
            const known = offers.get(ctrl.transferId)?.offer;
            if (!known || known.roomId !== ctrl.roomId || known.eventId !== ctrl.offerEventId) return false;
            const verdict = checkAuth({ offer: known, downloader: self, provider: ctrl.from });
            if (!verdict.allowed && ctrl.from.webId !== self.webId) return false;
            const map = alternateSources.get(ctrl.transferId) || new Map();
            const tag = principalTag(ctrl.from);
            if (!ctrl.available || ctrl.leaseUntil <= now()) {
                map.delete(tag);
            } else {
                map.set(tag, { principal: ctrl.from, leaseUntil: ctrl.leaseUntil });
            }
            alternateSources.set(ctrl.transferId, map);
            const query = sourceQueries.get(ctrl.transferId);
            if (ctrl.available && ctrl.leaseUntil > now() && query && query.until > now() && !query.answered
                && ctrl.from.webId !== self.webId && !offers.get(ctrl.transferId)?.stored?.completed) {
                query.answered = true;
                const dl = downloaderPeers.get(ctrl.transferId);
                if (!dl || dl.finished || sameFilePrincipal(dl.provider, known.from)) {
                    Promise.resolve(onSourceAvailable
                        ? onSourceAvailable(known, ctrl.from)
                        : requestDownload(known, { sourcePrincipal: ctrl.from })).catch(() => {});
                }
            }
            notify();
            return true;
        }
        if (ctrl.kind === 'room-revoke') {
            const known = offers.get(ctrl.transferId)?.offer;
            const room = getRoom?.(ctrl.roomId);
            if (!known || (ctrl.from.webId !== known.from.webId && ctrl.from.webId !== room?.owner)) return false;
            revokedOffers.add(ctrl.transferId);
            alternateSources.delete(ctrl.transferId);
            scheduler.revokeTransfer(ctrl.transferId);
            const dl = downloaderPeers.get(ctrl.transferId);
            if (dl && !dl.finished) await dl.abort('cancelled');
            else await dropCursor(known);
            notify();
            return true;
        }
        if (!sameFilePrincipal(ctrl.to, self)) return false;

        if (ctrl.kind === 'room-source-query') {
            const held = offers.get(ctrl.transferId);
            // Silence unless this device chose to share this exact offer and the
            // asker may download it from us.
            if (!held?.offer || held.offer.eventId !== ctrl.offerEventId || held.offer.roomId !== ctrl.roomId || !sharingCopy(held)) return true;
            if (isBlocked(ctrl.from.webId) || !checkAuth({ offer: held.offer, downloader: ctrl.from, provider: self }).allowed) return true;
            const stamp = now();
            const lease = makeControl('room-source-lease', {
                roomId: held.offer.roomId, transferId: ctrl.transferId, offerEventId: held.offer.eventId,
                available: true, leaseUntil: Math.min(stamp + 60000, held.shareUntil),
            }, stamp);
            await Promise.resolve(sendPeerControl(ctrl.from, encodeRoomDirectFileControl(lease, { now: stamp }))).catch(() => {});
            return true;
        }

        if (ctrl.kind === 'room-request') {
            const held = offers.get(ctrl.transferId);
            if (!held?.offer) return false;
            const res = scheduler.enqueue({ offer: held.offer, request: ctrl });
            if (!res.accepted) {
                const refuse = makeControl('room-refuse', {
                    roomId: ctrl.roomId, transferId: ctrl.transferId, offerEventId: ctrl.offerEventId,
                    requestEventId: ctrl.eventId, sessionId: ctrl.sessionId, to: ctrl.from, reason: res.reason || 'not_member',
                });
                await Promise.resolve(sendPeerControl(ctrl.from, encodeRoomDirectFileControl(refuse, { now: now() }))).catch(() => {});
            }
            return true;
        }
        const key = sessionKey(ctrl.roomId, ctrl.transferId, ctrl.sessionId);
        if (ctrl.kind === 'room-complete') {
            const peer = senderPeers.get(key);
            return peer ? peer.onComplete(ctrl) : false;
        }
        if (ctrl.kind === 'room-grant') return !!(await downloaderPeers.get(ctrl.transferId)?.onGrant(ctrl));
        if (ctrl.kind === 'room-refuse') return !!downloaderPeers.get(ctrl.transferId)?.onRefuse(ctrl);
        if (ctrl.kind === 'room-signal') {
            const senderSession = senderPeers.get(key);
            if (senderSession) return senderSession.onSignal(ctrl.signal);
            const dlSession = downloaderPeers.get(ctrl.transferId);
            if (dlSession && dlSession.sessionId === ctrl.sessionId) return dlSession.onSignal(ctrl.signal);
        }
        return false;
    }

    function revokeMember(roomId, webId) {
        scheduler.revokeMember(roomId, webId);
        for (const [transferId, held] of offers) {
            if (held.offer.roomId !== roomId) continue;
            const map = alternateSources.get(transferId);
            if (map) {
                for (const [tag, entry] of map) if (entry.principal.webId === webId) map.delete(tag);
            }
        }
        const self = getSelf?.();
        if (self?.webId === webId) {
            stopSharingInRoom(roomId);
            for (const dl of downloaderPeers.values()) {
                if (dl.offer.roomId === roomId && !dl.finished) dl.abort('removed');
            }
            for (const held of offers.values()) if (held.offer.roomId === roomId) dropCursor(held.offer);
        } else {
            for (const dl of downloaderPeers.values()) {
                if (dl.offer.roomId === roomId && dl.provider?.webId === webId && !dl.finished) dl.abort('interrupted');
            }
        }
    }

    function closeRoom(roomId) {
        stopSharingInRoom(roomId);
        scheduler.closeRoom(roomId);
        for (const [transferId, held] of offers) {
            if (held.offer.roomId === roomId) alternateSources.delete(transferId);
        }
        for (const dl of downloaderPeers.values()) {
            if (dl.offer.roomId === roomId && !dl.finished) dl.abort('room_closed');
        }
        for (const held of offers.values()) if (held.offer.roomId === roomId) dropCursor(held.offer);
    }

    function stop() {
        for (const timer of shareTimers.values()) clearTimeout(timer);
        shareTimers.clear(); sourceQueries.clear();
        stopped = true;
        for (const peer of [...senderPeers.values()]) peer.abort();
        for (const dl of [...downloaderPeers.values()]) if (!dl.finished) dl.abort('stopped');
        senderPeers.clear(); downloaderPeers.clear(); offers.clear(); alternateSources.clear(); revokedOffers.clear();
    }

    // After a reload, the sender points the offer at its original bytes again.
    async function reattachSource(transferId, source) {
        const held = offers.get(transferId);
        const self = directFilePrincipal(getSelf?.());
        if (!held?.offer || !self || !sameFilePrincipal(held.offer.from, self)) return { ok: false, reason: 'unavailable' };
        if (held.source) return { ok: true };
        const res = await enableSourceServing(transferId, source);
        return res.ok ? { ok: true } : res;
    }

    // Stop one download and forget its progress; other downloads are untouched.
    async function cancelDownload(transferId) {
        const held = offers.get(transferId);
        if (!held?.offer) return { ok: false, reason: 'unavailable' };
        const dl = downloaderPeers.get(transferId);
        if (dl && !dl.finished) await dl.abort('cancelled');
        else await dropCursor(held.offer);
        notify();
        return { ok: true };
    }

    // The saved copy of a completed stream download, checked against the offer size.
    async function readReceived(transferId, { lazy = false } = {}) {
        const held = offers.get(transferId);
        if (!held?.offer || held.offer.mode !== 'stream' || !held.stored?.completed) return null;
        const self = directFilePrincipal(getSelf?.());
        let row = null;
        try { row = self && await streamCursors?.load({ offer: held.offer, self }); } catch { return null; /* Locked: keep the file. */ }
        try {
            const file = await (lazy ? openStoredStream : readStoredStream)(await openStoredFile(held.offer), { fileKey: row?.fileKey,
                fileId: transferId, size: held.offer.file.size, type: held.offer.file.mime });
            if (file) return file;
        } catch { /* Checked below. */ }
        if (self && streamCursors && !await storedCopyPresent(held.offer, self, row) && offers.get(transferId) === held) {
            held.stored = null;
            notify();
        }
        return null;
    }

    // Delete this device's saved copy of a completed stream and its marker.
    async function removeReceived(transferId) {
        const held = offers.get(transferId);
        const self = directFilePrincipal(getSelf?.());
        if (!held?.offer || !self || held.offer.mode !== 'stream' || !held.stored?.completed) return { ok: false, reason: 'unavailable' };
        try {
            await removeStoredFile(held.offer);
            if (streamCursors) await streamCursors.drop({ offer: held.offer, self });
        } catch { return { ok: false, reason: 'storage_failed' }; }
        held.stored = null;
        notify();
        return { ok: true };
    }

    function cancelOffer(transferId) {
        revokedOffers.add(transferId);
        const res = scheduler.revokeTransfer(transferId);
        notify();
        return res;
    }

    const sharingCopy = held => Boolean(held?.serving && held.shareUntil > now());

    // A member who downloaded a file offers to serve it to other members for a
    // limited time. Nothing is announced: the copy is only revealed in answer
    // to a member's source query.
    async function shareCopy(transferId, source) {
        const held = offers.get(transferId);
        const self = directFilePrincipal(getSelf?.());
        if (!held?.offer || !self || sameFilePrincipal(held.offer.from, self) || held.offer.from.webId === self.webId) return { ok: false, reason: 'unavailable' };
        const res = await enableSourceServing(transferId, source);
        if (!res.ok) return { ok: false, reason: res.reason };
        held.shareUntil = now() + shareMinutes * 60000;
        clearTimeout(shareTimers.get(transferId));
        shareTimers.set(transferId, setTimeout(() => { stopSharing(transferId); }, shareMinutes * 60000));
        notify();
        return { ok: true, until: held.shareUntil };
    }

    async function stopSharing(transferId) {
        const held = offers.get(transferId);
        clearTimeout(shareTimers.get(transferId));
        shareTimers.delete(transferId);
        if (!held?.offer) return { ok: false, reason: 'unavailable' };
        held.shareUntil = 0;
        const self = directFilePrincipal(getSelf?.());
        if (self && sameFilePrincipal(held.offer.from, self)) { notify(); return { ok: true }; }
        await disableSourceServing(transferId);
        return { ok: true };
    }

    function stopSharingInRoom(roomId) {
        for (const [transferId, held] of offers) if (held.offer.roomId === roomId && held.shareUntil) stopSharing(transferId);
    }

    // Ask the other members, privately and once per two minutes, whether one
    // of them shares a copy. Blocked members are never asked.
    async function findSources(transferId) {
        const held = offers.get(transferId);
        const self = directFilePrincipal(getSelf?.());
        if (stopped || !held?.offer || !self || held.offer.from.webId === self.webId || revokedOffers.has(transferId)) return { ok: false, reason: 'unavailable' };
        if (held.stored?.completed || downloaderPeers.get(transferId)?.snapshot().phase === 'saved') return { ok: false, reason: 'unavailable' };
        const base = checkAuth({ offer: held.offer, downloader: self });
        if (!base.allowed && base.reason !== 'not_member') return { ok: false, reason: base.reason };
        const room = getRoom?.(held.offer.roomId);
        if (!room?.verified || room.closed) return { ok: false, reason: 'room_closed' };
        const previous = sourceQueries.get(transferId);
        if (previous && previous.until > now()) return { ok: false, reason: 'find_source_wait' };
        const members = [...new Set([room.owner, ...(room.members || [])].filter(Boolean))]
            .filter(webId => webId !== self.webId && webId !== held.offer.from.webId && !isBlocked(webId));
        sourceQueries.set(transferId, { until: now() + QUERY_INTERVAL, answered: false });
        let asked = 0;
        for (const webId of members) {
            for (const deviceId of liveSignerDevices(getLiveSigners, webId)) {
                const to = directFilePrincipal({ webId, deviceId });
                if (!to) continue;
                const query = makeControl('room-source-query', { roomId: held.offer.roomId, transferId, offerEventId: held.offer.eventId, to });
                try { await sendPeerControl(to, encodeRoomDirectFileControl(query, { now: now() })); asked++; } catch { /* Unreachable member. */ }
            }
        }
        notify();
        return { ok: true, asked };
    }

    function pruneExpired(graceMs = 0) {
        const cutoff = now() - graceMs;
        const self = directFilePrincipal(getSelf?.());
        let removed = 0;
        for (const [transferId, held] of offers) {
            if (!held?.offer || held.offer.expiresAt > cutoff) continue;
            const activeSender = [...senderPeers.values()].some(p => p.offer.transferId === transferId);
            if (activeSender || downloaderPeers.has(transferId)) continue;
            offers.delete(transferId);
            revokedOffers.delete(transferId);
            sourceQueries.delete(transferId);
            if (streamCursors && self && typeof streamCursors.remove === 'function') {
                streamCursors.remove({ offer: held.offer, self }).catch(() => {});
            }
            removed++;
        }
        if (removed) notify();
        return removed;
    }

    function list(roomId) {
        pruneExpired(24 * 3600 * 1000);
        const self = directFilePrincipal(getSelf?.());
        const items = [];
        for (const [transferId, held] of offers) {
            if (held.offer.roomId !== roomId) continue;
            const isSender = Boolean(self && held.offer.from.webId === self.webId);
            const dl = downloaderPeers.get(transferId)?.snapshot() || null;
            const activePeers = [...senderPeers.values()].filter(p => p.offer.transferId === transferId);
            const activeRoute = activePeers.find(p => p.route === 'direct' || p.route === 'relayed')?.route || 'unknown';
            const deliveredCount = scheduler.deliveredDevices(transferId).length;
            const revoked = revokedOffers.has(transferId);
            const expired = !revoked && held.offer.expiresAt <= now();
            let phase = 'offered';
            if (isSender) {
                phase = revoked ? 'cancelled'
                    : !held.source ? 'source-missing'
                        : activePeers.length > 0 ? 'transferring'
                            : expired ? 'expired' : 'serving';
            } else if (dl) {
                phase = dl.phase;
            } else if (held.stored?.completed) {
                phase = 'saved';
            } else if (revoked) {
                phase = 'cancelled';
            } else if (expired) {
                phase = 'expired';
            } else if (held.stored?.bytes > 0) {
                phase = 'interrupted';
            }
            items.push({
                offer: held.offer,
                role: isSender ? 'sender' : 'recipient',
                phase,
                bytes: dl ? dl.bytes : held.stored?.bytes || 0,
                savedOnDevice: !isSender && held.stored?.completed === true,
                route: isSender ? activeRoute : (dl?.route || 'unknown'),
                liveSession: isSender ? activePeers.length > 0 : Boolean(dl && ['requesting', 'connecting', 'transferring'].includes(dl.phase)),
                sourceAvailable: Boolean(held.source),
                deliveredCount,
                activeUploads: activePeers.length,
                revoked,
                sharing: !isSender && sharingCopy(held),
                findingSource: (sourceQueries.get(transferId)?.until || 0) > now() && !sourceQueries.get(transferId)?.answered,
                viaMember: !isSender && Boolean(downloaderPeers.get(transferId) && !downloaderPeers.get(transferId).finished
                    && !sameFilePrincipal(downloaderPeers.get(transferId).provider, held.offer.from)),
            });
        }
        return items.sort((a, b) => a.offer.createdAt - b.offer.createdAt);
    }

    return {
        offerFile,
        pruneExpired,
        requestDownload,
        receiveControl,
        enableSourceServing,
        disableSourceServing,
        shareCopy,
        stopSharing,
        findSources,
        setRoute,
        hasSource: transferId => {
            const held = offers.get(transferId);
            return Boolean(!stopped && held?.offer && held.source && !revokedOffers.has(transferId));
        },
        getOffer: transferId => (!stopped && !revokedOffers.has(transferId)) ? (offers.get(transferId)?.offer || null) : null,
        readSource,
        eligibleSources,
        revokeMember,
        closeRoom,
        cancelOffer,
        cancelDownload,
        readReceived,
        removeReceived,
        reattachSource,
        list,
        deliveredDevices: transferId => scheduler.deliveredDevices(transferId),
        downloadStatus: transferId => downloaderPeers.get(transferId)?.snapshot() || null,
        stop,
    };
}
