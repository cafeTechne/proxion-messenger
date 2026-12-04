// The only outgoing API accepts validated control metadata and an existing
// protected-DM adapter. It cannot upload file bytes or choose a fallback route.
import { directFileControl, directFilePrincipal, directFileManifest, directFileScope, directFileConversation,
    sameFilePrincipal, encodeDirectFileControl, decodeDirectFileControl } from './direct-file-protocol.js';

export function createDirectFileOutbox({ getContext, store, sendProtected, authorize = () => false, verifyLeaseSource = null, now = Date.now }) {
    const jobs = new Map();
    function context(callerCurrent = () => true) {
        const value = getContext(), self = directFilePrincipal(value?.self), peer = directFilePrincipal(value?.peer);
        if (!value?.ready || value.peerVersion !== 1 || !self || !peer || self.webId === peer.webId || !['string', 'number'].includes(typeof value.epoch)) return null;
        Object.freeze(self); Object.freeze(peer);
        const scope = directFileScope(self, peer), epoch = value.epoch;
        return { self, peer, scope, epoch, current: () => {
            const live = getContext();
            return callerCurrent() && !!live?.ready && live.peerVersion === 1 && live.epoch === epoch && sameFilePrincipal(live.self, self) && sameFilePrincipal(live.peer, peer);
        } };
    }
    const fail = reason => ({ ok: false, reason });
    async function attempt(control, ctx) {
        try {
            if (!ctx.current() || control.conversationId !== await directFileConversation(ctx.self, ctx.peer) || !ctx.current()) return fail('context_changed');
            if (!sameFilePrincipal(control.from, ctx.self) || !sameFilePrincipal(control.to, ctx.peer)) return fail('wrong_destination');
            if (control.kind === 'offer' || control.kind === 'lease' && control.available && !verifyLeaseSource) {
                const source = await store.source(ctx.scope, control.transferId, ctx.current);
                if (!ctx.current()) return fail('context_changed');
                if (!source || control.kind === 'offer' && JSON.stringify(directFileManifest(source.file)) !== JSON.stringify(directFileManifest(control.file))) return fail('source_unavailable');
            }
            if (control.kind !== 'offer' && await authorize(control, ctx) !== true) return fail('not_authorized');
            if (control.kind === 'lease' && control.available && verifyLeaseSource && await verifyLeaseSource(control, ctx) !== true) return fail('source_unavailable');
            if (!ctx.current()) return fail('context_changed');
            const text = encodeDirectFileControl(control, { now: now() });
            let row = await store.control(ctx.scope, control.eventId, ctx.current);
            if (row && row.text !== text) return fail('event_conflict');
            if (!row) row = await store.putControl(ctx.scope, text, ctx.current);
            if (!ctx.current()) return fail('context_changed');
            if (row.state === 'submitted') return { ok: true, state: 'submitted' };
            if (!directFileControl(control, { now: now() })) return fail('expired');
            if (typeof sendProtected !== 'function') return fail('transport_unavailable');
            // The adapter must deduplicate this event ID and retain its original
            // encrypted envelope across a lost acknowledgement or local failure.
            const result = await sendProtected({ id: control.eventId, transferId: control.transferId,
                text, self: ctx.self, peer: ctx.peer, current: ctx.current });
            if (!ctx.current()) return fail('context_changed');
            if (result?.accepted !== true || result.id !== control.eventId) return fail('unconfirmed');
            await store.submitted(ctx.scope, control.eventId, ctx.current);
            return ctx.current() ? { ok: true, state: 'submitted' } : fail('context_changed');
        } catch (error) { return fail(ctx.current() ? ['control_full', 'availability_limit'].includes(error.code) ? error.code : 'storage_or_transport_failed' : 'context_changed'); }
    }
    function publish(value, options = {}) {
        const ctx = context(options.current), control = directFileControl(value, { now: now() });
        if (!ctx || !control) return Promise.resolve(fail('invalid'));
        const id = JSON.stringify([ctx.scope, ctx.epoch, control.eventId]);
        const text = encodeDirectFileControl(control, { now: now() });
        const existing = jobs.get(id);
        if (existing) return existing.text === text ? existing.promise : Promise.resolve(fail('event_conflict'));
        if (jobs.size >= 128) return Promise.resolve(fail('busy'));
        const promise = attempt(control, ctx).finally(() => { if (jobs.get(id)?.promise === promise) jobs.delete(id); });
        jobs.set(id, { promise, text }); return promise;
    }
    async function retry(eventId, options = {}) {
        const ctx = context(options.current); if (!ctx) return fail('context_changed');
        try {
            const row = await store.control(ctx.scope, eventId, ctx.current);
            if (!ctx.current()) return fail('context_changed');
            const control = row && decodeDirectFileControl(row.text, { now: now() });
            return control ? publish(control, options) : fail('expired_or_missing');
        } catch { return fail('storage_or_transport_failed'); }
    }
    return { publish, retry };
}
