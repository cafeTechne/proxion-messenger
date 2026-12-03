// Reconstruct presentation from this device's authenticated journals. This does
// not resume an old connection or treat a metadata acknowledgement as delivery.
import { directFileControl, decodeDirectFileControl, sameFilePrincipal } from './direct-file-protocol.js';

export function directFileHistoryMatches(message, offer, self) {
    const sender = sameFilePrincipal(self, offer.from), peer = sender ? offer.to : offer.from, file = message?.file;
    return (sender || sameFilePrincipal(self, offer.to)) && !!file && file.unavailable !== true && message.message_id === offer.transferId && message.thread_id === peer.webId
        && message.from_webid === offer.from.webId && message.e2e !== true
        && file.filename === offer.file.name && file.mime_type === offer.file.mime && file.size === offer.file.size
        && file._directHash === offer.file.digest && file._directKind === offer.file.kind
        && (offer.file.kind !== 'voice' || file._directDurationMs === offer.file.durationMs);
}
export function recoverDirectFileRecord(value, self, { outgoing = [], incoming = [], history = null, source = false, now = Date.now() } = {}) {
    const offer = directFileControl(value, { now, allowExpired: true });
    if (offer?.kind !== 'offer') return null;
    const sender = sameFilePrincipal(self, offer.from), recipient = sameFilePrincipal(self, offer.to);
    if (!sender && !recipient) return null;
    const peer = sender ? offer.to : offer.from;
    function rows(items, own) {
        return items.flatMap(row => {
            if (!own && !['ready', 'applied'].includes(row.state)) return [];
            const control = decodeDirectFileControl(row.text, { now, allowExpired: true });
            if (!control || control.transferId !== offer.transferId || control.conversationId !== offer.conversationId
                || control.kind !== 'offer' && control.offerEventId !== offer.eventId
                || !sameFilePrincipal(control.from, own ? self : peer) || !sameFilePrincipal(control.to, own ? peer : self)) return [];
            return [{ ...row, control }];
        });
    }
    const own = rows(outgoing, true), received = rows(incoming, false), all = [...own, ...received];
    const acceptance = all.filter(row => row.control.kind === 'accept' && sameFilePrincipal(row.control.from, offer.to));
    const sessions = [...new Set(acceptance.map(row => row.control.sessionId))];
    const sessionId = sessions.length === 1 ? sessions[0] : null;
    const receipt = all.find(row => row.control.kind === 'receipt' && sameFilePrincipal(row.control.from, offer.to)
        && row.control.sessionId === sessionId && row.control.digest === offer.file.digest && row.control.size === offer.file.size);
    const cancel = all.find(row => row.control.kind === 'cancel');
    const decline = all.find(row => row.control.kind === 'decline' && sameFilePrincipal(row.control.from, offer.to));
    const saved = source === true && directFileHistoryMatches(history, offer, self);
    let phase = 'waiting-peer';
    if (recipient && saved) phase = 'saved';
    else if (cancel) phase = 'cancelled';
    else if (decline) phase = 'declined';
    else if (sender && receipt && sessionId) phase = 'delivered';
    else if (sessions.length > 1 || acceptance.some(row => recipient || row.state === 'applied')) phase = 'interrupted';
    else if (offer.expiresAt <= now) phase = 'expired';
    const publishedOffer = own.find(row => row.control.kind === 'offer' && row.id === offer.eventId);
    const end = own.find(row => ['cancel', 'decline'].includes(row.control.kind));
    return Object.freeze({ offer, self: sender ? offer.from : offer.to, peer, role: sender ? 'sender' : 'recipient', phase, sessionId,
        metadataSubmitted: publishedOffer?.state === 'submitted', historySaved: saved,
        received: recipient && saved, delivered: sender && phase === 'delivered', bytes: saved || phase === 'delivered' ? offer.file.size : 0,
        receiptPending: recipient && saved && receipt?.state !== 'submitted', receiptEventId: recipient ? receipt?.id || null : null,
        endPending: !!end && end.state !== 'submitted', endEventId: end?.id || null,
        canAccept: recipient && phase === 'waiting-peer' && !acceptance.length && offer.expiresAt > now,
        canAnnounce: sender && phase === 'waiting-peer' && publishedOffer?.state !== 'submitted' && offer.expiresAt > now,
    });
}
