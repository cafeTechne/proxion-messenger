// Membership-bound Solid room direct-transfer protocol, live authorization
// guard, and fair per-member fanout scheduler (R551-01 through R551-05).
// File bytes never enter room messages or pod resources; DM schemas stay untouched.
import {
    metadataObject, directFilePrincipal, sameFilePrincipal, directFileId,
    directFileManifest, directStreamManifest, DIRECT_CONTROL_BYTES, DIRECT_RESUME_ATTEMPTS,
} from './direct-file-protocol.js';
import { DIRECT_STREAM_MAX_BYTES, DIRECT_STREAM_BLOCK_SMALL } from './direct-file-stream.js';
import { extractAllFingerprints } from './callsec.js';

export const ROOM_DIRECT_FILE_PREFIX = '[proxion-room-direct-file:v1]';
export const MAX_ROOM_UPLOAD_FANOUT = 3;
export const MAX_ROOM_QUEUE_PER_MEMBER = 2;
export const MAX_ROOM_TOTAL_QUEUED = 32;

const HEX64 = /^[a-f0-9]{64}$/;
const ROOM_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const enc = new TextEncoder();

const common = ['v', 'kind', 'roomId', 'eventId', 'transferId', 'from', 'createdAt', 'expiresAt'];
const fields = {
    'room-offer': ['mode', 'file', 'paddedSize', 'offerSalt', 'offerCommitment'],
    'room-request': ['to', 'offerEventId', 'sessionId', 'startBlock', 'attempt'],
    'room-grant': ['to', 'offerEventId', 'requestEventId', 'sessionId', 'startBlock'],
    'room-refuse': ['to', 'offerEventId', 'requestEventId', 'sessionId', 'reason'],
    'room-signal': ['to', 'offerEventId', 'sessionId', 'signal'],
    'room-complete': ['to', 'offerEventId', 'sessionId', 'size', 'integrityDigest'],
    'room-revoke': ['offerEventId', 'reason'],
    'room-source-lease': ['offerEventId', 'available', 'leaseUntil'],
    // Asks one member whether it shares a copy; members who do not share stay silent.
    'room-source-query': ['to', 'offerEventId'],
};
const allFields = [...new Set([...common, ...Object.values(fields).flat()])];

export function validRoomId(value) {
    return typeof value === 'string' && ROOM_ID_RE.test(value);
}

function validRoomSignal(value) {
    if (!metadataObject(value, ['kind', 'type', 'sdp', 'candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'], ['kind'])) return false;
    if (value.kind === 'description') {
        if (!metadataObject(value, ['kind', 'type', 'sdp']) || !['offer', 'answer'].includes(value.type)
            || typeof value.sdp !== 'string' || enc.encode(value.sdp).length > 8192 || /[^\x09\x0a\x0d\x20-\x7e]/.test(value.sdp)) return false;
        const lines = value.sdp.split(/\r?\n/).filter(Boolean), media = lines.filter(line => line.startsWith('m='));
        const prints = extractAllFingerprints(value.sdp);
        return lines[0] === 'v=0' && lines.length <= 128 && media.length === 1
            && /^m=application \d+ (?:UDP\/DTLS\/SCTP|DTLS\/SCTP) (?:webrtc-datachannel|\d+)$/.test(media[0])
            && prints.length > 0 && new Set(prints).size === 1 && /^sha-256 (?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(prints[0]);
    }
    if (!metadataObject(value, ['kind', 'candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'], ['kind', 'candidate', 'sdpMid', 'sdpMLineIndex'])
        || value.kind !== 'candidate' || typeof value.candidate !== 'string' || enc.encode(value.candidate).length > 1024
        || (value.candidate !== '' && !/^candidate:[A-Za-z0-9+/]+ [12] (?:udp|tcp) \d+ [A-Za-z0-9.:%_-]+ \d+ typ (?:host|srflx|prflx|relay)(?: [A-Za-z0-9.:%_+/-]+)*$/i.test(value.candidate))
        || !(value.sdpMid === null || typeof value.sdpMid === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(value.sdpMid))
        || !(value.sdpMLineIndex === null || value.sdpMLineIndex === 0)
        || (value.sdpMid === null && value.sdpMLineIndex === null)) return false;
    return !Object.hasOwn(value, 'usernameFragment') || value.usernameFragment === null
        || typeof value.usernameFragment === 'string' && /^[A-Za-z0-9+/]{1,256}$/.test(value.usernameFragment);
}

function immutable(value) {
    if (value && typeof value === 'object') { Object.values(value).forEach(immutable); Object.freeze(value); }
    return value;
}

function canonical(value) {
    return value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
        : value;
}

export function padOfferSize(size) {
    if (!Number.isSafeInteger(size) || size < 0) return 0;
    return Math.max(1024, 2 ** Math.ceil(Math.log2(Math.max(1, size))));
}

export async function offerDigestCommitment(digestHex, saltHex) {
    const raw = await crypto.subtle.digest('SHA-256', enc.encode(`${saltHex}:${digestHex}`));
    return [...new Uint8Array(raw)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function roomDirectFileControl(value, { now = Date.now(), allowExpired = false } = {}) {
    try {
        const required = value?.kind === 'room-offer' ? [...common, 'mode', 'file'] : [...common, ...(fields[value?.kind] || [])];
        if (!metadataObject(value, allFields, common) || value.v !== 1 || typeof value.kind !== 'string' || !Object.hasOwn(fields, value.kind)
            || !metadataObject(value, [...common, ...fields[value.kind]], required) || !validRoomId(value.roomId)
            || !directFileId(value.eventId) || !directFileId(value.transferId) || !directFilePrincipal(value.from)
            || !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt)
            || value.createdAt < 0 || value.expiresAt <= value.createdAt || value.createdAt > now + 30000
            || (!allowExpired && value.expiresAt <= now)) return null;
        const ttl = value.kind === 'room-source-lease' ? 60000
            : ['room-request', 'room-grant', 'room-refuse', 'room-signal', 'room-source-query'].includes(value.kind) ? 120000 : 7 * 86400000;
        if (value.expiresAt - value.createdAt > ttl) return null;
        if (value.kind !== 'room-offer' && !directFileId(value.offerEventId)) return null;
        if (Object.hasOwn(value, 'to') && (!directFilePrincipal(value.to) || value.to.webId === value.from.webId)) return null;
        if (Object.hasOwn(value, 'sessionId') && !directFileId(value.sessionId)) return null;
        if (Object.hasOwn(value, 'requestEventId') && !directFileId(value.requestEventId)) return null;

        if (value.kind === 'room-offer') {
            if (!['inline', 'stream'].includes(value.mode)) return null;
            const manifest = value.mode === 'inline' ? directFileManifest(value.file) : directStreamManifest(value.file);
            if (!manifest) return null;
            if (Object.hasOwn(value, 'paddedSize') && (!Number.isSafeInteger(value.paddedSize) || value.paddedSize < manifest.size)) return null;
            if (Object.hasOwn(value, 'offerSalt') !== Object.hasOwn(value, 'offerCommitment')) return null;
            if (Object.hasOwn(value, 'offerSalt') && (!HEX64.test(value.offerSalt) || !HEX64.test(value.offerCommitment))) return null;
        }
        if (['room-request', 'room-grant'].includes(value.kind)) {
            if (!Number.isSafeInteger(value.startBlock) || value.startBlock < 0 || value.startBlock > Math.ceil(DIRECT_STREAM_MAX_BYTES / DIRECT_STREAM_BLOCK_SMALL)) return null;
        }
        if (value.kind === 'room-request' && (!Number.isInteger(value.attempt) || value.attempt < 1 || value.attempt > DIRECT_RESUME_ATTEMPTS)) return null;
        if (value.kind === 'room-refuse' && !['not_member', 'room_closed', 'late_join_ineligible', 'source_missing', 'revoked', 'busy', 'unsupported'].includes(value.reason)) return null;
        if (value.kind === 'room-signal' && !validRoomSignal(value.signal)) return null;
        if (value.kind === 'room-complete' && (!HEX64.test(value.integrityDigest || '') || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > DIRECT_STREAM_MAX_BYTES)) return null;
        if (value.kind === 'room-revoke' && !['cancelled', 'removed', 'room_closed', 'expired'].includes(value.reason)) return null;
        if (value.kind === 'room-source-lease') {
            if (typeof value.available !== 'boolean' || !Number.isSafeInteger(value.leaseUntil)
                || value.leaseUntil < value.createdAt || value.leaseUntil > value.createdAt + 60000
                || (value.available && !allowExpired && value.leaseUntil <= now)) return null;
        }

        const text = JSON.stringify(value);
        return enc.encode(ROOM_DIRECT_FILE_PREFIX + text).length <= DIRECT_CONTROL_BYTES ? immutable(JSON.parse(text)) : null;
    } catch { return null; }
}

export function encodeRoomDirectFileControl(value, options) {
    const control = roomDirectFileControl(value, options);
    if (!control) throw Error('Invalid room direct-file control metadata');
    return ROOM_DIRECT_FILE_PREFIX + JSON.stringify(canonical(control));
}

export function decodeRoomDirectFileControl(text, options) {
    if (typeof text !== 'string' || text.length > DIRECT_CONTROL_BYTES || enc.encode(text).length > DIRECT_CONTROL_BYTES
        || !text.startsWith(ROOM_DIRECT_FILE_PREFIX)) return null;
    try {
        return roomDirectFileControl(JSON.parse(text.slice(ROOM_DIRECT_FILE_PREFIX.length)), options);
    } catch { return null; }
}

export function parseRoomDirectOffer(text, { now = Date.now() } = {}) {
    const parsed = decodeRoomDirectFileControl(text, { now, allowExpired: true });
    return parsed?.kind === 'room-offer' ? parsed : null;
}

/**
 * R551-01 / R551-04 Live authorization check.
 * Requires verified room state (never a stale cached roster alone), live signer
 * DID binding for both sender and downloader, active membership, non-closed room,
 * non-revoked offer, and late-join history policy compliance.
 */
/** Live signer devices of a member: one device DID, or a Set when the account has several. */
export function liveSignerDevices(liveSigners, webId) {
    const found = typeof liveSigners === 'function' ? liveSigners(webId) : liveSigners?.get?.(webId);
    return found instanceof Set ? [...found] : typeof found === 'string' ? [found] : [];
}
const liveSignerOf = (liveSigners, webId, deviceId) => liveSignerDevices(liveSigners, webId).includes(deviceId);

export function authorizeRoomDirectTransfer({
    room, offer, downloader, liveSigners, isBlocked = () => false, revoked = false, now = Date.now(),
}) {
    const parsedOffer = roomDirectFileControl(offer, { now });
    const target = directFilePrincipal(downloader);
    if (!parsedOffer || parsedOffer.kind !== 'room-offer' || !target) return { allowed: false, reason: 'unsupported' };
    if (revoked) return { allowed: false, reason: 'revoked' };
    if (!room || room.verified !== true || room.roomId !== parsedOffer.roomId) return { allowed: false, reason: 'not_member' };
    if (room.closed === true) return { allowed: false, reason: 'room_closed' };
    const sender = parsedOffer.from;
    if (sender.webId === target.webId) return { allowed: false, reason: 'unsupported' };
    if (isBlocked(sender.webId) || isBlocked(target.webId)) return { allowed: false, reason: 'not_member' };

    const activeMembers = new Set([room.owner, ...(Array.isArray(room.members) ? room.members : [])].filter(Boolean));
    if (!activeMembers.has(sender.webId) || !activeMembers.has(target.webId)) {
        return { allowed: false, reason: 'not_member' };
    }
    if (!liveSignerOf(liveSigners, sender.webId, sender.deviceId) || !liveSignerOf(liveSigners, target.webId, target.deviceId)) {
        return { allowed: false, reason: 'not_member' };
    }
    if (room.historyPolicy === 'from-join') {
        const joinedAt = room.joinedAt instanceof Map ? room.joinedAt.get(target.webId) : room.joinedAt?.[target.webId];
        if (!Number.isSafeInteger(joinedAt) || joinedAt > parsedOffer.createdAt) {
            return { allowed: false, reason: 'late_join_ineligible' };
        }
    }
    return { allowed: true, reason: null };
}

/**
 * R551-03 / R551-04 Bounded fair per-member upload scheduler and revocation tracker.
 * - Limits concurrent sender uploads to maxConcurrent (default 3).
 * - Queues excess requests in round-robin member order so one member cannot starve others.
 * - Tracks per-device completion independently (one member's receipt never implies room delivery).
 * - Immediately aborts active sessions and drops queued requests on member removal, room closure, or offer revocation.
 */
export function createRoomFanoutScheduler({
    maxConcurrent = MAX_ROOM_UPLOAD_FANOUT,
    maxQueuedPerMember = MAX_ROOM_QUEUE_PER_MEMBER,
    maxTotalQueued = MAX_ROOM_TOTAL_QUEUED,
    getSelf = null,
    authorize,
    startSession,
} = {}) {
    if (typeof authorize !== 'function' || typeof startSession !== 'function') {
        throw Error('Room fanout scheduler requires authorize and startSession');
    }
    const active = new Map(); // sessionKey -> { request, offer, abort }
    const memberQueues = new Map(); // downloaderWebId -> Array<{ key, offer, request }>
    const memberOrder = []; // round-robin cursor queue of downloaderWebId
    const deliveredByTransfer = new Map(); // transferId -> Set<'webId#deviceId'>
    const revokedTransfers = new Set();

    const sessionKey = req => `${req.roomId}:${req.transferId}:${req.sessionId}`;
    const principalTag = p => `${p.webId}#${p.deviceId}`;
    const totalQueued = () => [...memberQueues.values()].reduce((sum, q) => sum + q.length, 0);

    function pumpQueue() {
        while (active.size < maxConcurrent && memberOrder.length > 0) {
            const webId = memberOrder.shift();
            const queue = memberQueues.get(webId);
            if (!queue?.length) { memberQueues.delete(webId); continue; }
            const job = queue.shift();
            if (queue.length > 0) memberOrder.push(webId);
            else memberQueues.delete(webId);

            const verdict = authorize({ offer: job.offer, downloader: job.request.from, revoked: revokedTransfers.has(job.offer.transferId) });
            if (!verdict?.allowed) continue;
            launch(job);
        }
    }

    function launch(job) {
        const key = job.key;
        let stopped = false;
        const finish = ({ completed = false, integrityDigest = null, size = null } = {}) => {
            if (stopped) return;
            stopped = true;
            active.delete(key);
            if (completed) {
                const expectedDigest = job.offer.mode === 'inline' ? job.offer.file.digest : job.offer.file.rootDigest;
                if (integrityDigest === expectedDigest && size === job.offer.file.size) {
                    const set = deliveredByTransfer.get(job.offer.transferId) || new Set();
                    set.add(principalTag(job.request.from));
                    deliveredByTransfer.set(job.offer.transferId, set);
                }
            }
            pumpQueue();
        };
        const handle = startSession({
            offer: job.offer,
            request: job.request,
            complete: info => finish({ completed: true, ...info }),
            fail: () => finish({ completed: false }),
        });
        active.set(key, {
            offer: job.offer,
            request: job.request,
            abort: reason => {
                if (stopped) return;
                stopped = true;
                active.delete(key);
                try { handle?.abort?.(reason); } catch { /* Best-effort session teardown. */ }
            },
        });
    }

    function enqueue({ offer, request }) {
        const parsedOffer = roomDirectFileControl(offer);
        const parsedReq = roomDirectFileControl(request);
        const expectedProvider = directFilePrincipal(getSelf?.()) || parsedOffer?.from;
        if (parsedOffer?.kind !== 'room-offer' || parsedReq?.kind !== 'room-request'
            || parsedReq.roomId !== parsedOffer.roomId || parsedReq.transferId !== parsedOffer.transferId
            || parsedReq.offerEventId !== parsedOffer.eventId || !sameFilePrincipal(parsedReq.to, expectedProvider)) {
            return { accepted: false, reason: 'unsupported' };
        }
        const verdict = authorize({ offer: parsedOffer, downloader: parsedReq.from, revoked: revokedTransfers.has(parsedOffer.transferId) });
        if (!verdict?.allowed) return { accepted: false, reason: verdict?.reason || 'not_member' };

        const key = sessionKey(parsedReq);
        if (active.has(key)) return { accepted: true, queued: false };
        const webId = parsedReq.from.webId;
        const existingQueue = memberQueues.get(webId) || [];
        if (existingQueue.some(item => item.key === key)) return { accepted: true, queued: true };

        if (active.size < maxConcurrent && totalQueued() === 0) {
            launch({ key, offer: parsedOffer, request: parsedReq });
            return { accepted: true, queued: false };
        }
        if (existingQueue.length >= maxQueuedPerMember || totalQueued() >= maxTotalQueued) {
            return { accepted: false, reason: 'busy' };
        }
        if (!existingQueue.length) memberOrder.push(webId);
        existingQueue.push({ key, offer: parsedOffer, request: parsedReq });
        memberQueues.set(webId, existingQueue);
        pumpQueue();
        return { accepted: true, queued: active.has(key) ? false : true };
    }

    function revokeWhere(predicate, reason = 'revoked') {
        for (const [webId, queue] of [...memberQueues.entries()]) {
            const kept = queue.filter(job => !predicate(job));
            if (kept.length) memberQueues.set(webId, kept);
            else {
                memberQueues.delete(webId);
                const idx = memberOrder.indexOf(webId);
                if (idx >= 0) memberOrder.splice(idx, 1);
            }
        }
        for (const job of [...active.values()]) {
            if (predicate(job)) job.abort(reason);
        }
        pumpQueue();
    }

    return {
        enqueue,
        revokeMember: (roomId, webId) => revokeWhere(job => job.offer.roomId === roomId && (job.request.from.webId === webId || job.offer.from.webId === webId), 'removed'),
        closeRoom: roomId => revokeWhere(job => job.offer.roomId === roomId, 'room_closed'),
        revokeTransfer: transferId => { revokedTransfers.add(transferId); revokeWhere(job => job.offer.transferId === transferId, 'cancelled'); },
        deliveredDevices: transferId => [...(deliveredByTransfer.get(transferId) || [])],
        snapshot: () => ({ activeCount: active.size, queuedCount: totalQueued() }),
    };
}
