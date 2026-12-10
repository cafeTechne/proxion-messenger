// Browser-mode Solid room direct-transfer runtime composition (R561-01).
// Keeps `main.js` lean by encapsulating `createRoomDirectFileIo`,
// `createRoomDirectFiles`, `createRoomDirectFilePanel`, `[data-room-direct-offer]`
// feed button downloads, inline attachment hydration, and session teardown.
import { pqPeers } from './pq-peers.js';
import { u8ToB64, b64ToU8 } from './util.js';
import { verifyDirectFile } from './direct-file-frames.js';
import { parseRoomDirectOffer } from './room-direct-file.js';
import { createRoomDirectFileIo } from './room-direct-file-io.js';
import { createRoomDirectFiles } from './room-direct-files.js';
import { createRoomDirectFilePanel } from './room-direct-file-panel.js';

export function createBrowserRoomDirectRuntime({
    getSession,
    getSigner,
    lookupRoom,
    readRoster,
    fetchPeerSigner,
    writeChatMessage,
    sendDrop,
    isBlocked = () => false,
    getActiveRoomId,
    getMessage,
    refreshMessage,
    onError = () => {},
    doc = document,
    PC = globalThis.RTCPeerConnection,
    rtcConfiguration,
    allowRelay = false,
    openStreamSink,
    streamCursors = null,
    confirmRemove,
    confirmShare = async () => false,
    onForward = null,
    now = Date.now,
    uuid,
}) {
    const offerMessageIds = new Map(); // transferId -> Set<messageId>
    let lastPublishedMessageId = null;

    const io = createRoomDirectFileIo({
        getSession,
        getSigner,
        lookupRoom,
        readRoster,
        fetchPeerSigner,
        writeChatMessage: async (containerUrl, content, ownerWebId, roomId) => {
            const written = await writeChatMessage(containerUrl, content, ownerWebId, roomId);
            if (written?.ok && written.message?.message_id) lastPublishedMessageId = written.message.message_id;
            return written;
        },
        sendDrop,
        isBlocked,
        now,
    });

    async function commitInlineFile({ offer, blob }) {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const b64 = u8ToB64(bytes);
        const ids = offerMessageIds.get(offer.transferId);
        if (ids) {
            for (const msgId of ids) {
                const msg = getMessage?.(msgId);
                if (!msg || msg.deleted) continue;
                msg.file = { ...(msg.file || {}), data_b64: b64, unavailable: false };
                if (offer.file.kind === 'voice') {
                    msg.content_type = 'audio';
                    msg.audio_b64 = b64;
                    msg.duration_ms = offer.file.durationMs;
                }
                refreshMessage?.(msgId);
            }
        }
        return true;
    }

    const controller = createRoomDirectFiles({
        getSelf: io.getSelf,
        getRoom: io.getRoom,
        getLiveSigners: io.getLiveSigners,
        isBlocked: io.isBlocked,
        publishRoomOffer: io.publishRoomOffer,
        sendPeerControl: io.sendPeerControl,
        commitInlineFile,
        openStreamSink,
        streamCursors,
        onChange: () => panel.refresh(),
        pqPeer: principal => pqPeers.supports(principal),
        // A member answered this device's source query: download from them.
        onSourceAvailable: async (offer, sourcePrincipal) => {
            const prep = await io.prepareDownload(offer, { sourcePrincipal });
            return prep.ok ? controller.requestDownload(offer, { sourcePrincipal }) : prep;
        },
        PC,
        rtcConfiguration,
        allowRelay,
        now,
        ...(uuid ? { uuid } : {}),
    });
    io.bindController(controller);

    const panel = createRoomDirectFilePanel({
        service: controller,
        getRoomId: getActiveRoomId,
        onDownload: async offer => {
            const prep = await io.prepareDownload(offer);
            if (!prep.ok) return prep;
            return controller.requestDownload(offer);
        },
        onError,
        ...(confirmRemove ? { confirmRemove } : {}),
        onShare: shareCopy,
        ...(onForward ? { onForward } : {}),
        doc,
    });

    async function ingestMessages(roomId, messages = []) {
        let count = 0;
        for (const msg of messages) {
            if (!msg || msg.deleted) continue;
            const parsed = parseRoomDirectOffer(msg.content, { now: now() });
            if (parsed && msg.message_id) {
                const set = offerMessageIds.get(parsed.transferId) || new Set();
                set.add(msg.message_id);
                offerMessageIds.set(parsed.transferId, set);
            }
            if (await io.ingestRoomMessage(roomId, msg)) count++;
            if (parsed) await reattachOwnInline(parsed, msg);
        }
        if (count > 0) panel.refresh();
        return count;
    }

    // A reloaded sender still holds its inline offer's bytes in the message;
    // serve them again once they verify against the offer.
    async function reattachOwnInline(offer, msg) {
        const self = io.getSelf();
        if (offer.mode !== 'inline' || !self || offer.from.webId !== self.webId || offer.from.deviceId !== self.deviceId
            || controller.hasSource(offer.transferId) || typeof msg.file?.data_b64 !== 'string') return false;
        let bytes;
        try { bytes = b64ToU8(msg.file.data_b64); } catch { return false; }
        const blob = new Blob([bytes], { type: offer.file.mime });
        if (!await verifyDirectFile(blob, offer.file, () => true)) return false;
        const res = await controller.reattachSource(offer.transferId, blob).catch(() => null);
        return res?.ok === true;
    }

    async function handleFeedClick(event) {
        const btn = event?.target?.closest?.('[data-room-direct-offer]');
        if (!btn || btn.disabled) return false;
        const roomId = getActiveRoomId?.();
        const msgId = btn.dataset.msgId;
        const message = msgId ? getMessage?.(msgId) : null;
        if (!roomId || !message || message.deleted || message.sender_verified !== true) return false;
        const offer = parseRoomDirectOffer(message.content, { now: now() });
        if (!offer || offer.roomId !== roomId) return false;

        const set = offerMessageIds.get(offer.transferId) || new Set();
        set.add(msgId);
        offerMessageIds.set(offer.transferId, set);

        btn.disabled = true;
        try {
            await io.ingestRoomMessage(roomId, message);
            const prep = await io.prepareDownload(offer);
            if (!prep.ok) {
                onError(prep.reason || 'unavailable');
                return true;
            }
            const res = await controller.requestDownload(offer);
            if (!res.ok) onError(res.reason || 'unavailable');
        } catch {
            onError('storage_failed');
        } finally {
            btn.disabled = false;
            panel.refresh();
        }
        return true;
    }

    async function offerFile(roomId, blob, metadata = {}, { current = () => true } = {}) {
        const prep = await io.prepareOffer(roomId);
        if (!current()) {
            onError('context_changed');
            return { ok: false, reason: 'context_changed' };
        }
        if (!prep.ok) {
            onError(prep.reason || 'unavailable');
            return prep;
        }
        lastPublishedMessageId = null;
        const res = await controller.offerFile(roomId, blob, metadata);
        if (!res.ok) {
            onError(res.reason || 'metadata_unconfirmed');
            return res;
        }
        if (lastPublishedMessageId && res.transferId) {
            const set = offerMessageIds.get(res.transferId) || new Set();
            set.add(lastPublishedMessageId);
            offerMessageIds.set(res.transferId, set);
            if (res.offer?.mode === 'inline') {
                await commitInlineFile({ offer: res.offer, blob }).catch(() => {});
            }
        }
        return res;
    }

    function hasLocalSource(transferId, messageId) {
        if (controller.hasSource(transferId)) return true;
        const msg = messageId ? getMessage?.(messageId) : null;
        return Boolean(msg && !msg.deleted && typeof msg.file?.data_b64 === 'string');
    }

    async function readSource(transferId, messageId = null, isCurrent = () => true) {
        const msg = messageId ? getMessage?.(messageId) : null;
        const msgOffer = msg && !msg.deleted ? parseRoomDirectOffer(msg.content, { now: now() }) : null;
        const roomId = msgOffer?.roomId || controller.getOffer(transferId)?.roomId;
        if (!roomId) return null;
        const prep = await io.prepareOffer(roomId);
        if (!prep.ok || !isCurrent()) return null;
        const retained = await controller.readSource(transferId, isCurrent);
        if (retained) return retained;
        if (!msg || msg.deleted || typeof msg.file?.data_b64 !== 'string') return null;
        if (!msgOffer || msgOffer.transferId !== transferId || msgOffer.mode !== 'inline') return null;
        let bytes;
        try { bytes = b64ToU8(msg.file.data_b64); } catch { return null; }
        const blob = new Blob([bytes], { type: msgOffer.file.mime });
        if (!await verifyDirectFile(blob, msgOffer.file, isCurrent)) return null;
        return {
            blob,
            mode: 'inline',
            digest: msgOffer.file.digest,
            file: { ...msgOffer.file },
            current: () => isCurrent(),
        };
    }

    // Share this device's saved copy after the member agrees to what it reveals.
    async function shareCopy(item) {
        const id = item.offer.transferId;
        if (!await confirmShare(item)) return { ok: true };
        const source = item.offer.mode === 'stream'
            ? await controller.readReceived(id)
            : (await readSource(id, [...(offerMessageIds.get(id) || [])][0] || null))?.blob;
        if (!source) return { ok: false, reason: 'source_missing' };
        return controller.shareCopy(id, source);
    }

    function onRemoved(roomId) {
        const self = io.getSelf();
        if (self?.webId) controller.revokeMember(roomId, self.webId);
        panel.refresh();
    }

    function stop() {
        controller.stop();
        panel.destroy();
        io.reset();
        offerMessageIds.clear();
    }

    return {
        io,
        controller,
        panel,
        offerFile,
        hasLocalSource,
        readSource,
        ingestMessages,
        handleFeedClick,
        receivePeerDrop: signal => io.receivePeerDrop(signal),
        onRemoved,
        onViewChange: () => panel.changed(),
        stop,
    };
}
