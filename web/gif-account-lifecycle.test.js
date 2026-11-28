import 'fake-indexeddb/auto';
import { it, expect, vi } from 'vitest';
const state = vi.hoisted(() => ({ account: 'alice' }));
vi.mock('./auth.js', () => ({ accountDbName: base => base + '::' + state.account }));
vi.mock('./pod.js', () => ({ podSyncGifFavorite: vi.fn(async () => {}), podSyncRemoveGifFavorite: vi.fn(async () => {}), podReadGifFavorites: vi.fn(async () => []) }));
import { saveFavorite, listFavorites, removeFavorite, createGifTray } from './gifs.js';
import { podSyncRemoveGifFavorite } from './pod.js';
it('never stores bytes hashed after the account changes in the replacement account', async () => {
    state.account = 'hash-alice';
    const done = saveFavorite({ filename: 'private.gif', mime: 'image/gif', data_b64: 'QUJD' });
    const settled = done.catch(() => null); state.account = 'hash-bob'; await settled;
    expect(await listFavorites()).toEqual([]);
});
it('does not return old-account GIF bytes after a delayed IndexedDB read', async () => {
    state.account = 'read-alice'; await saveFavorite({ filename: 'private.gif', mime: 'image/gif', data_b64: 'QUJD' });
    const getAll = IDBObjectStore.prototype.getAll;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (...args) {
        const req = getAll.apply(this, args); req.addEventListener('success', () => { state.account = 'read-bob'; }); return req;
    });
    try { expect(await listFavorites()).toEqual([]); } finally { spy.mockRestore(); }
});
it('does not remove the pod favorite when the local transaction fails', async () => {
    state.account = 'delete-alice'; await saveFavorite({ filename: 'private.gif', mime: 'image/gif', data_b64: 'QUJD' });
    const [row] = await listFavorites(); const spy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(() => { throw Error('failed'); });
    podSyncRemoveGifFavorite.mockClear();
    try { await expect(removeFavorite(row.id)).rejects.toThrow(); expect(podSyncRemoveGifFavorite).not.toHaveBeenCalled(); }
    finally { spy.mockRestore(); }
});

it('refuses a previous-account tray button after account replacement', async () => {
    state.account = 'tray-alice'; await saveFavorite({ filename: 'private.gif', mime: 'image/gif', data_b64: 'QUJD' });
    const node = () => ({ style: {}, dataset: {}, children: [], listeners: {}, innerHTML: '', setAttribute() {}, appendChild(el) { this.children.push(el); }, addEventListener(type, fn) { this.listeners[type] = fn; } });
    const grid = node(), motion = node(), panel = node();
    panel.querySelector = selector => selector === '#gif-tray-grid' ? grid : selector === '.gif-tray-motion' ? motion : null;
    panel.querySelectorAll = () => [];
    global.document = { getElementById: id => id === 'gif-tray' ? panel : node(), createElement: node };
    const sendAttachmentFile = vi.fn(), tray = createGifTray({ showToast: vi.fn(), sendAttachmentFile }); tray.openTray();
    await vi.waitFor(() => expect(grid.children).toHaveLength(1));
    const send = grid.children[0].children[0]; state.account = 'tray-bob'; await send.listeners.click();
    expect(sendAttachmentFile).not.toHaveBeenCalled(); tray.closeTray();
});
