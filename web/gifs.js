// gifs.js — personal GIF/meme tray (R58). Star any image attachment in the
// feed into a local IndexedDB library and re-send it from a composer panel.
// Sovereign by design: no Giphy/Tenor — the library is exactly what the user
// has starred, it never leaves the device, and re-sends go through the normal
// E2E attachment path.
//
// Factory like the other modules: host helpers are injected, wireGifTray()
// attaches listeners. Pure helpers (evictOverCap, contentId, fileFromFavorite)
// are exported separately for tests.

import { t } from './i18n.js';
import { icon } from './icons.js';
import { initialGifState, freezeImage, playImage } from './gifmotion.js';
import { podSyncGifFavorite, podSyncRemoveGifFavorite, podReadGifFavorites } from './pod.js';
import { accountDbName } from './auth.js';
import { exclusive, createSealedIo, resealSingleStore, resealNamedDatabase } from './sealed-store.js';

// Base name; the live database is namespaced per authenticated account by
// accountDbName (like saved.js), because a favorite stores a full base64 image
// payload starred from an attachment and must never be read by a different
// account on a shared device.
const DB_NAME = 'proxion-gif-tray';
const STORE = 'favorites';
export const MAX_FAVORITES = 200;

// Favorites are sealed under App Lock. The row key is an HMAC tag of the
// content id (itself a digest of the image), so not even which images are
// starred can be checked without the App Lock secret.
let _sealer = null, _sealRequired = false;
export function gifSetSealer(sealer, { required = !!sealer } = {}) {
    _sealer = sealer || null;
    _sealRequired = !!sealer || !!required;
}
const _keyOf = (id, sealer) => sealer ? sealer.tag('gif-tray:' + id) : id;
const _ioOpts = sealer => ({
    store: STORE,
    purpose: 'gif-tray',
    keyField: 'id',
    sealer,
    encodeKey: (value, s) => _keyOf(value.id, s),
    errorLabel: 'GIF transaction aborted',
});

let _dbPromise = null;
let _openName = null;
function _open() {
    // Re-derive the account-bound name every open; drop the cached handle if the
    // account changed so one account never serves another its starred images.
    const name = accountDbName(DB_NAME);
    if (_dbPromise && _openName === name) return _dbPromise;
    _dbPromise?.then(db => db.close(), () => {});
    _openName = name;
    _dbPromise = new Promise((resolve, reject) => {
        let failed = false;
        if (typeof indexedDB === 'undefined') { reject(new Error('no-indexeddb')); return; }
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE)) {
                db.createObjectStore(STORE, { keyPath: 'id' });
            }
        };
        req.onblocked = () => { failed = true; reject(Error('GIF database upgrade blocked')); };
        req.onsuccess = () => {
            const db = req.result;
            if (failed) { db.close(); return; }
            db.onversionchange = () => {
                db.close();
                if (_dbPromise === opening) { _dbPromise = null; _openName = null; }
            };
            resolve(db);
        };
        req.onerror = () => reject(req.error);
    });
    const opening = _dbPromise;
    opening.catch(() => { if (_dbPromise === opening) { _dbPromise = null; _openName = null; } });
    return opening;
}

function accountContext() {
    const name = accountDbName(DB_NAME);
    return { current: () => name === accountDbName(DB_NAME) };
}
// Runs `work(io, keyOf)` under the tray lock for this account; throws when the
// account changed on the way.
async function withSession(context, work) {
    const sealer = _sealer;
    if (_sealRequired && !sealer) throw Error('GIF tray locked');
    const name = accountDbName(DB_NAME);
    return exclusive('proxion-gif-tray:' + name, async () => {
        const db = await _open();
        if (!context.current()) throw Error('GIF account changed');
        const out = await work(createSealedIo(db, _ioOpts(sealer)), id => _keyOf(id, sealer));
        if (!context.current()) throw Error('GIF account changed');
        return out;
    });
}

/** The reseal for the database `name` (another account's). */
export function gifResealDatabase(name, from, to) {
    return resealNamedDatabase(name, _ioOpts(null), from, to, 'proxion-gif-tray:' + name);
}

/** Seals favorites still stored plain (`from` and `to` are the same sealer at unlock). */
export async function gifReseal(from, to) {
    const context = accountContext();
    return exclusive('proxion-gif-tray:' + accountDbName(DB_NAME), async () => {
        const db = await _open();
        if (!context.current()) throw Error('GIF account changed');
        await resealSingleStore(db, _ioOpts(null), from, to);
        if (!context.current()) throw Error('GIF account changed');
        return true;
    });
}

// Content-addressed id: sha256 of the base64 payload, so the same image
// starred twice (even from different messages) dedupes to one entry.
export async function contentId(dataB64) {
    const bytes = new TextEncoder().encode(dataB64 || '');
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// Pure: which ids to delete so that adding one more stays within cap.
// Evicts least-recently-used (lastUsedAt, falling back to addedAt).
export function evictOverCap(rows, cap) {
    if (!Array.isArray(rows) || rows.length < cap) return [];
    const sorted = [...rows].sort(
        (a, b) => (a.lastUsedAt || a.addedAt || 0) - (b.lastUsedAt || b.addedAt || 0));
    return sorted.slice(0, rows.length - cap + 1).map(r => r.id);
}

export function fileFromFavorite(row) {
    const bin = atob(row.data_b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], row.filename || 'image', { type: row.mime });
}

// Pure: most-recently-used first (new, never-sent stars count as "used" at
// their save time); useCount then id break ties deterministically.
export function sortByRecency(rows) {
    return [...rows].sort((a, b) =>
        ((b.lastUsedAt || b.addedAt || 0) - (a.lastUsedAt || a.addedAt || 0)) ||
        ((b.useCount || 0) - (a.useCount || 0)) ||
        String(a.id).localeCompare(String(b.id)));
}

export async function listFavorites(context = accountContext()) {
    if (_sealRequired && !_sealer) return [];
    try {
        return await withSession(context, async io => sortByRecency(await io.all()));
    } catch (error) { if (!context.current()) return []; throw error; }
}

export async function saveFavorite({ filename, mime, data_b64, localOnly = false }) {
    const context = accountContext(), id = await contentId(data_b64), local = localOnly === true;
    if (!context.current()) throw Error('GIF account changed');
    const row = {
        id, filename: filename || 'image', mime, data_b64,
        addedAt: Date.now(), lastUsedAt: 0, useCount: 0,
        ...(local ? { localOnly: true } : {}),
    };
    const result = await withSession(context, async (io, keyOf) => {
        const key = await keyOf(id);
        if (await io.read(os => os.get(key))) return 'exists';
        const all = await io.all();
        if (!context.current()) throw Error('GIF account changed');
        const ops = [];
        for (const old of evictOverCap(all, MAX_FAVORITES)) ops.push({ del: await keyOf(old) });
        ops.push({ put: row });
        await io.write(ops, { rethrow: true });
        return 'saved';
    });
    if (result === 'saved' && !local && context.current()) podSyncGifFavorite(row).catch(() => {});
    return result;
}

export async function removeFavorite(id, context = accountContext()) {
    const removedLocalOnly = await withSession(context, async (io, keyOf) => {
        const key = await keyOf(id);
        const local = (await io.get(key))?.localOnly === true;
        await io.write([{ del: key }], { rethrow: true });
        return local;
    });
    if (!removedLocalOnly && context.current()) podSyncRemoveGifFavorite(id).catch(() => {});
}

export async function upsertFavorite(row, context = accountContext()) {
    if (!row?.id) return false;
    return withSession(context, async (io, keyOf) => {
        const key = await keyOf(row.id);
        if (await io.read(os => os.get(key))) return false;
        await io.write([{ put: row }], { rethrow: true });
        return true;
    });
}

export async function syncGifsFromPod() {
    const context = accountContext(); let rows;
    try { rows = await podReadGifFavorites(); } catch { return 0; }
    let added = 0;
    for (const row of rows) {
        if (!context.current()) return 0;
        try { if (await upsertFavorite(row, context)) added++; } catch { /* invalid or unavailable */ }
    }
    return context.current() ? added : 0;
}
export async function pushAllGifsToPod() {
    const context = accountContext(); let rows;
    try { rows = await listFavorites(context); } catch { return; }
    for (const row of rows) {
        if (!context.current()) return;
        if (row?.localOnly === true) continue;
        try { await podSyncGifFavorite(row); } catch { /* best effort */ }
    }
}
export async function touchFavorite(id, context = accountContext()) {
    return withSession(context, async (io, keyOf) => {
        const prev = await io.get(await keyOf(id));
        if (prev) await io.write([{ put: { ...prev, lastUsedAt: Date.now(), useCount: (prev.useCount || 0) + 1 } }], { rethrow: true });
        return true;
    });
}

export function createGifTray({ showToast, sendAttachmentFile, getScope = () => accountDbName(DB_NAME), getView = () => null, getViewRevision = () => 0, canSend = () => true }) {
    let _open_ = false, epoch = 0, renderVersion = 0;
    function capture() {
        const scope = getScope(), stamp = epoch, view = getView(), revision = getViewRevision();
        return () => scope === getScope() && stamp === epoch && view?.id === getView()?.id && view?.type === getView()?.type && revision === getViewRevision();
    }
    // One play/pause control for the whole tray (WCAG 2.2.2); starts paused
    // under prefers-reduced-motion. Paused previews show a still frame.
    let _gifState = initialGifState();

    function _panel() { return document.getElementById('gif-tray'); }

    function _applyGifState(panel) {
        const paused = _gifState === 'paused';
        const btn = panel.querySelector('.gif-tray-motion');
        if (btn) {
            const label = t(paused ? 'gif.playAll' : 'gif.pauseAll');
            btn.innerHTML = `${icon(paused ? 'play' : 'pause', { size: 14 })}<span>${label}</span>`;
        }
        const grid = panel.querySelector('#gif-tray-grid');
        if (grid) grid.dataset.gif = _gifState;
        for (const img of panel.querySelectorAll('.gif-send img')) {
            if (paused) freezeImage(img); else playImage(img);
        }
    }

    function _ensureMotionButton(panel) {
        if (panel.querySelector('.gif-tray-motion')) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gif-tray-motion';
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            _gifState = _gifState === 'paused' ? 'playing' : 'paused';
            _applyGifState(panel);
        });
        const grid = panel.querySelector('#gif-tray-grid');
        panel.insertBefore(btn, grid || null);
        // Previews that finish loading while paused are frozen as they arrive.
        panel.addEventListener('load', (e) => {
            const img = e.target;
            if (img && img.tagName === 'IMG' && _gifState === 'paused' && !img.dataset.animSrc) freezeImage(img);
        }, true);
    }

    async function _render() {
        const current = capture(), version = ++renderVersion;
        const panel = _panel();
        if (!panel) return;
        const grid = panel.querySelector('#gif-tray-grid');
        if (!grid) return;
        grid.innerHTML = '';
        _ensureMotionButton(panel);
        _applyGifState(panel);
        let rows = [];
        try { rows = await listFavorites(); } catch (_) { if (current()) showToast(t('common.updateFailed')); }
        if (!current() || version !== renderVersion || !_open_) return;
        const motionBtn = panel.querySelector('.gif-tray-motion');
        if (motionBtn) motionBtn.hidden = !rows.length;
        if (!rows.length) {
            const p = document.createElement('p');
            p.className = 'gif-tray-empty';
            p.textContent = t('gif.empty');
            grid.appendChild(p);
            return;
        }
        for (const row of rows) {
            const cell = document.createElement('div');
            cell.className = 'gif-cell';
            const sendBtn = document.createElement('button');
            sendBtn.type = 'button';
            sendBtn.className = 'gif-send';
            sendBtn.setAttribute('aria-label', t('gif.sendNamed', { name: row.filename }));
            const img = document.createElement('img');
            img.src = `data:${row.mime};base64,${row.data_b64}`;
            img.alt = '';
            img.loading = 'lazy';
            sendBtn.appendChild(img);
            sendBtn.addEventListener('click', async () => {
                if (!current()) return;
                if (!canSend()) { showToast(t('error.transportUnsupported')); return; }
                const context = accountContext(), scope = getScope();
                const file = fileFromFavorite(row);
                closeTray();
                try {
                    const result = await sendAttachmentFile(file);
                    if (result !== false && context.current()) touchFavorite(row.id, context).catch(() => {});
                } catch (_) { if (scope === getScope()) showToast(t('file.sendFailed')); }
            });
            const rmBtn = document.createElement('button');
            rmBtn.type = 'button';
            rmBtn.className = 'gif-remove';
            rmBtn.innerHTML = icon('x-mark', { size: 14 });
            rmBtn.setAttribute('aria-label', t('gif.removeNamed', { name: row.filename }));
            rmBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                if (!current() || rmBtn.disabled) return;
                rmBtn.disabled = true;
                try { await removeFavorite(row.id); }
                catch { if (current()) { rmBtn.disabled = false; showToast(t('common.updateFailed')); } return; }
                if (current()) _render();
            });
            cell.appendChild(sendBtn);
            cell.appendChild(rmBtn);
            grid.appendChild(cell);
        }
    }

    function openTray() {
        const panel = _panel();
        const btn = document.getElementById('gif-tray-btn');
        if (!panel) return;
        _open_ = true;
        panel.style.display = 'block';
        btn?.setAttribute('aria-expanded', 'true');
        const current = capture();
        _render().then(() => {
            if (!current() || !_open_) return;
            panel.querySelector('.gif-send, .gif-tray-empty')?.focus?.();
        });
        // R63: pull pod-synced favorites from other devices, re-render if any new.
        syncGifsFromPod().then((n) => { if (n > 0 && _open_ && current()) _render(); }).catch(() => {});
    }

    function closeTray() {
        epoch++; renderVersion++;
        const panel = _panel();
        if (!panel) return;
        _open_ = false;
        panel.style.display = 'none';
        const grid = panel.querySelector('#gif-tray-grid'); if (grid) grid.innerHTML = '';
        document.getElementById('gif-tray-btn')?.setAttribute('aria-expanded', 'false');
    }

    function toggleTray() { _open_ ? closeTray() : openTray(); }

    function wireGifTray() {
        document.getElementById('gif-tray-btn')?.addEventListener('click', toggleTray);
        const panel = _panel();
        panel?.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                closeTray();
                document.getElementById('gif-tray-btn')?.focus();
            }
        });
        // Close on outside click (same pattern as the profile card).
        document.addEventListener('click', (e) => {
            if (!_open_) return;
            if (!_panel()?.contains(e.target) && !e.target.closest('#gif-tray-btn')) closeTray();
        });
    }

    return { openTray, closeTray, toggleTray, wireGifTray, _render };
}
