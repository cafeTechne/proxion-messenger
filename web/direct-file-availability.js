// A short-lived observation from the original sender. This helper neither owns
// a byte session nor grants a recipient permission to serve a different peer.
import { directFileControl, decodeDirectFileControl, encodeDirectFileControl, directFileScope,
    sameFilePrincipal, DIRECT_SOURCE_LEASE_MS } from './direct-file-protocol.js';
import { verifyDirectFile } from './direct-file-frames.js';
import { DIRECT_SOURCE_REPORT_LIMIT } from './direct-file-db.js';

export function createDirectFileAvailability({ offer, self, publish, loadSource, resolvePeer, current = () => true,
    canPublish = () => false, onChange = () => {}, now = Date.now, uuid = () => crypto.randomUUID() }) {
    const sender = sameFilePrincipal(self, offer.from), recipient = sameFilePrincipal(self, offer.to), peer = sender ? offer.to : offer.from, scope = directFileScope(self, peer);
    let latest = null, pending = null, stamp = '', disposed = false, updating = null;
    const issued = new Map(), reportIds = new Set(), owner = () => !disposed && (sender || recipient) && current();
    const live = () => owner() && !!directFileControl(offer, { now: now() });
    function lease(value, { historical = false } = {}) {
        const report = directFileControl(value, { now: now(), allowExpired: historical });
        return report?.kind === 'lease' && report.transferId === offer.transferId && report.offerEventId === offer.eventId
            && report.conversationId === offer.conversationId && sameFilePrincipal(report.from, offer.from) && sameFilePrincipal(report.to, offer.to)
            && report.expiresAt <= offer.expiresAt ? report : null;
    }
    const newer = (a, b) => !b || a.createdAt > b.createdAt || a.createdAt === b.createdAt && a.eventId.localeCompare(b.eventId) > 0;
    function snapshot() {
        const report = latest && live() && lease(latest), unconfirmed = pending && live() && lease(pending);
        return { sourceStatus: report ? report.available && report.leaseUntil > now() ? 'available' : report.available ? 'unknown' : 'unavailable' : 'unknown',
            sourceReportKnown: owner() && !!(latest || pending), sourceReportUntil: report ? report.available ? report.leaseUntil : report.expiresAt : 0,
            availabilityPending: !!unconfirmed, availabilityEventId: unconfirmed?.eventId || null, availabilityLimited: sender && reportIds.size >= DIRECT_SOURCE_REPORT_LIMIT };
    }
    function changed() {
        const value = JSON.stringify(snapshot());
        if (value !== stamp) { stamp = value; if (owner()) { try { onChange(); } catch { /* The journals retain ownership. */ } } }
    }
    function restore({ outgoing = [], incoming = [] } = {}) {
        if (!owner()) return;
        latest = null; pending = null; reportIds.clear();
        for (const row of sender ? outgoing : incoming) {
            if (row.scope !== scope || row.kind !== 'lease' || !sender && !['ready', 'applied'].includes(row.state)) continue;
            const report = lease(decodeDirectFileControl(row.text, { now: now(), allowExpired: true }), { historical: true });
            if (!report || row.id !== report.eventId) continue;
            if (sender) reportIds.add(report.eventId);
            if (sender && row.state === 'pending') { if (newer(report, pending)) pending = report; }
            else if ((!sender || row.state === 'submitted') && newer(report, latest)) latest = report;
        }
        changed();
    }
    function receive(value, from) {
        if (sender || !live() || !sameFilePrincipal(from, offer.from)) return false;
        const report = lease(value); if (!report) return false;
        if (newer(report, latest)) latest = report;
        changed(); return true;
    }
    function authorizes(value) {
        if (!live() || !sender || !canPublish()) return false;
        const report = lease(value); if (!report) return false;
        const text = encodeDirectFileControl(report, { now: now() });
        return issued.get(report.eventId) === text || pending?.eventId === report.eventId && encodeDirectFileControl(pending, { now: now() }) === text;
    }
    async function verifySource(value, callerCurrent = () => true) {
        const active = () => live() && canPublish() && callerCurrent();
        if (!authorizes(value) || !active()) return false;
        const source = await loadSource({ current: active });
        return await verifyDirectFile(source, offer.file, active) && active();
    }
    async function transmit(report, callerCurrent) {
        const active = () => live() && canPublish() && callerCurrent();
        if (!active()) return { ok: false, reason: 'context_changed' };
        const result = await publish(report, { current: active });
        if (!active()) return { ok: false, reason: 'context_changed' };
        if (result?.ok) { if (newer(report, latest)) latest = report; if (pending?.eventId === report.eventId) pending = null; }
        changed();
        return result?.ok ? { ok: true } : { ok: false, reason: result?.reason === 'source_unavailable' ? 'source_missing'
            : ['control_full', 'availability_limit'].includes(result?.reason) ? result.reason : result?.reason === 'storage_or_transport_failed' ? 'storage_failed' : 'metadata_unconfirmed' };
    }
    function update({ current: callerCurrent = () => true, retry = false } = {}) {
        if (updating) return updating;
        const active = () => live() && sender && canPublish() && callerCurrent();
        const run = (async () => {
            if (!active()) return { ok: false, reason: 'unavailable' };
            let destination;
            try { destination = await resolvePeer(peer.webId); } catch { destination = null; }
            if (!active()) return { ok: false, reason: 'context_changed' };
            if (destination?.version !== 1 || destination.availabilityVersion !== 1 || !sameFilePrincipal(destination.principal, peer)) return { ok: false, reason: 'availability_unsupported' };
            if (pending && lease(pending)) return transmit(pending, callerCurrent);
            if (retry) return { ok: false, reason: 'availability_expired' };
            const source = await loadSource({ current: active }), available = await verifyDirectFile(source, offer.file, active);
            if (!active()) return { ok: false, reason: 'context_changed' };
            if (latest && lease(latest) && latest.available === available) return { ok: true };
            if (reportIds.size >= DIRECT_SOURCE_REPORT_LIMIT) return { ok: false, reason: 'availability_limit' };
            const time = Math.max(now(), (latest?.createdAt ?? -1) + 1, (pending?.createdAt ?? -1) + 1), report = lease({ v: 1, kind: 'lease', eventId: uuid(), transferId: offer.transferId, offerEventId: offer.eventId,
                conversationId: offer.conversationId, from: offer.from, to: offer.to, createdAt: time,
                expiresAt: Math.min(time + DIRECT_SOURCE_LEASE_MS, offer.expiresAt), available,
                leaseUntil: available ? Math.min(time + DIRECT_SOURCE_LEASE_MS, offer.expiresAt) : time });
            if (!report) return { ok: false, reason: 'expired' };
            issued.clear(); issued.set(report.eventId, encodeDirectFileControl(report, { now: now() })); reportIds.add(report.eventId); pending = report; changed();
            return transmit(report, callerCurrent);
        })().catch(() => ({ ok: false, reason: active() ? 'storage_failed' : 'context_changed' }));
        updating = run; run.finally(() => { if (updating === run) updating = null; }); return run;
    }
    return { restore, receive, update, verifySource, authorizes, snapshot, tick: changed,
        dispose() { disposed = true; issued.clear(); reportIds.clear(); pending = null; latest = null; } };
}
