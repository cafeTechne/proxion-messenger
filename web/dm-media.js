// Legacy pod-DM drafts are removed once on startup; older received attachments
// still decrypt and forward through the direct transfer sender.
import { createDmAttachments, parseDmAttachment } from './dm-attachments.js';

export const LEGACY_DM_MEDIA_DB = 'proxion-dm-media-v1';

export function dropLegacyDmMediaDrafts(dbApi = globalThis.indexedDB) {
    if (!dbApi || typeof dbApi.deleteDatabase !== 'function') return Promise.resolve(false);
    return new Promise(resolve => {
        let request;
        try { request = dbApi.deleteDatabase(LEGACY_DM_MEDIA_DB); } catch { resolve(false); return; }
        request.onsuccess = () => resolve(true);
        request.onerror = () => resolve(false);
        request.onblocked = () => resolve(false);
    });
}

// The original manifest/key never crosses the destination boundary. Verify the
// source again even when preview bytes are already cached, then hand the
// verified bytes to the destination's direct attachment sender.
export async function forwardDmMedia({ message, source, current, send }) {
    const content = message?.content;
    if (!message || !source || !current() || message.deleted || message.thread_id !== source.threadId
        || (!message.sender_verified && message.from_webid !== source.selfId) || !parseDmAttachment(content)) return false;
    const sender = message.from_webid === source.selfId ? source.actor : message.from_webid;
    const result = await createDmAttachments({ fetch: source.readFetch, current, getSelfWebId: () => source.actor }).download(sender, content);
    if (!result.ok || !current() || message.deleted || message.content !== content) return false;
    const { name, mime, kind, spoiler, durationMs } = result.manifest;
    const sent = await send(new Blob([result.bytes], { type: mime }), { name, mime, kind, spoiler, ...(durationMs === undefined ? {} : { durationMs }) });
    return sent?.ok === true;
}
