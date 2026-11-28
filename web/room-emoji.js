// room-emoji.js — R59G: custom room emoji, the sovereign take on Discord's
// signature feature. Small images live in the room's state on the gateway
// (federated to member gateways as signed deltas); the client keeps a
// per-room name→image map, renders `:name:` tokens inline, and gives
// admins a management modal (upload / list / delete).
//
// applyRoomEmoji is pure and operates on ALREADY-ESCAPED html — the server
// enforces ^[a-z0-9_]{2,32}$ names and image magic bytes, and we only ever
// emit <img> tags built from the map here, so the token replacement cannot
// become an injection path.

import { t } from './i18n.js';
import { b64attr } from './util.js';
import { icon } from './icons.js';

// Mirror the server's emoji mime allowlist client-side so this render path is
// safe on its own, even if a future delivery route (pod, relay) ever supplied a
// map the server had not validated.
const _EMOJI_MIMES = new Set(['image/png', 'image/webp', 'image/gif']);
import { downscaleImage } from './media-resize.js';

export const EMOJI_NAME_RE = /^[a-z0-9_]{2,32}$/;
const EMOJI_MAX_BYTES = 64 * 1024;

// roomId → { name: {mime, data_b64} }
const _map = {};

export function setRoomEmoji(roomId, list) {
    const byName = {};
    for (const e of list || []) {
        if (EMOJI_NAME_RE.test(e.name || '')) byName[e.name] = { mime: e.mime, data_b64: e.data_b64 };
    }
    _map[roomId] = byName;
}

export function getRoomEmoji(roomId) {
    return _map[roomId] || {};
}

// escapedHtml + a room's emoji map → html with :name: tokens replaced by
// <img class="custom-emoji">. Unknown names pass through untouched.
export function applyRoomEmoji(escapedHtml, emojiMap) {
    if (!escapedHtml || !emojiMap || !Object.keys(emojiMap).length) return escapedHtml;
    return escapedHtml.replace(/:([a-z0-9_]{2,32}):/g, (m, name) => {
        const e = emojiMap[name];
        const _mime = (e && e.mime || '').toLowerCase();
        if (!e || !_EMOJI_MIMES.has(_mime)) return m;
        return `<img class="custom-emoji" src="data:${_mime};base64,${b64attr(e.data_b64)}" alt=":${name}:" title=":${name}:">`;
    });
}

export function createRoomEmoji({ getSocket, getActiveView, showToast, showPromptModal, getScope = () => '', canManage = () => true }) {

    let generation = 0, context = null, uploading = false;
    function capture(roomId) {
        const socket = getSocket(), scope = getScope(), stamp = generation;
        return { roomId, socket, current: () => stamp === generation && scope === getScope()
            && socket === getSocket() && socket?.readyState === 1 && canManage(roomId) };
    }
    function send(action, payload) {
        if (!action?.current()) return false;
        try { if (action.socket.send(JSON.stringify(payload)) === false) throw Error('offline'); return true; }
        catch { if (action.current()) showToast(t('common.updateFailed')); return false; }
    }
    function reset() { _closeModal(); for (const key of Object.keys(_map)) delete _map[key]; }
    function requestList(roomId) {
        const socket = getSocket();
        if (socket?.readyState === WebSocket.OPEN) {
            try { socket.send(JSON.stringify({ cmd: 'list_room_emoji', room_id: roomId })); }
            catch { showToast(t('common.updateFailed')); }
        }
    }

    // WS "room_emoji" event → update map (+ modal list if open).
    function handleRoomEmojiEvent(data) {
        setRoomEmoji(data.room_id, data.emoji);
        if (context?.current() && data.room_id === _modalRoomId && document.getElementById('room-emoji-modal')?.style.display === 'flex') {
            _renderList(data.room_id);
        }
    }

    let _modalRoomId = null;

    function openManageModal(roomId) {
        if (!canManage(roomId)) { showToast(t('error.transportUnsupported')); return; }
        _closeModal();
        _modalRoomId = roomId; context = capture(roomId);
        const modal = document.getElementById('room-emoji-modal');
        if (!modal) return;
        modal.style.display = 'flex';
        requestList(roomId);
        _renderList(roomId);
    }

    function _closeModal() {
        generation++; context = null; uploading = false;
        const modal = document.getElementById('room-emoji-modal');
        if (modal) modal.style.display = 'none';
        _modalRoomId = null;
        const list = document.getElementById('room-emoji-list'); if (list) list.innerHTML = '';
    }

    function _renderList(roomId) {
        const list = document.getElementById('room-emoji-list');
        if (!list) return;
        const action = context;
        const emoji = getRoomEmoji(roomId);
        list.innerHTML = '';
        const names = Object.keys(emoji).sort();
        if (!names.length) {
            const p = document.createElement('p');
            p.className = 'state-msg state-msg--start';
            p.textContent = t('roomEmoji.none');
            list.appendChild(p);
            return;
        }
        for (const name of names) {
            const row = document.createElement('div');
            row.className = 'list-row';
            const img = document.createElement('img');
            img.className = 'custom-emoji';
            img.src = `data:${emoji[name].mime};base64,${emoji[name].data_b64}`;
            img.alt = '';
            const label = document.createElement('code');
            label.className = 'list-row__main list-row__code';
            label.textContent = `:${name}:`;
            const del = document.createElement('button');
            del.innerHTML = icon('x-mark', { size: 14 });
            del.setAttribute('aria-label', t('roomEmoji.removeNamed', { name }));
            del.className = 'btn btn--icon btn--sm btn--danger-text';
            del.addEventListener('click', () => {
                send(action, { cmd: 'remove_room_emoji', room_id: roomId, name });
            });
            row.appendChild(img);
            row.appendChild(label);
            row.appendChild(del);
            list.appendChild(row);
        }
    }

    async function _uploadEmoji(file) {
        const action = context;
        if (uploading || !file || !action?.current()) return;
        uploading = true;
        try {
            const rawName = (file.name || '').replace(/\.[a-z0-9]+$/i, '').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 32);
            const name = await showPromptModal(t('roomEmoji.namePrompt'), { placeholder: rawName });
            if (name == null || !action.current()) return;
            const finalName = (name || rawName).toLowerCase().trim();
            if (!EMOJI_NAME_RE.test(finalName)) { showToast(t('roomEmoji.badName')); return; }
            let out = file;
            const type = (file.type || '').toLowerCase();
            if (!(file.size <= EMOJI_MAX_BYTES && _EMOJI_MIMES.has(type))) {
                if (type === 'image/gif') { showToast(t('roomEmoji.gifTooLarge')); return; }
                out = await downscaleImage(file, { maxBytes: 60 * 1024, maxDim: 128 });
            }
            if (!action.current()) return;
            const b64 = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result.split(',')[1]) : reject(Error('read_failed'));
                reader.onerror = reject; reader.readAsDataURL(out);
            });
            send(action, { cmd: 'add_room_emoji', room_id: action.roomId, name: finalName, mime: out.type, data_b64: b64 });
        } catch { if (action.current()) showToast(t('roomEmoji.badImage')); }
        finally { if (context === action) uploading = false; }
    }

    function wireRoomEmoji() {
        document.getElementById('room-emoji-close')?.addEventListener('click', _closeModal);
        document.getElementById('room-emoji-upload-btn')?.addEventListener('click', () => {
            document.getElementById('room-emoji-upload-input')?.click();
        });
        document.getElementById('room-emoji-upload-input')?.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) await _uploadEmoji(file);
        });
    }

    return { requestList, handleRoomEmojiEvent, openManageModal, wireRoomEmoji, close: _closeModal, reset };
}
