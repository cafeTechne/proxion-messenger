// Pure transfer observations, not storage or authentication effects. Incoming
// controls require the independently verified peer identity; local commit events
// are reserved for the endpoint storage/history adapter, never pod messages.
import { directFileControl, sameFilePrincipal, directFileResumePair } from './direct-file-protocol.js';

const terminal = new Set(['delivered', 'saved', 'declined', 'cancelled']);
const snapshot = value => Object.freeze({ ...value, events: Object.freeze([...value.events]) });
export function createDirectFileState(offer, { self, authenticatedFrom, now = Date.now() } = {}) {
    const control = directFileControl(offer, { now });
    if (!['offer', 'stream-offer'].includes(control?.kind) || !sameFilePrincipal(authenticatedFrom, control.from)) return null;
    const sender = sameFilePrincipal(self, control.from), recipient = sameFilePrincipal(self, control.to);
    if (!sender && !recipient) return null;
    return snapshot({ offer: control, self: sender ? control.from : control.to,
        peer: sender ? control.to : control.from, role: sender ? 'sender' : 'recipient', phase: 'waiting-peer',
        stream: control.kind === 'stream-offer', startBlock: 0,
        metadataSubmitted: false, sessionId: null, bytes: 0, received: false, delivered: false,
        sourceUntil: 0, events: [] });
}
export function observeDirectFileControl(state, value, { authenticatedFrom, now = Date.now() } = {}) {
    if (!state || terminal.has(state.phase)) return state;
    const control = directFileControl(value, { now }), offer = state.offer;
    if (!control || ['offer', 'stream-offer'].includes(control.kind) || control.transferId !== offer.transferId || control.conversationId !== offer.conversationId
        || control.offerEventId !== offer.eventId || !sameFilePrincipal(authenticatedFrom, control.from)
        || !sameFilePrincipal(control.from, state.peer) || !sameFilePrincipal(control.to, state.self)
        || state.events.includes(control.eventId) || state.events.length >= 256) return state;
    if (state.phase === 'failed' && !['receipt', 'stream-complete', 'stream-resume', 'cancel', 'decline', 'stream-cancel'].includes(control.kind)) return state;
    if (control.kind === 'signal' && state.connection || control.kind === 'resume-signal' && (!state.connection
        || state.connection.resumeEventId !== control.resumeEventId || state.connection.ackEventId !== control.ackEventId)) return state;
    const next = { ...state, events: [...state.events, control.eventId] };
    switch (control.kind) {
        case 'accept':
            if (state.stream || state.role !== 'sender' || state.sessionId && state.sessionId !== control.sessionId) return state;
            next.sessionId = control.sessionId;
            if (!state.sessionId) next.phase = 'connecting';
            break;
        case 'stream-accept':
        case 'stream-resume':
            if (!state.stream || state.role !== 'sender' || state.sessionId && state.sessionId !== control.sessionId
                || control.startBlock > offer.file.blockCount) return state;
            next.sessionId = control.sessionId;
            next.startBlock = control.startBlock;
            next.bytes = Math.min(offer.file.size, control.startBlock * offer.file.blockSize);
            if (control.kind === 'stream-resume' || !state.sessionId) { next.phase = 'connecting'; delete next.reason; }
            break;
        case 'decline':
            if (state.stream || state.role !== 'sender') return state;
            next.phase = 'declined'; break;
        case 'cancel':
            if (state.stream) return state;
            next.phase = 'cancelled'; break;
        case 'stream-cancel':
            if (!state.stream || (control.reason === 'declined' && state.role !== 'sender')) return state;
            next.phase = control.reason === 'declined' ? 'declined' : 'cancelled'; break;
        case 'lease':
            if (state.role !== 'recipient') return state;
            next.sourceUntil = control.available ? control.leaseUntil : 0;
            if (!control.available && ['waiting-peer', 'waiting-source'].includes(state.phase)) next.phase = 'waiting-source';
            else if (state.phase === 'waiting-source') next.phase = 'waiting-peer';
            break;
        case 'signal':
        case 'resume-signal':
            if (state.stream || !state.sessionId || state.sessionId !== control.sessionId) return state;
            break;
        case 'stream-signal':
            if (!state.stream || !state.sessionId || state.sessionId !== control.sessionId) return state;
            break;
        case 'receipt':
            if (state.stream || state.role !== 'sender' || state.sessionId !== control.sessionId || control.digest !== offer.file.digest || control.size !== offer.file.size) return state;
            next.phase = 'delivered'; next.delivered = true; delete next.reason; break;
        case 'stream-complete':
            if (!state.stream || state.role !== 'sender' || state.sessionId !== control.sessionId || control.rootDigest !== offer.file.rootDigest || control.size !== offer.file.size) return state;
            next.phase = 'delivered'; next.delivered = true; next.bytes = offer.file.size; delete next.reason; break;
        default: return state;
    }
    return snapshot(next);
}
export function createDirectFileResumeState(offer, options, resume) {
    const state = createDirectFileState(offer, options), pair = directFileResumePair(offer, resume?.request, resume?.ack, { now: options.now });
    if (!state || !pair) return null;
    return snapshot({ ...state, phase: 'connecting', sessionId: pair.request.sessionId, bytes: pair.request.bytes,
        connection: Object.freeze({ resumeEventId: pair.request.eventId, ackEventId: pair.ack.eventId }) });
}
export function observeDirectFileLocal(state, event) {
    if (!state || !event || terminal.has(state.phase)) return state;
    if (state.phase === 'failed' && event.type !== 'cancel') return state;
    const next = { ...state };
    if (event.type === 'metadata-submitted') next.metadataSubmitted = true;
    else if (event.type === 'accept' && state.role === 'recipient' && (!state.sessionId || state.stream && state.sessionId === event.sessionId)
        && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(event.sessionId || '')) {
        next.sessionId = event.sessionId; next.phase = 'connecting'; delete next.reason;
        if (state.stream && Number.isSafeInteger(event.startBlock) && event.startBlock >= 0 && event.startBlock <= state.offer.file.blockCount) {
            next.startBlock = event.startBlock;
            next.bytes = Math.min(state.offer.file.size, event.startBlock * state.offer.file.blockSize);
        }
    } else if (event.type === 'cancel') next.phase = 'cancelled';
    else if (event.type === 'decline' && state.role === 'recipient' && !state.sessionId) next.phase = 'declined';
    else if (event.type === 'source-missing') next.phase = 'waiting-source';
    else {
        if (!state.sessionId || event.sessionId !== state.sessionId) return state;
        if (event.type === 'failure' && ['connection_failed', 'invalid_frame', 'source_unavailable', 'metadata_unconfirmed', 'unsupported', 'checkpoint_unconfirmed', 'relay_required'].includes(event.reason)) {
            next.phase = 'failed'; next.reason = event.reason;
        }
        else if (event.type === 'channel-open' && state.phase === 'connecting') next.phase = 'transferring';
        else if (event.type === 'progress' && state.phase === 'transferring' && Number.isSafeInteger(event.bytes)
            && event.bytes >= state.bytes && event.bytes <= state.offer.file.size) next.bytes = event.bytes;
        else if (event.type === 'verify' && ['transferring', 'waiting-storage'].includes(state.phase) && state.bytes === state.offer.file.size) next.phase = 'verifying';
        else if (event.type === 'storage-failed' && state.role === 'recipient') next.phase = 'waiting-storage';
        else if (event.type === 'receiver-committed' && state.role === 'recipient' && state.phase === 'verifying'
            && (state.stream ? event.rootDigest === state.offer.file.rootDigest : event.digest === state.offer.file.digest)
            && event.size === state.offer.file.size) { next.phase = 'saved'; next.received = true; }
        else if (event.type === 'sent' && state.role === 'sender' && state.phase === 'transferring' && state.bytes === state.offer.file.size) next.phase = 'awaiting-receipt';
        else if (event.type === 'disconnected' && !['awaiting-receipt', 'failed', 'waiting-storage', 'verifying'].includes(state.phase)) next.phase = 'connecting';
        else return state;
    }
    return snapshot(next);
}
