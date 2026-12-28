import { describe, it, expect } from 'vitest';
import { createPodRoomIo } from './podroomio.js';

const ROOT = 'https://pod.example/alice/', ROOM = 'room-1', FOLDER = ROOT + 'proxion/rooms/' + ROOM + '/';

function pod(files, extra = {}) {
    const stored = new Set(files), deleted = [];
    const fetch = async (url, options = {}) => {
        if (options.method === 'DELETE') {
            if (extra.refuse === url) return { ok: false, status: 500 };
            deleted.push(url); stored.delete(url);
            return { ok: true, status: 205 };
        }
        const children = [...stored].filter(u => u !== url && u.startsWith(url) && !u.slice(url.length).replace(/\/$/, '').includes('/'));
        return { ok: true, status: 200, json: async () => [{ '@id': url,
            'http://www.w3.org/ns/ldp#contains': [...children, ...(extra.listed || [])].map(id => ({ '@id': id })) }] };
    };
    const io = createPodRoomIo({ fetch, isLoggedIn: () => true, storageRoot: () => ROOT, webId: () => ROOT + 'profile/card#me' });
    return { io, stored, deleted };
}
const FILES = [FOLDER, FOLDER + 'room.json', FOLDER + 'keys/', FOLDER + 'keys/current.json', FOLDER + '2026/', FOLDER + '2026/chat.ttl'];

describe('erasing a deleted room', () => {
    it('removes everything in the folder, the descriptor and then the folder last', async () => {
        const p = pod(FILES);
        expect(await p.io.podEraseRoom(ROOM)).toBe(true);
        expect([...p.stored]).toEqual([]);
        expect(p.deleted.slice(-2)).toEqual([FOLDER + 'room.json', FOLDER]);
    });

    it('keeps the descriptor when something cannot be removed, so it is tried again', async () => {
        const p = pod(FILES, { refuse: FOLDER + 'keys/current.json' });
        expect(await p.io.podEraseRoom(ROOM)).toBe(false);
        expect(p.stored.has(FOLDER + 'room.json')).toBe(true);
    });

    it('never removes anything outside the room folder', async () => {
        const p = pod([FOLDER], { listed: [ROOT + 'profile/card', ROOT + 'proxion/rooms/other/', FOLDER + '../other/', FOLDER + '%2e%2e/x'] });
        expect(await p.io.podEraseRoom(ROOM)).toBe(true);
        expect(p.deleted).toEqual([FOLDER + 'room.json', FOLDER]);
        expect(await p.io.podEraseRoom('../x')).toBe(false);
    });
});
