import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ROOM_FILE_BYTES } from './media-resize.js';

const roomMediaSrc = readFileSync(fileURLToPath(new URL('./room-media.js', import.meta.url)), 'utf8');
const en = JSON.parse(readFileSync(fileURLToPath(new URL('./locales/en.json', import.meta.url)), 'utf8'));

describe('oversized room file message', () => {
    it('names the room limit for legacy pod rooms', () => {
        expect(en['file.roomTooLarge']).toContain('{mb} MB');
        expect(roomMediaSrc).toContain("showToast(t('file.roomTooLarge', { mb: 2 }), 'error')");
        expect(ROOM_FILE_BYTES / (1024 * 1024)).toBe(2);
    });
});
