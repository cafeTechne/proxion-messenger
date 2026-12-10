import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const state = vi.hoisted(() => ({ account: 'direct-gif-alice' }));
vi.mock('./auth.js', () => ({ accountDbName: base => base + '::' + state.account }));
vi.mock('./pod.js', () => ({
    podSyncGifFavorite: vi.fn(async () => {}),
    podSyncRemoveGifFavorite: vi.fn(async () => {}),
    podReadGifFavorites: vi.fn(async () => []),
}));

import { saveFavorite, listFavorites, removeFavorite, pushAllGifsToPod, touchFavorite } from './gifs.js';
import { podSyncGifFavorite, podSyncRemoveGifFavorite } from './pod.js';

const GIF_A = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const GIF_B = 'R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=';
const mainSource = readFileSync(new URL('./main.js', import.meta.url), 'utf8');

function extractMainFunction(name) {
    const start = mainSource.indexOf('function ' + name + '(');
    if (start < 0) throw Error('Missing function in main.js: ' + name);
    const tail = mainSource.slice(start);
    const end = /^        }\r?$/m.exec(tail);
    if (!end) throw Error('Missing closing brace in main.js: ' + name);
    return tail.slice(0, end.index + end[0].length);
}

beforeEach(async () => {
    state.account = 'direct-gif-alice';
    const rows = await listFavorites();
    for (const row of rows) await removeFavorite(row.id);
    podSyncGifFavorite.mockClear();
    podSyncRemoveGifFavorite.mockClear();
});

describe('direct-transferred GIF localOnly pod-leak guard (R562-01)', () => {
    it('stores localOnly favorites in IndexedDB without calling podSyncGifFavorite or podSyncRemoveGifFavorite', async () => {
        expect(await saveFavorite({ filename: 'direct-dm.gif', mime: 'image/gif', data_b64: GIF_A, localOnly: true })).toBe('saved');
        expect(podSyncGifFavorite).not.toHaveBeenCalled();

        let rows = await listFavorites();
        expect(rows).toHaveLength(1);
        expect(rows[0].localOnly).toBe(true);

        await touchFavorite(rows[0].id);
        rows = await listFavorites();
        expect(rows[0].localOnly).toBe(true);
        expect(rows[0].useCount).toBe(1);

        await pushAllGifsToPod();
        expect(podSyncGifFavorite).not.toHaveBeenCalled();

        await removeFavorite(rows[0].id);
        expect(podSyncRemoveGifFavorite).not.toHaveBeenCalled();
        expect(await listFavorites()).toEqual([]);
    });

    it('continues syncing legacy non-direct favorites while skipping localOnly rows in pushAllGifsToPod', async () => {
        expect(await saveFavorite({ filename: 'direct-room.gif', mime: 'image/gif', data_b64: GIF_A, localOnly: true })).toBe('saved');
        expect(await saveFavorite({ filename: 'legacy.gif', mime: 'image/gif', data_b64: GIF_B })).toBe('saved');
        expect(podSyncGifFavorite).toHaveBeenCalledTimes(1);
        expect(podSyncGifFavorite.mock.calls[0][0].filename).toBe('legacy.gif');

        podSyncGifFavorite.mockClear();
        await pushAllGifsToPod();
        expect(podSyncGifFavorite).toHaveBeenCalledTimes(1);
        expect(podSyncGifFavorite.mock.calls[0][0].filename).toBe('legacy.gif');
    });

    it('passes localOnly: true from main.js _saveGifFromMsg for _directHash and _roomDirectId attachments only', async () => {
        const messageMap = {
            dmDirect: { file: { filename: 'dm.gif', mime_type: 'image/gif', data_b64: GIF_A, _directHash: 'a'.repeat(64) } },
            roomDirect: { file: { filename: 'room.gif', mime_type: 'image/gif', data_b64: GIF_B, _roomDirectId: '9f8d5b3e-4c1a-4f9e-8b2c-1a2b3c4d5e6f' } },
            legacyPod: { file: { filename: 'pod.gif', mime_type: 'image/gif', data_b64: GIF_A, _podHash: 'b'.repeat(64) } },
        };
        const spySave = vi.fn(async () => 'saved');
        const showToast = vi.fn();
        const saveGifFromMsg = new Function(
            'messageMap', '_referenceScope', 'saveFavorite', 'showToast', 't',
            `${extractMainFunction('_saveGifFromMsg')}; return _saveGifFromMsg;`,
        )(messageMap, () => 'scope-1', spySave, showToast, k => k);

        saveGifFromMsg('dmDirect');
        saveGifFromMsg('roomDirect');
        saveGifFromMsg('legacyPod');

        expect(spySave).toHaveBeenCalledTimes(3);
        expect(spySave.mock.calls[0][0]).toMatchObject({ filename: 'dm.gif', localOnly: true });
        expect(spySave.mock.calls[1][0]).toMatchObject({ filename: 'room.gif', localOnly: true });
        expect(spySave.mock.calls[2][0]).toMatchObject({ filename: 'pod.gif', localOnly: false });
    });
});
