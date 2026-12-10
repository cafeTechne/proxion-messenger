// A history marker describes a file; only exact verified local bytes can serve it.
import { directFileHistoryMatches } from './direct-file-records.js';
import { verifyDirectFile } from './direct-file-frames.js';

export async function directHistorySource(message, offer, self, current = () => true) {
    const encoded = message?.file?.data_b64;
    if (!current() || !directFileHistoryMatches(message, offer, self) || typeof encoded !== 'string'
        || encoded.length !== 4 * Math.ceil(offer.file.size / 3) || /[^A-Za-z0-9+/=]/.test(encoded)) return null;
    try {
        const text = atob(encoded);
        if (!current() || text.length !== offer.file.size || btoa(text) !== encoded) return null;
        const blob = new Blob([Uint8Array.from(text, character => character.charCodeAt(0))], { type: offer.file.mime });
        return await verifyDirectFile(blob, offer.file, current) ? blob : null;
    } catch { return null; }
}
const ended = new Set(['saved', 'delivered', 'failed', 'interrupted', 'cancelled', 'declined', 'expired']);
export function canReleaseDirectSource(item) {
    // A received large file lives only in this device's stream storage.
    if (item?.stream && item.role === 'recipient') {
        return item.phase === 'saved' && item.sourceAvailable === true && !item.busy && !item.receiptPending && !item.endPending;
    }
    return !!item?.retainedSource && ended.has(item.phase) && !item.busy && !item.savingHistory && !item.receiptPending && !item.endPending
        && (!['saved', 'delivered'].includes(item.phase) || item.historySaved === true);
}
export function canReselectDirectSource(item) {
    return !!(item?.role === 'sender' || item?.recoveryEligible && !item.recoveryRequester) && !item.sourceAvailable && !item.busy && !item.savingHistory && !item.recoveryCheckpointComplete
        && (ended.has(item.phase) || item.phase === 'waiting-peer') && !item.receiptPending && !item.endPending;
}
