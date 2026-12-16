import { describe, it, expect } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { dropLegacyRoomMediaDrafts, LEGACY_ROOM_MEDIA_DB } from './room-media.js';

describe('dropLegacyRoomMediaDrafts', () => {
    it('deletes the legacy proxion-room-media-v1 database without prompting', async () => {
        const db = new IDBFactory();
        const legacy = await new Promise(resolve => {
            const req = db.open(LEGACY_ROOM_MEDIA_DB, 1);
            req.onupgradeneeded = () => req.result.createObjectStore('drafts', { keyPath: 'key' });
            req.onsuccess = () => resolve(req.result);
        });
        await new Promise(resolve => {
            const tx = legacy.transaction('drafts', 'readwrite');
            tx.objectStore('drafts').put({ key: 'old', actor: 'alice', blob: new Blob(['old']) });
            tx.oncomplete = resolve;
        });
        legacy.close();
        expect(await dropLegacyRoomMediaDrafts(db)).toBe(true);
        const names = (await db.databases()).map(entry => entry.name);
        expect(names).not.toContain(LEGACY_ROOM_MEDIA_DB);
    });

    it('returns false cleanly when indexedDB is unavailable', async () => {
        expect(await dropLegacyRoomMediaDrafts(null)).toBe(false);
    });
});
