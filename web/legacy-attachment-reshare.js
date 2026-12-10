// Explicit migration re-share and separately confirmed pod-chunk cleanup for
// legacy pod-backed room (`[proxion-attachment:v1]`) and DM (`[proxion-dm-attachment:v1]`)
// attachments (R551-07, R560-01).
//
// Invariants:
// 1. Never rewrites, mutates, or deletes the original signed message.
// 2. Verifies exact SHA-256 (and AES-GCM tag for DM assets) before re-offering.
// 3. Never deletes legacy pod chunks automatically; optional room-chunk cleanup
//    runs ONLY after the new direct offer is durably published AND a separate
//    explicit confirmation callback resolves true, using strong-ETag If-Match.
import { createRoomAttachments, parseRoomAttachment } from './room-attachments.js';
import { createDmAttachments, parseDmAttachment } from './dm-attachments.js';
import { createAssetCleanup } from './asset-cleanup.js';

export function createLegacyAttachmentReshare({
    fetch,
    getSelfWebId = () => null,
}) {
    if (typeof fetch !== 'function') throw Error('Legacy attachment reshare requires fetch');

    async function reshareRoomAttachment({
        roomId,
        container,
        message,
        offerDirectFile,
        requestCleanup = false,
        confirmCleanup = null,
        ownerRoot = null,
        chunkRows = null,
        current = () => true,
    }) {
        if (!roomId || !container || !message || typeof offerDirectFile !== 'function' || !current()) {
            return { ok: false, reason: 'unavailable' };
        }
        if (message.sender_verified !== true) {
            return { ok: false, reason: 'unverified_sender' };
        }
        const parsed = parseRoomAttachment(message.content, container);
        if (!parsed) {
            return { ok: false, reason: 'not_legacy_attachment' };
        }

        const reader = createRoomAttachments({ fetch, current });
        const downloaded = await reader.download(container, message.content);
        if (!downloaded.ok) {
            return { ok: false, reason: downloaded.reason || 'integrity' };
        }
        if (!current()) return { ok: false, reason: 'context_changed' };

        const blob = new Blob([downloaded.bytes], { type: downloaded.manifest.mime });
        const offered = await offerDirectFile(roomId, blob, {
            name: downloaded.manifest.name,
            mime: downloaded.manifest.mime,
            kind: downloaded.manifest.kind,
            spoiler: downloaded.manifest.spoiler === true,
            ...(downloaded.manifest.durationMs ? { durationMs: downloaded.manifest.durationMs } : {}),
        });
        if (!offered?.ok) {
            return { ok: false, reason: offered?.reason || 'metadata_unconfirmed' };
        }

        let cleaned = 0;
        let cleanupSkipped = true;
        if (requestCleanup === true && typeof confirmCleanup === 'function' && ownerRoot && Array.isArray(chunkRows) && chunkRows.length > 0) {
            const approved = await confirmCleanup({
                roomId,
                manifest: downloaded.manifest,
                chunkCount: chunkRows.length,
            });
            if (approved === true && current()) {
                cleanupSkipped = false;
                const cleaner = createAssetCleanup({ root: ownerRoot, fetch, current });
                for (const row of chunkRows) {
                    if (!current()) break;
                    const res = await cleaner.remove(roomId, row);
                    if (res.ok) cleaned++;
                }
            }
        }

        return {
            ok: true,
            transferId: offered.transferId,
            offer: offered.offer || null,
            cleanedChunks: cleaned,
            cleanupSkipped,
        };
    }

    async function reshareDmAttachment({
        peerWebId,
        senderWebId,
        message,
        sendDirectFile,
        current = () => true,
    }) {
        const selfWebId = getSelfWebId();
        if (!peerWebId || !senderWebId || !message || typeof sendDirectFile !== 'function' || !current()) {
            return { ok: false, reason: 'unavailable' };
        }
        if (message.sender_verified !== true && senderWebId !== selfWebId) {
            return { ok: false, reason: 'unverified_sender' };
        }
        const parsed = parseDmAttachment(message.content);
        if (!parsed) {
            return { ok: false, reason: 'not_legacy_attachment' };
        }

        const reader = createDmAttachments({ fetch, current, getSelfWebId });
        const downloaded = await reader.download(senderWebId, message.content);
        if (!downloaded.ok) {
            return { ok: false, reason: downloaded.reason || 'integrity' };
        }
        if (!current()) return { ok: false, reason: 'context_changed' };

        const blob = new Blob([downloaded.bytes], { type: downloaded.manifest.mime });
        const sent = await sendDirectFile(peerWebId, blob, {
            name: downloaded.manifest.name,
            mime: downloaded.manifest.mime,
            kind: downloaded.manifest.kind,
            spoiler: downloaded.manifest.spoiler === true,
            ...(downloaded.manifest.durationMs ? { durationMs: downloaded.manifest.durationMs } : {}),
        }, { current });
        if (!sent?.ok) {
            return { ok: false, reason: sent?.reason || 'metadata_unconfirmed' };
        }

        return {
            ok: true,
            transferId: sent.transferId,
        };
    }

    return {
        reshareRoomAttachment,
        reshareDmAttachment,
    };
}
