// Explicit recovery from the recipient's verified copy. This owns a new grant
// and connection; the original offer, message and delivery receipt never change.
import { directFileControl, decodeDirectFileControl, encodeDirectFileControl, sameFilePrincipal,
    directFileScope, DIRECT_RECOVERY_ATTEMPTS } from './direct-file-protocol.js';
import { directRepairRequest, directRepairResponse, repairBinding, directRepairSession, repairToSession, sessionToRepair } from './direct-file-repair-protocol.js';
import { createDirectFileOutbox } from './direct-file-outbox.js';
import { createDirectFileSession } from './direct-file-session.js';
import { verifyDirectFile, directFileDigest } from './direct-file-frames.js';

export function createDirectFileRepair({ offer, self, epoch, store, sendProtected, resolvePeer, loadSource, captureHistory, historyCurrent,
    commitFile, current: ownerCurrent = () => true, onChange = () => {}, PC, rtcConfiguration, allowRelay = false, now = Date.now, uuid = () => crypto.randomUUID(), sessionFactory = createDirectFileSession,
    pqPeer = () => false, route = null }) {
    const requester = sameFilePrincipal(self, offer.from), peer = requester ? offer.to : offer.from, scope = directFileScope(self, peer);
    const supported = typeof captureHistory === 'function' && typeof historyCurrent === 'function' && typeof commitFile === 'function';
    let disposed = false, generation = 0, row = null, request = null, response = null, session = null, pair = null, witness = null;
    let phase = 'idle', busy = 0, info = null, checkpoint = null, damaged = false, pending = null, refreshing = null, saveCurrent = null;
    const issued = new Map(), storedCompletions = new Set(), owner = () => !disposed && supported && ownerCurrent() && (requester || sameFilePrincipal(self, offer.to));
    const notify = () => { if (owner()) { try { onChange(); } catch { /* Custody is independent of presentation. */ } } };
    const liveGrant = () => owner() && !!response && response.kind === 'repair-grant' && response.expiresAt > now() && !row?.closed;
    function stop() { generation++; const old = session; session = null; pair = null; old?.dispose(); }
    function make(kind, data, base = request) {
        const stamp = now(), value = directFileControl({ v: 3, kind, eventId: uuid(), transferId: base.transferId, originalTransferId: offer.transferId,
            offerEventId: offer.eventId, receiptEventId: base.receiptEventId, conversationId: offer.conversationId, from: self, to: peer,
            createdAt: stamp, expiresAt: Math.min(base.expiresAt, stamp + 120000), ...data }, { now: stamp });
        if (!value) throw Error('Invalid file recovery control'); issued.set(value.eventId, encodeDirectFileControl(value)); return value;
    }
    const publisher = createDirectFileOutbox({ store, now, sendProtected,
        getContext: () => ({ ready: owner(), self, peer, epoch, peerVersion: 1 }),
        authorize: async value => {
            if (!owner() || value.v !== 3 || !request || !repairBinding(request, value)) return false;
            const text = encodeDirectFileControl(value), known = issued.get(value.eventId) === text
                || [row?.requestText, row?.responseText, row?.cancelText].includes(text);
            if (value.kind === 'repair-request') return requester && known;
            if (value.kind === 'repair-cancel') return known;
            if (value.kind === 'repair-refuse') return !requester && known;
            // After a reload, a requester may resend the completion it recorded
            // when the file was committed; nothing else can be resent unsessioned.
            if (value.kind === 'repair-complete' && requester && !session) return storedCompletions.has(text);
            if (value.kind === 'repair-grant') {
                if (requester || !known || row?.closed) return false;
                const active = () => owner() && request?.transferId === value.transferId && !row?.closed;
                const blob = await loadSource({ current: active });
                return await verifyDirectFile(blob, offer.file, active) && await directFileDigest(await blob.slice(0, request.bytes).arrayBuffer()) === request.prefixDigest && active();
            }
            const translated = pair && repairToSession(pair, value);
            return liveGrant() && !!translated && !!session?.authorizes(translated);
        },
    });
    async function compatible(active) {
        const destination = await resolvePeer(peer.webId).catch(() => null);
        return active() && destination?.version === 1 && destination.recoveryVersion === 1 && sameFilePrincipal(destination.principal, peer);
    }
    async function refresh() {
        if (!owner()) return false; if (refreshing) return refreshing;
        const job = (async () => {
            try {
                const data = await store.repairs.inspect({ offer, self, current: owner });
                if (!owner()) return false; info = data;
                try { checkpoint = requester ? await store.repairs.load({ offer, self, current: owner }) : null; damaged = false; }
                catch { checkpoint = data.checkpoint || null; damaged = true; }
                if (!session) {
                    row = data.rows.sort((a, b) => decodeDirectFileControl(a.requestText, { allowExpired: true }).attempt - decodeDirectFileControl(b.requestText, { allowExpired: true }).attempt).at(-1) || null;
                    request = row ? decodeDirectFileControl(row.requestText, { allowExpired: true }) : null;
                    response = row?.responseText ? decodeDirectFileControl(row.responseText, { allowExpired: true }) : null;
                    if (row) {
                        // A requester creates its completion only after the file is
                        // committed, so even an unsent one proves restoration; a
                        // source needs the requester's received completion.
                        storedCompletions.clear();
                        const completedByControl = !row.cancelText && [...(requester ? data.outgoing : data.incoming)].filter(item => {
                            const parsed = decodeDirectFileControl(item.text, { allowExpired: true });
                            return parsed?.kind === 'repair-complete' && repairBinding(request, parsed)
                                && parsed.digest === offer.file.digest && parsed.size === offer.file.size
                                && (requester ? ['pending', 'submitted'].includes(item.state) : ['ready', 'applied'].includes(item.state));
                        }).map(item => { if (requester) storedCompletions.add(item.text); return item; }).length > 0;
                        const completed = row.outcome === 'restored' || row.outcome === 'served' ? row.outcome
                            : completedByControl ? (requester ? 'restored' : 'served') : null;
                        phase = response?.kind === 'repair-refuse' && row.closed ? 'declined'
                            : completed || (row.closed ? 'cancelled'
                                : request.expiresAt <= now() || row.used ? 'interrupted' : response ? 'permission' : requester ? 'requested' : 'consent');
                    }
                    if (requester && phase === 'interrupted' && row && !row.closed && row.used && response?.kind === 'repair-grant'
                        && await restoredOnDisk()) {
                        // Reloaded after the file was committed but before its
                        // completion was stored: the file itself is the evidence.
                        phase = 'restored';
                        await confirmRestored(data);
                        if (!owner()) return false;
                    }
                    pending = data.outgoing.flatMap(item => {
                        const value = decodeDirectFileControl(item.text);
                        return value?.v === 3 && value.originalTransferId === offer.transferId && value.transferId === request?.transferId && item.state === 'pending'
                            && ['repair-request', 'repair-grant', 'repair-refuse', 'repair-cancel', 'repair-complete'].includes(value.kind) ? [value] : [];
                    }).sort((a, b) => b.createdAt - a.createdAt)[0] || null;
                }
                notify(); return true;
            } catch { info = null; return false; }
        })().finally(() => { if (refreshing === job) refreshing = null; }); refreshing = job; return job;
    }
    async function restoredOnDisk() {
        try {
            const blob = await loadSource({ current: owner });
            return !!blob && owner() && await verifyDirectFile(blob, offer.file, owner);
        } catch { return false; }
    }
    // Records the outcome, and tells the source while its grant still allows it
    // (stored in the outbox first, so Retry can resend it after another reload).
    async function confirmRestored(data) {
        const grant = response, original = request;
        if (grant.expiresAt > now() && !data.outgoing.some(item => decodeDirectFileControl(item.text, { allowExpired: true })?.kind === 'repair-complete')) {
            try {
                const value = make('repair-complete', { grantEventId: grant.eventId, size: offer.file.size, digest: offer.file.digest }, grant);
                storedCompletions.add(encodeDirectFileControl(value));
                await publish(value);
            } catch { /* Retry resends it. */ }
        }
        try { row = await store.repairs.close({ offer, self, request: original, outcome: 'restored', current: owner }); } catch { /* Re-derived on the next refresh. */ }
    }
    async function publish(value, active = owner) {
        const result = await publisher.publish(value, { current: active });
        if (!active()) return { ok: false, reason: 'context_changed' };
        pending = result.ok ? null : value; notify();
        return result.ok ? { ok: true } : { ok: false, reason: result.reason === 'control_full' ? 'control_full' : 'metadata_unconfirmed' };
    }
    async function start(value, active) {
        const consumed = await store.repairs.consume({ offer, self, request, grant: value, current: active });
        if (!active() || !consumed.fresh || value.kind !== 'repair-grant') return consumed.fresh;
        row = consumed.row; response = value; pair = directRepairSession(offer, request, response);
        if (!witness) witness = await captureHistory({ current: active });
        if (!witness || !active()) { phase = 'interrupted'; notify(); return false; }
        const token = generation, granted = () => owner() && token === generation && liveGrant() && historyCurrent(witness) && (!saveCurrent || saveCurrent());
        const originalRequest = request, originalGrant = response, mapping = pair;
        const args = { offer, self, request: originalRequest, grant: originalGrant };
        const live = route ? route() : { rtcConfiguration, allowRelay };
        session = sessionFactory({ offer: mapping.offer, self, authenticatedFrom: mapping.offer.from, current: granted, now, PC, rtcConfiguration: live.rtcConfiguration, allowRelay: live.allowRelay, pqPeer,
            resume: { request: mapping.request, ack: mapping.ack, ...(requester ? { prefix: (await store.repairs.load({ offer, self, current: granted }))?.blob || new Blob([]) } : {}) },
            publish: async control => {
                const wire = sessionToRepair(originalRequest, originalGrant, control);
                return wire ? publish(wire, granted) : { ok: false };
            },
            loadSource: async ({ current }) => loadSource({ current }),
            journal: requester ? { append: ({ frame, current }) => store.repairs.append({ ...args, frame, current }),
                finish: ({ end, current }) => store.repairs.finish({ ...args, synthetic: mapping, end, current }),
                drop: ({ current }) => store.repairs.drop({ offer, self, current }) } : null,
            commitReceived: async ({ blob, current }) => {
                if (!await commitFile(blob, witness, current)) throw Error('File restoration not committed');
                checkpoint = null;
                return { committed: true, transferId: mapping.offer.transferId, offerEventId: mapping.offer.eventId,
                    sessionId: mapping.request.sessionId, digest: offer.file.digest, size: offer.file.size };
            },
            onState: state => {
                if (token !== generation || !owner()) return;
                phase = state.received ? 'restored' : state.delivered ? 'served' : state.phase === 'waiting-storage' ? 'waiting-storage'
                    : state.phase === 'failed' ? 'interrupted' : state.phase;
                if (state.checkpointPresent) checkpoint = { ...(checkpoint || {}), bytes: state.checkpointBytes, ended: state.checkpointComplete };
                if ((state.received && !state.receiptPending || state.delivered) && !row?.closed) {
                    const outcome = state.received ? 'restored' : 'served';
                    store.repairs.close({ offer, self, request: originalRequest, outcome, current: owner }).then(saved => { if (token === generation) { row = saved; notify(); } }).catch(() => {});
                }
                notify();
            },
        });
        phase = 'connecting'; notify(); return await session.startResume();
    }
    async function requestRecovery(callerCurrent) {
        if (!requester || !owner()) return { ok: false, reason: 'unavailable' };
        if (!await refresh() || !callerCurrent()) return { ok: false, reason: 'context_changed' };
        if (damaged || checkpoint?.ended) return { ok: false, reason: 'repair_checkpoint_failed' };
        if (info.attempt >= DIRECT_RECOVERY_ATTEMPTS) return { ok: false, reason: 'repair_limit' };
        if (request && !row.closed) { const stopped = await cancel(callerCurrent); if (!stopped.ok) return stopped; }
        stop(); const token = generation, active = () => owner() && token === generation && callerCurrent();
        if (!await compatible(active)) return { ok: false, reason: 'repair_unsupported' };
        witness = await captureHistory({ current: active }); if (!witness || !active()) return { ok: false, reason: 'context_changed' };
        const prefix = await store.repairs.load({ offer, self, current: active });
        const stamp = now(), id = uuid();
        request = directFileControl({ v: 3, kind: 'repair-request', eventId: id, transferId: id, originalTransferId: offer.transferId,
            offerEventId: offer.eventId, receiptEventId: info.receipt.eventId, conversationId: offer.conversationId, from: self, to: peer,
            createdAt: stamp, expiresAt: stamp + 120000, attempt: info.attempt + 1, bytes: prefix?.bytes || 0,
            prefixDigest: prefix?.prefixDigest || await directFileDigest(new ArrayBuffer(0)) }, { now: stamp });
        if (!active()) return { ok: false, reason: 'context_changed' };
        response = null; phase = 'preparing';
        row = await store.repairs.request({ offer, self, control: request, current: active });
        phase = 'requested';
        checkpoint = { ...(prefix || {}), bytes: request.bytes, ended: false }; issued.set(request.eventId, encodeDirectFileControl(request));
        return publish(request, active);
    }
    async function decide(allow, callerCurrent, requestId) {
        if (requester || !owner()) return { ok: false, reason: 'unavailable' };
        if (!await refresh() || !request || row.closed || response || session) return { ok: false, reason: 'unavailable' };
        if (requestId !== request.transferId) return { ok: false, reason: 'context_changed' };
        const token = generation, active = () => owner() && token === generation && callerCurrent();
        if (!await compatible(active)) return { ok: false, reason: 'repair_unsupported' };
        let refusal = null;
        if (allow) {
            witness = await captureHistory({ current: active });
            const blob = await loadSource({ current: active });
            if (!witness || !await verifyDirectFile(blob, offer.file, active)) refusal = 'source_missing';
            else if (await directFileDigest(await blob.slice(0, request.bytes).arrayBuffer()) !== request.prefixDigest) refusal = 'prefix_changed';
        }
        if (!active()) return { ok: false, reason: 'context_changed' };
        const grant = allow && !refusal;
        const value = make(grant ? 'repair-grant' : 'repair-refuse', grant ? { bytes: request.bytes, prefixDigest: request.prefixDigest } : { reason: refusal || 'declined' });
        row = await store.repairs.respond({ offer, self, request, control: value, current: active }); response = value;
        const result = await publish(value, active);
        if (result.ok && grant) await start(value, active); else if (!grant) phase = 'declined';
        notify(); return result.ok && refusal ? { ok: false, reason: refusal } : result;
    }
    async function cancel(callerCurrent = () => true) {
        if (['restored', 'served'].includes(phase)) return { ok: false, reason: 'unavailable' };
        const target = request; stop(); phase = 'cancelled'; notify();
        const active = () => owner() && callerCurrent();
        const data = await store.repairs.inspect({ offer, self, current: active }), actual = data.rows.find(value => value.id === target?.transferId);
        if (!actual) return { ok: true };
        row = actual; request = decodeDirectFileControl(actual.requestText, { allowExpired: true });
        response = actual.responseText ? decodeDirectFileControl(actual.responseText, { allowExpired: true }) : null;
        const value = actual.cancelText ? decodeDirectFileControl(actual.cancelText) : request.expiresAt > now()
            ? make('repair-cancel', { grantEventId: response?.kind === 'repair-grant' ? response.eventId : null }) : null;
        row = await store.repairs.close({ offer, self, request, control: value, current: active });
        return value ? publish(value, active) : { ok: true };
    }
    async function retry(callerCurrent) {
        if (session?.snapshot().receiptPending) return { ok: await session.retryReceipt() };
        if (!await refresh() || !pending) return { ok: false, reason: 'unavailable' };
        const active = () => owner() && callerCurrent();
        if (!await compatible(active)) return { ok: false, reason: 'repair_unsupported' };
        const value = pending; witness = await captureHistory({ current: active });
        const result = await publish(value, active);
        if (result.ok && value.kind === 'repair-grant' && !row.used && !row.closed) await start(value, active);
        if (result.ok && value.kind === 'repair-complete' && requester && request && !row?.closed) {
            row = await store.repairs.close({ offer, self, request, outcome: 'restored', current: active }); notify();
        }
        return result;
    }
    async function finish(callerCurrent) {
        const active = () => owner() && callerCurrent();
        if (!requester || !active()) return { ok: false, reason: 'unavailable' };
        if (session?.snapshot().phase === 'waiting-storage' && liveGrant()) {
            saveCurrent = callerCurrent;
            try { return { ok: await session.retryCommit() }; }
            finally { if (!callerCurrent()) { stop(); phase = 'interrupted'; } saveCurrent = null; notify(); }
        }
        const saved = await store.repairs.load({ offer, self, current: active });
        if (!saved?.ended) return { ok: false, reason: 'repair_checkpoint_failed' };
        const expected = await captureHistory({ current: active });
        if (!expected || !await commitFile(saved.blob, expected, active)) return { ok: false, reason: 'storage_failed' };
        await store.repairs.drop({ offer, self, current: active }); checkpoint = null; phase = 'restored';
        if (request) row = await store.repairs.close({ offer, self, request, outcome: 'restored', current: active }); notify(); return { ok: true };
    }
    async function receive(value, from) {
        if (!owner() || value.v !== 3 || !sameFilePrincipal(from, peer) || value.originalTransferId !== offer.transferId) return false;
        if (value.kind === 'repair-request') {
            if (requester) return true;
            const saved = await store.repairs.receiveRequest({ offer, self, control: value, current: owner });
            if (!session) { row = saved; request = value; response = saved.responseText ? decodeDirectFileControl(saved.responseText) : null; phase = response ? 'interrupted' : 'consent'; }
            notify(); return true;
        }
        if (!request || !repairBinding(request, value)) { await refresh(); if (!request || !repairBinding(request, value)) return true; }
        if (row?.closed) return true;
        if (value.kind === 'repair-cancel') {
            if (response && value.grantEventId !== null && response.eventId !== value.grantEventId) return true;
            stop(); row = await store.repairs.close({ offer, self, request, current: owner }); phase = 'cancelled'; notify(); return true;
        }
        if (requester && ['repair-grant', 'repair-refuse'].includes(value.kind)) {
            if (!directRepairResponse(request, value)) return true;
            if (value.kind === 'repair-refuse') { const saved = await store.repairs.consume({ offer, self, request, grant: value, current: owner }); row = saved.row; response = value; phase = 'declined'; notify(); return true; }
            if (session) return true;
            await start(value, owner); return true;
        }
        if (['repair-signal', 'repair-complete'].includes(value.kind)) {
            if (!session || !pair) return row?.used === true;
            const translated = repairToSession(pair, value); if (!translated) return true;
            await session.receive(translated, from); return true;
        }
        return true;
    }
    function snapshot() {
        const data = session?.snapshot(), running = !!session && liveGrant() && !data.disposed && !['saved', 'delivered', 'failed', 'cancelled', 'waiting-storage'].includes(data.phase);
        return { recoveryEligible: !!info, recoveryRequester: requester, recoveryPhase: phase, recoveryBusy: busy > 0 || running,
            recoveryPending: !!pending && pending.expiresAt > now() || !!data?.receiptPending && liveGrant(),
            recoveryRequestLive: !!row && row.id === request?.transferId && request.expiresAt > now() && !row.closed && !['restored', 'served'].includes(phase),
            recoveryCanApprove: !requester && !!row && row.id === request?.transferId && request.expiresAt > now() && !row.closed && !response && !session,
            recoveryCheckpointPresent: !!checkpoint, recoveryCheckpointBytes: data?.checkpointBytes ?? checkpoint?.bytes ?? 0,
            recoveryCheckpointComplete: data?.checkpointComplete === true || checkpoint?.ended === true,
            recoveryCheckpointDamaged: damaged, recoveryAttempts: Math.max(info?.attempt || 0, request?.attempt || 0), recoveryBytes: data?.bytes || 0,
            recoveryRequestId: request?.transferId || null, recoveryIssue: response?.kind === 'repair-refuse' ? response.reason : null,
            recoveryRoute: running ? (data?.route || 'unknown') : 'unknown' };
    }
    async function action(name, { current: callerCurrent = () => true, requestId } = {}) {
        if (!owner() || !callerCurrent() || busy && name !== 'repair-stop') return { ok: false, reason: 'unavailable' };
        busy++; notify();
        try {
            if (name === 'recover') return await requestRecovery(callerCurrent);
            if (name === 'repair-allow') return await decide(true, callerCurrent, requestId);
            if (name === 'repair-decline') return await decide(false, callerCurrent, requestId);
            if (name === 'repair-stop') return await cancel(callerCurrent);
            if (name === 'repair-retry') return await retry(callerCurrent);
            if (name === 'repair-save') return await finish(callerCurrent);
            if (name === 'repair-discard') {
                if (pending || session && liveGrant() && !session.snapshot().disposed && session.snapshot().phase !== 'waiting-storage') return { ok: false, reason: 'unavailable' };
                const cancelled = await cancel(callerCurrent); if (!cancelled.ok) return cancelled;
                await store.repairs.drop({ offer, self, current: () => owner() && callerCurrent() }); checkpoint = null; damaged = false; notify(); return { ok: true };
            }
            return { ok: false, reason: 'unavailable' };
        } catch (error) { return { ok: false, reason: error.code || (owner() && callerCurrent() ? 'repair_failed' : 'context_changed') }; }
        finally { busy--; notify(); }
    }
    return { refresh, receive, action, snapshot, available: supported,
        tick() {
            if (session && (!liveGrant() || witness && !historyCurrent(witness))) { stop(); if (!['restored', 'served'].includes(phase)) phase = 'interrupted'; notify(); }
            else if (!session && request?.expiresAt <= now() && ['requested', 'consent', 'permission'].includes(phase)) { phase = 'expired'; pending = null; notify(); }
        },
        dispose() { disposed = true; stop(); issued.clear(); } };
}
