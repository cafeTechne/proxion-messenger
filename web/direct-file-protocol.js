// Versioned control metadata only. File bytes belong to endpoint storage and a
// separate data channel; existing pod/native attachment envelopes are rejected.
import { isDmPeerWebId } from './webdm.js';
import { didToEd25519Pub } from './dmsig.js';
import { FILE_MIMES, sanitizeFilename } from './e2e-secondary.js';
import { extractAllFingerprints } from './callsec.js';
import { DIRECT_STREAM_MAX_BYTES, DIRECT_STREAM_BLOCK_SMALL, DIRECT_STREAM_BLOCK_LARGE, directStreamBlockCount } from './direct-file-stream.js';

export const DIRECT_FILE_PREFIX = '[proxion-direct-file:v1]';
export const DIRECT_RESUME_PREFIX = '[proxion-direct-file:v2]';
export const DIRECT_RECOVERY_PREFIX = '[proxion-direct-file:v3]';
export const DIRECT_STREAM_PREFIX = '[proxion-direct-file:v4]';
export const DIRECT_RECOVERY_ATTEMPTS = 4;
export const DIRECT_FILE_CHUNK_BYTES = 16372;
export const DIRECT_RESUME_ATTEMPTS = 32;
export const DIRECT_FILE_BYTES = 2 * 1024 * 1024;
export const DIRECT_CONTROL_BYTES = 16 * 1024;
export const DIRECT_SOURCE_LEASE_MS = 60000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX = /^[a-f0-9]{64}$/;
const enc = new TextEncoder();
const common = ['v', 'kind', 'eventId', 'transferId', 'conversationId', 'from', 'to', 'createdAt', 'expiresAt'];
const fields = {
    offer: ['file'], accept: ['offerEventId', 'sessionId'], decline: ['offerEventId', 'reason'],
    lease: ['offerEventId', 'available', 'leaseUntil'], signal: ['offerEventId', 'sessionId', 'signal'],
    cancel: ['offerEventId', 'reason'], receipt: ['offerEventId', 'sessionId', 'digest', 'size', 'status'],
    resume: ['offerEventId', 'sessionId', 'attempt', 'bytes', 'prefixDigest'],
    'resume-accept': ['offerEventId', 'sessionId', 'attempt', 'resumeEventId', 'bytes', 'prefixDigest'],
    'resume-refuse': ['offerEventId', 'sessionId', 'attempt', 'resumeEventId', 'reason'],
    'resume-signal': ['offerEventId', 'sessionId', 'resumeEventId', 'ackEventId', 'signal'],
    'repair-request': ['offerEventId', 'originalTransferId', 'receiptEventId', 'attempt', 'bytes', 'prefixDigest'],
    'repair-grant': ['offerEventId', 'originalTransferId', 'receiptEventId', 'bytes', 'prefixDigest'],
    'repair-refuse': ['offerEventId', 'originalTransferId', 'receiptEventId', 'reason'],
    'repair-cancel': ['offerEventId', 'originalTransferId', 'receiptEventId', 'grantEventId'],
    'repair-signal': ['offerEventId', 'originalTransferId', 'receiptEventId', 'grantEventId', 'signal'],
    'repair-complete': ['offerEventId', 'originalTransferId', 'receiptEventId', 'grantEventId', 'digest', 'size'],
    'stream-offer': ['file'],
    'stream-accept': ['offerEventId', 'sessionId', 'startBlock'],
    'stream-resume': ['offerEventId', 'sessionId', 'startBlock', 'attempt'],
    'stream-signal': ['offerEventId', 'sessionId', 'signal'],
    'stream-complete': ['offerEventId', 'sessionId', 'rootDigest', 'size'],
    'stream-cancel': ['offerEventId', 'reason'],
};
const allFields = [...new Set([...common, ...Object.values(fields).flat()])];
export const directFileId = value => typeof value === 'string' && UUID.test(value);
const digestValue = value => typeof value === 'string' && HEX.test(value);
export function metadataObject(value, allowed, required = allowed) {
    if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
    const keys = Reflect.ownKeys(value);
    return keys.every(key => typeof key === 'string' && allowed.includes(key)
        && Object.getOwnPropertyDescriptor(value, key)?.enumerable && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))
        && required.every(key => Object.hasOwn(value, key));
}
// An account is a Solid WebID or, for native (gateway) accounts, an Ed25519 did:key.
export function directFileAccount(id) {
    try {
        if (typeof id !== 'string') return false;
        if (id.startsWith('did:key:')) return id.length <= 128 && didToEd25519Pub(id).length === 32;
        return isDmPeerWebId(id) && new URL(id).href === id;
    } catch { return false; }
}
export function directFilePrincipal(value) {
    try {
        if (!metadataObject(value, ['webId', 'deviceId']) || !directFileAccount(value.webId) || typeof value.deviceId !== 'string' || value.deviceId.length > 128
            || didToEd25519Pub(value.deviceId).length !== 32) return null;
        return { webId: value.webId, deviceId: value.deviceId };
    } catch { return null; }
}
export const sameFilePrincipal = (a, b) => !!a && !!b && a.webId === b.webId && a.deviceId === b.deviceId;
export function directFileManifest(value) {
    try {
        if (!metadataObject(value, ['name', 'mime', 'size', 'digest', 'kind', 'spoiler', 'durationMs'], ['name', 'mime', 'size', 'digest', 'kind', 'spoiler'])
            || typeof value.name !== 'string' || !value.name || enc.encode(value.name).length > 255 || sanitizeFilename(value.name) !== value.name
            || !FILE_MIMES.has(value.mime) || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > DIRECT_FILE_BYTES
            || !digestValue(value.digest) || !['file', 'voice'].includes(value.kind) || typeof value.spoiler !== 'boolean') return null;
        if (value.kind === 'voice' ? value.mime !== 'audio/webm' || value.size === 0 || !Number.isInteger(value.durationMs)
            || value.durationMs < 500 || value.durationMs > 60000 : Object.hasOwn(value, 'durationMs')) return null;
        return { name: value.name, mime: value.mime, size: value.size, digest: value.digest, kind: value.kind, spoiler: value.spoiler,
            ...(value.kind === 'voice' ? { durationMs: value.durationMs } : {}) };
    } catch { return null; }
}
export function directStreamManifest(value) {
    try {
        if (!metadataObject(value, ['name', 'mime', 'size', 'blockSize', 'blockCount', 'rootDigest', 'kind', 'spoiler'])
            || typeof value.name !== 'string' || !value.name || enc.encode(value.name).length > 255 || sanitizeFilename(value.name) !== value.name
            || !FILE_MIMES.has(value.mime) || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > DIRECT_STREAM_MAX_BYTES
            || ![DIRECT_STREAM_BLOCK_SMALL, DIRECT_STREAM_BLOCK_LARGE].includes(value.blockSize)
            || value.blockCount !== directStreamBlockCount(value.size, value.blockSize)
            || !digestValue(value.rootDigest) || value.kind !== 'file' || typeof value.spoiler !== 'boolean') return null;
        return { name: value.name, mime: value.mime, size: value.size, blockSize: value.blockSize,
            blockCount: value.blockCount, rootDigest: value.rootDigest, kind: value.kind, spoiler: value.spoiler };
    } catch { return null; }
}
function validSignal(value) {
    if (!metadataObject(value, ['kind', 'type', 'sdp', 'candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'], ['kind'])) return false;
    if (value?.kind === 'description') {
        if (!metadataObject(value, ['kind', 'type', 'sdp']) || !['offer', 'answer'].includes(value.type)
            || typeof value.sdp !== 'string' || enc.encode(value.sdp).length > 8192 || /[^\x09\x0a\x0d\x20-\x7e]/.test(value.sdp)) return false;
        const lines = value.sdp.split(/\r?\n/).filter(Boolean), media = lines.filter(line => line.startsWith('m='));
        const prints = extractAllFingerprints(value.sdp);
        const sessionLine = /^(?:v=0|o=[A-Za-z0-9._-]+ \d+ \d+ IN IP[46] [A-Za-z0-9.:%_-]+|s=-|t=0 0|c=IN IP[46] [A-Za-z0-9.:%_-]+|b=(?:AS|TIAS):\d+)$/;
        const attribute = /^a=(?:group:BUNDLE [A-Za-z0-9_ -]+|msid-semantic:\s*WMS(?: [A-Za-z0-9_* -]+)?|ice-ufrag:[A-Za-z0-9+/]+|ice-pwd:[A-Za-z0-9+/]+|ice-options:(?:trickle|renomination)(?: (?:trickle|renomination))*|ice-lite|fingerprint:sha-256 (?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}|setup:(?:actpass|active|passive)|mid:[A-Za-z0-9_-]+|sctp-port:\d+|sctpmap:\d+ webrtc-datachannel \d+|max-message-size:\d+|end-of-candidates|sendrecv|extmap-allow-mixed|bundle-only|connection:(?:new|existing))$/;
        const allowed = line => sessionLine.test(line) || attribute.test(line) || line.startsWith('m=application ')
            || line.startsWith('a=candidate:') && validSignal({ kind: 'candidate', candidate: line.slice(2), sdpMid: '0', sdpMLineIndex: 0 });
        return lines[0] === 'v=0' && lines.length <= 128 && lines.every(line => line.length <= 1024 && allowed(line))
            && media.length === 1 && /^m=application \d+ (?:UDP\/DTLS\/SCTP|DTLS\/SCTP) (?:webrtc-datachannel|\d+)$/.test(media[0])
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
export function directFileControl(value, { now = Date.now(), allowExpired = false } = {}) {
    try {
        if (!metadataObject(value, allFields, common) || typeof value.kind !== 'string' || !Object.hasOwn(fields, value.kind)
            || !metadataObject(value, [...common, ...fields[value.kind]]) || value.v !== (value.kind.startsWith('stream-') ? 4 : value.kind.startsWith('repair-') ? 3 : value.kind.startsWith('resume') ? 2 : 1)
            || !directFileId(value.eventId) || !directFileId(value.transferId) || !digestValue(value.conversationId)
            || !directFilePrincipal(value.from) || !directFilePrincipal(value.to) || value.from.webId === value.to.webId
            || !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt) || value.createdAt < 0
            || value.expiresAt <= value.createdAt || value.createdAt > now + 30000 || (!allowExpired && value.expiresAt <= now)) return null;
        const ttl = ['signal', 'stream-signal'].includes(value.kind) || value.v === 2 || value.v === 3 ? 120000 : value.kind === 'lease' ? DIRECT_SOURCE_LEASE_MS : 7 * 86400000;
        if (value.expiresAt - value.createdAt > ttl || (!['offer', 'stream-offer'].includes(value.kind) && !directFileId(value.offerEventId))) return null;
        if ((['signal', 'accept', 'receipt', 'stream-accept', 'stream-resume', 'stream-signal', 'stream-complete'].includes(value.kind) || value.v === 2) && !directFileId(value.sessionId)) return null;
        if (value.v === 4) {
            if (value.kind === 'stream-offer' && !directStreamManifest(value.file)) return null;
            if (['stream-accept', 'stream-resume'].includes(value.kind) && (!Number.isSafeInteger(value.startBlock) || value.startBlock < 0 || value.startBlock > Math.ceil(DIRECT_STREAM_MAX_BYTES / DIRECT_STREAM_BLOCK_SMALL))) return null;
            if (value.kind === 'stream-resume' && (!Number.isInteger(value.attempt) || value.attempt < 1 || value.attempt > DIRECT_RESUME_ATTEMPTS)) return null;
            if (value.kind === 'stream-complete' && (!digestValue(value.rootDigest) || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > DIRECT_STREAM_MAX_BYTES)) return null;
            if (value.kind === 'stream-cancel' && !['declined', 'cancelled', 'expired', 'source_missing', 'storage_quota_exceeded', 'connection_failed', 'unsupported'].includes(value.reason)) return null;
        }
        if (value.v === 3) {
            if (!directFileId(value.originalTransferId) || value.originalTransferId === value.transferId || !directFileId(value.receiptEventId)) return null;
            if (value.kind === 'repair-request' && (value.eventId !== value.transferId || !Number.isInteger(value.attempt) || value.attempt < 1 || value.attempt > DIRECT_RECOVERY_ATTEMPTS)) return null;
            if (['repair-request', 'repair-grant'].includes(value.kind) && (!Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > DIRECT_FILE_BYTES || !digestValue(value.prefixDigest))) return null;
            if (['repair-signal', 'repair-complete'].includes(value.kind) && !directFileId(value.grantEventId)) return null;
            if (value.kind === 'repair-cancel' && value.grantEventId !== null && !directFileId(value.grantEventId)) return null;
            if (value.kind === 'repair-refuse' && !['declined', 'source_missing', 'prefix_changed', 'storage_full', 'unsupported'].includes(value.reason)) return null;
            if (value.kind === 'repair-complete' && (!digestValue(value.digest) || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > DIRECT_FILE_BYTES)) return null;
        }
        if (value.kind === 'offer' && !directFileManifest(value.file)) return null;
        if (['signal', 'resume-signal', 'repair-signal', 'stream-signal'].includes(value.kind) && !validSignal(value.signal)) return null;
        if (['resume', 'resume-accept'].includes(value.kind) && (!Number.isSafeInteger(value.attempt) || value.attempt < 1 || value.attempt > DIRECT_RESUME_ATTEMPTS
            || !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > DIRECT_FILE_BYTES || !digestValue(value.prefixDigest))) return null;
        if (['resume-accept', 'resume-refuse', 'resume-signal'].includes(value.kind) && !directFileId(value.resumeEventId)) return null;
        if (value.kind === 'resume-refuse' && (!Number.isSafeInteger(value.attempt) || value.attempt < 1 || value.attempt > DIRECT_RESUME_ATTEMPTS
            || !['source_missing', 'prefix_changed', 'unsupported', 'storage_full'].includes(value.reason))) return null;
        if (value.kind === 'resume-signal' && !directFileId(value.ackEventId)) return null;
        if (['decline', 'cancel'].includes(value.kind) && !['declined', 'cancelled', 'expired', 'source_missing', 'storage_full', 'connection_failed', 'unsupported'].includes(value.reason)) return null;
        if (value.kind === 'lease' && (typeof value.available !== 'boolean' || !Number.isSafeInteger(value.leaseUntil)
            || value.leaseUntil < value.createdAt || value.leaseUntil > value.expiresAt
            || value.available && !allowExpired && value.leaseUntil <= now)) return null;
        if (value.kind === 'receipt' && (value.status !== 'committed' || !digestValue(value.digest)
            || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > DIRECT_FILE_BYTES)) return null;
        const text = JSON.stringify(value);
        return enc.encode(DIRECT_FILE_PREFIX + text).length <= DIRECT_CONTROL_BYTES ? immutable(JSON.parse(text)) : null;
    } catch { return null; }
}
function immutable(value) {
    if (value && typeof value === 'object') { Object.values(value).forEach(immutable); Object.freeze(value); }
    return value;
}
function canonical(value) {
    return value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
}
export function encodeDirectFileControl(value, options) {
    const control = directFileControl(value, options);
    if (!control) throw Error('Invalid direct-file control metadata');
    const prefix = control.v === 4 ? DIRECT_STREAM_PREFIX : control.v === 3 ? DIRECT_RECOVERY_PREFIX : control.v === 2 ? DIRECT_RESUME_PREFIX : DIRECT_FILE_PREFIX;
    return prefix + JSON.stringify(canonical(control));
}
export function decodeDirectFileControl(text, options) {
    if (typeof text !== 'string' || text.length > DIRECT_CONTROL_BYTES || enc.encode(text).length > DIRECT_CONTROL_BYTES) return null;
    const prefix = text.startsWith(DIRECT_FILE_PREFIX) ? DIRECT_FILE_PREFIX
        : text.startsWith(DIRECT_RESUME_PREFIX) ? DIRECT_RESUME_PREFIX
        : text.startsWith(DIRECT_RECOVERY_PREFIX) ? DIRECT_RECOVERY_PREFIX
        : text.startsWith(DIRECT_STREAM_PREFIX) ? DIRECT_STREAM_PREFIX : null;
    if (!prefix) return null;
    try {
        const control = directFileControl(JSON.parse(text.slice(prefix.length)), options);
        const expectedV = prefix === DIRECT_FILE_PREFIX ? 1 : prefix === DIRECT_RESUME_PREFIX ? 2 : prefix === DIRECT_RECOVERY_PREFIX ? 3 : 4;
        return control?.v === expectedV ? control : null;
    } catch { return null; }
}
export function directFileResumeRequest(offer, value, options) {
    const request = directFileControl(value, options), base = directFileControl(offer, options);
    return base?.kind === 'offer' && request?.kind === 'resume' && request.offerEventId === base.eventId && request.transferId === base.transferId
        && request.conversationId === base.conversationId && sameFilePrincipal(request.from, base.to) && sameFilePrincipal(request.to, base.from)
        && request.expiresAt <= base.expiresAt && request.bytes <= base.file.size && (request.bytes === base.file.size || request.bytes % DIRECT_FILE_CHUNK_BYTES === 0) ? request : null;
}
export function directFileResumePair(offer, value, response, options) {
    const pair = directFileResumeResponse(offer, value, response, options), request = pair?.request, ack = pair?.response;
    return request && ack.kind === 'resume-accept' && ack.bytes === request.bytes && ack.prefixDigest === request.prefixDigest ? { request, ack } : null;
}
export function directFileResumeResponse(offer, value, reply, options) {
    const request = directFileResumeRequest(offer, value, options), ack = directFileControl(reply, options);
    return request && ['resume-accept', 'resume-refuse'].includes(ack?.kind) && ack.resumeEventId === request.eventId && ack.sessionId === request.sessionId
        && ack.attempt === request.attempt && ack.offerEventId === request.offerEventId && ack.transferId === request.transferId
        && ack.conversationId === request.conversationId && sameFilePrincipal(ack.from, request.to) && sameFilePrincipal(ack.to, request.from)
        && ack.expiresAt <= request.expiresAt ? { request, response: ack } : null;
}
export async function directFileConversation(a, b) {
    if (!directFilePrincipal(a) || !directFilePrincipal(b) || a.webId === b.webId) throw Error('Invalid file conversation');
    const bytes = enc.encode(JSON.stringify(['proxion-direct-file-dm-v1', ...[a.webId, b.webId].sort()]));
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export const directFileScope = (self, peer) => JSON.stringify(['proxion-direct-file-v1', self.webId, self.deviceId, peer.webId, peer.deviceId]);
