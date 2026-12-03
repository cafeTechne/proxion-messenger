// Explicit reconnect ownership. A journaled connection is consumed before a PC
// is opened and is never recreated by a new page owner after reload.
import { directFileControl, directFileResumeRequest, directFileResumeResponse, sameFilePrincipal,
    encodeDirectFileControl, DIRECT_RESUME_ATTEMPTS } from './direct-file-protocol.js';
import { verifyDirectFile, directFileDigest } from './direct-file-frames.js';

export function createDirectFileReconnect({ offer, self, store, publish, resolvePeer, loadSource, stopSession, installSession,
    current = () => true, canNegotiate = () => true, onStatus = () => {}, now = Date.now, uuid = () => crypto.randomUUID() }) {
    const recipient = sameFilePrincipal(self, offer.to), peer = recipient ? offer.from : offer.to;
    let epoch = 0, disposed = false, descriptor = null, chain = Promise.resolve(), pending = false, waiting = false, issue = null;
    const issued = new Map(), owner = () => !disposed && current() && !!directFileControl(offer, { now: now() });
    const notify = phase => { if (owner()) { try { onStatus(phase); } catch { /* Presentation cannot change connection ownership. */ } } };
    const serial = task => {
        const result = chain.then(task); chain = result.catch(() => {}); return result;
    };
    function begin() {
        const stamp = ++epoch, live = () => owner() && stamp === epoch && (descriptor?.started || canNegotiate());
        descriptor = null; issued.clear(); pending = false; waiting = false; issue = null; stopSession(); return live;
    }
    function make(kind, data, expiresAt = offer.expiresAt) {
        const stamp = now(), value = directFileControl({ v: 2, kind, eventId: uuid(), transferId: offer.transferId,
            offerEventId: offer.eventId, conversationId: offer.conversationId, from: self, to: peer,
            createdAt: stamp, expiresAt: Math.min(expiresAt, offer.expiresAt, stamp + 120000), ...data }, { now: stamp });
        if (!value) throw Error('Invalid reconnect control'); return value;
    }
    async function transmit() {
        const d = descriptor; if (!d?.live() || d.started || d.request.expiresAt <= now()) return { ok: false, reason: 'interrupted' };
        const value = recipient ? d.request : d.response;
        const result = await publish(value); if (!d.live()) return { ok: false, reason: 'context_changed' };
        pending = result?.ok !== true;
        if (pending) { notify('waiting-reconnect'); return { ok: false, reason: 'metadata_unconfirmed' }; }
        if (recipient) { waiting = true; notify('waiting-reconnect'); return { ok: true }; }
        if (d.response.kind === 'resume-refuse') { issue = d.response.reason; waiting = false; notify('failed'); return { ok: true }; }
        d.started = true; waiting = false;
        d.session = installSession({ request: d.request, ack: d.response }, d.live);
        const ok = await d.session.startResume();
        if (d.live() && !ok) { issue = 'resume_failed'; notify('failed'); }
        return { ok };
    }
    function request() {
        return serial(async () => {
            if (!recipient || !owner() || !canNegotiate()) return { ok: false, reason: 'unavailable' };
            try {
                const destination = await resolvePeer(peer.webId);
                if (!owner()) return { ok: false, reason: 'context_changed' };
                if (destination?.version !== 1 || destination.resumeVersion !== 1 || !sameFilePrincipal(destination.principal, peer)) return { ok: false, reason: 'resume_unsupported' };
                const live = begin(), args = { offer, self, current: live }, inventory = await store.reconnects.inspect(args);
                if (inventory.latest?.attempt >= DIRECT_RESUME_ATTEMPTS) return { ok: false, reason: 'resume_limit' };
                await store.checkpoints.begin({ ...args, accept: inventory.accept });
                const prefix = await store.checkpoints.load(args);
                if (!live() || prefix.complete) return { ok: false, reason: 'unavailable' };
                const value = make('resume', { sessionId: inventory.accept.sessionId, attempt: (inventory.latest?.attempt || 0) + 1,
                    bytes: prefix.bytes, prefixDigest: prefix.prefixDigest });
                await store.reconnects.request({ ...args, control: value });
                if (!live()) return { ok: false, reason: 'context_changed' };
                descriptor = { request: value, response: null, prefix: prefix.blob, live, started: false };
                issued.set(value.eventId, encodeDirectFileControl(value)); waiting = true; notify('waiting-reconnect');
                return await transmit();
            } catch (error) {
                issue = ['resume_limit', 'control_full', 'checkpoint_full'].includes(error.code) ? error.code : 'resume_failed'; notify('interrupted');
                return { ok: false, reason: issue };
            }
        });
    }
    function receive(value, from) {
        return serial(async () => {
            const control = directFileControl(value, { now: now() });
            if (!owner() || !canNegotiate() || !control || !sameFilePrincipal(from, peer) || !sameFilePrincipal(control.from, peer) || !sameFilePrincipal(control.to, self)) return false;
            if (control.kind === 'resume-signal') {
                const d = descriptor;
                if (!d?.live() || d.request.eventId !== control.resumeEventId) return true;
                if (!d.response) return false; // A queued signal may precede its ACK.
                if (d.response.eventId !== control.ackEventId || d.response.kind !== 'resume-accept') return true;
                if (!d.started) return false;
                await d.session.receive(control, from); return true;
            }
            if (!recipient && control.kind === 'resume') {
                const requestControl = directFileResumeRequest(offer, control, { now: now() }); if (!requestControl) return false;
                if (descriptor?.live() && descriptor.request.eventId === control.eventId) {
                    if (!descriptor.started) await transmit(); return true;
                }
                const negotiating = () => owner() && canNegotiate();
                const inventory = await store.reconnects.inspect({ offer, self, current: negotiating });
                if (control.sessionId !== inventory.accept.sessionId) return true;
                if (inventory.latest && control.attempt <= inventory.latest.attempt) return true;
                const blob = await loadSource({ current: negotiating });
                let refusal = null;
                if (!await verifyDirectFile(blob, offer.file, negotiating)) refusal = 'source_missing';
                else if (await directFileDigest(await blob.slice(0, control.bytes).arrayBuffer()) !== control.prefixDigest) refusal = 'prefix_changed';
                if (!negotiating()) return false;
                const live = begin(), response = make(refusal ? 'resume-refuse' : 'resume-accept', { sessionId: control.sessionId,
                    attempt: control.attempt, resumeEventId: control.eventId,
                    ...(refusal ? { reason: refusal } : { bytes: control.bytes, prefixDigest: control.prefixDigest }) }, control.expiresAt);
                const saved = await store.reconnects.acknowledge({ offer, self, request: control, ack: response, current: live });
                if (!live() || !saved.fresh) return true;
                descriptor = { request: control, response, live, started: false };
                issued.set(response.eventId, encodeDirectFileControl(response)); pending = true; notify('waiting-reconnect');
                await transmit(); return true;
            }
            if (recipient && ['resume-accept', 'resume-refuse'].includes(control.kind)) {
                const d = descriptor;
                if (!d?.live() || d.request.eventId !== control.resumeEventId) return true;
                if (d.response) return true;
                if (!directFileResumeResponse(offer, d.request, control, { now: now() })) return false;
                const saved = await store.reconnects.connect({ offer, self, request: d.request, ack: control, current: d.live });
                if (!d.live() || !saved.fresh) return true;
                d.response = control; pending = false; waiting = false;
                if (control.kind === 'resume-refuse') { issue = control.reason; notify('failed'); return true; }
                d.started = true;
                d.session = installSession({ request: d.request, ack: control, prefix: saved.prefix }, d.live);
                if (!await d.session.startResume() && d.live()) { issue = 'resume_failed'; notify('failed'); }
                return true;
            }
            return false;
        });
    }
    function tick() {
        if (descriptor && !descriptor.started && descriptor.request.expiresAt <= now() && owner()) {
            epoch++; descriptor = null; pending = false; waiting = false; issue = 'resume_failed'; stopSession(); notify('interrupted');
        }
    }
    return { request, receive, retry: () => serial(transmit), tick,
        snapshot: () => ({ reconnectPending: pending, reconnectWaiting: waiting, reconnectIssue: issue }),
        authorizes: control => owner() && descriptor?.live() && issued.get(control.eventId) === encodeDirectFileControl(control, { now: now() }),
        dispose() { disposed = true; epoch++; descriptor?.session?.dispose(); descriptor = null; issued.clear(); pending = false; waiting = false; } };
}
