// A repair session is a new, recipient-approved connection between the original
// devices. Original offer and delivery identities remain immutable.
import { directFileControl, sameFilePrincipal, DIRECT_FILE_CHUNK_BYTES } from './direct-file-protocol.js';
export function directRepairRequest(offer, receipt, value, options = {}) {
    const request = directFileControl(value, options);
    return request?.kind === 'repair-request' && request.originalTransferId === offer.transferId && request.offerEventId === offer.eventId
        && request.receiptEventId === receipt.eventId && request.conversationId === offer.conversationId
        && sameFilePrincipal(request.from, offer.from) && sameFilePrincipal(request.to, offer.to)
        && request.bytes <= offer.file.size && (request.bytes === offer.file.size || request.bytes % DIRECT_FILE_CHUNK_BYTES === 0) ? request : null;
}
export function directRepairResponse(request, value, options = {}) {
    const control = directFileControl(value, options);
    return control && ['repair-grant', 'repair-refuse'].includes(control.kind) && repairBinding(request, control)
        && sameFilePrincipal(control.from, request.to) && sameFilePrincipal(control.to, request.from)
        && control.expiresAt <= request.expiresAt && (control.kind !== 'repair-grant' || control.bytes === request.bytes && control.prefixDigest === request.prefixDigest) ? control : null;
}
export function repairBinding(request, control) {
    return control?.v === 3 && control.transferId === request.transferId && control.originalTransferId === request.originalTransferId
        && control.offerEventId === request.offerEventId && control.receiptEventId === request.receiptEventId && control.conversationId === request.conversationId;
}
export function directRepairSession(offer, request, grant) {
    if (!directRepairRequest(offer, { eventId: request.receiptEventId }, request)
        || !directRepairResponse(request, grant) || grant.kind !== 'repair-grant') throw Error('Invalid file repair grant');
    const synthetic = { v: 1, kind: 'offer', eventId: grant.eventId, transferId: request.transferId, conversationId: offer.conversationId,
        from: offer.to, to: offer.from, file: offer.file, createdAt: grant.createdAt, expiresAt: grant.expiresAt };
    const resumeRequest = { v: 2, kind: 'resume', eventId: request.eventId, transferId: request.transferId, offerEventId: grant.eventId,
        conversationId: offer.conversationId, from: offer.from, to: offer.to, sessionId: request.eventId,
        createdAt: request.createdAt, expiresAt: grant.expiresAt, attempt: 1, bytes: request.bytes, prefixDigest: request.prefixDigest };
    const ack = { ...resumeRequest, kind: 'resume-accept', eventId: grant.eventId, from: offer.to, to: offer.from,
        createdAt: grant.createdAt, resumeEventId: request.eventId };
    return { offer: synthetic, request: resumeRequest, ack, originalRequest: request };
}
export function repairToSession(pair, value) {
    value = directFileControl(value);
    if (!value || !repairBinding(pair.originalRequest, value) || value.expiresAt > pair.ack.expiresAt
        || !sameFilePrincipal(value.from, pair.offer.from) && !sameFilePrincipal(value.from, pair.offer.to)
        || !sameFilePrincipal(value.to, sameFilePrincipal(value.from, pair.offer.from) ? pair.offer.to : pair.offer.from)
        || value.grantEventId !== pair.ack.eventId) return null;
    const common = { v: 2, eventId: value.eventId, transferId: pair.offer.transferId, offerEventId: pair.offer.eventId,
        conversationId: pair.offer.conversationId, from: value.from, to: value.to, createdAt: value.createdAt,
        expiresAt: value.expiresAt, sessionId: pair.request.sessionId };
    if (value.kind === 'repair-signal') return directFileControl({ ...common, kind: 'resume-signal', resumeEventId: pair.request.eventId, ackEventId: pair.ack.eventId, signal: value.signal });
    if (value.kind === 'repair-complete') return directFileControl({ ...common, v: 1, kind: 'receipt', status: 'committed', size: value.size, digest: value.digest });
    return null;
}
export function sessionToRepair(request, grant, value) {
    value = directFileControl(value);
    if (!value || value.transferId !== request.transferId || value.offerEventId !== grant.eventId || value.sessionId !== request.eventId
        || value.conversationId !== request.conversationId || value.expiresAt > grant.expiresAt
        || value.kind === 'resume-signal' && (value.resumeEventId !== request.eventId || value.ackEventId !== grant.eventId)) return null;
    const common = { v: 3, eventId: value.eventId, transferId: request.transferId, originalTransferId: request.originalTransferId,
        offerEventId: request.offerEventId, receiptEventId: request.receiptEventId, conversationId: request.conversationId,
        from: value.from, to: value.to, createdAt: value.createdAt, expiresAt: Math.min(value.expiresAt, grant.expiresAt), grantEventId: grant.eventId };
    if (value.kind === 'resume-signal') return directFileControl({ ...common, kind: 'repair-signal', signal: value.signal });
    if (value.kind === 'receipt') return directFileControl({ ...common, kind: 'repair-complete', size: value.size, digest: value.digest });
    return null;
}
