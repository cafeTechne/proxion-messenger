// Legacy pod-room media drafts are removed once on startup; older received
// attachments still render and download through room-attachments.js.
export const LEGACY_ROOM_MEDIA_DB = 'proxion-room-media-v1';

export function dropLegacyRoomMediaDrafts(dbApi = globalThis.indexedDB) {
    if (!dbApi || typeof dbApi.deleteDatabase !== 'function') return Promise.resolve(false);
    return new Promise(resolve => {
        let request;
        try { request = dbApi.deleteDatabase(LEGACY_ROOM_MEDIA_DB); } catch { resolve(false); return; }
        request.onsuccess = () => resolve(true);
        request.onerror = () => resolve(false);
        request.onblocked = () => resolve(false);
    });
}
