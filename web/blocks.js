// blocks.js — R65: user blocking. The gateway already ENFORCES blocks (it drops
// inbound relays from a blocked WebID); this module is the missing client
// FEATURE: block/unblock actions, the block-state set (hydrated from the
// gateway's authoritative list_blocks), a settings manage-list, and opt-in
// mirroring to the pod so blocks follow you across devices.
//
// Blocking is account-level (you block a person everywhere), distinct from a
// room ban. It lives on the profile card, where you act on a specific person.

import { t } from './i18n.js';
import { podWriteBlocks } from './pod.js';

export function createBlocks({ getSocket, showToast, onAfterChange, getScope = () => '' }) {
    const blocked = new Set();
    let scope = getScope();
    function reset() { scope = getScope(); blocked.clear(); }
    function syncScope() { if (scope !== getScope()) reset(); }

    function isBlocked(webid) { syncScope(); return !!webid && blocked.has(webid); }

    function _send(cmd, webid) {
        const s = getSocket();
        if (s?.readyState !== WebSocket.OPEN) return false;
        try { return s.send(JSON.stringify({ cmd, webid })) !== false; }
        catch { return false; }
    }

    function block(webid) {
        syncScope();
        if (!webid || blocked.has(webid)) return;
        if (!_send('block', webid)) { showToast?.(t('common.updateFailed')); return false; }
        blocked.add(webid);
        podWriteBlocks([...blocked]).catch(() => {});   // opt-in (no-op unless synced)
        showToast?.(t('blocks.blocked'));
        onAfterChange?.();
    }

    function unblock(webid) {
        syncScope();
        if (!webid || !blocked.has(webid)) return;
        if (!_send('unblock', webid)) { showToast?.(t('common.updateFailed')); return false; }
        blocked.delete(webid);
        podWriteBlocks([...blocked]).catch(() => {});
        showToast?.(t('blocks.unblocked'));
        onAfterChange?.();
    }

    function toggle(webid) {
        if (isBlocked(webid)) unblock(webid); else block(webid);
    }

    // The gateway's list_blocks response is authoritative for this device.
    function handleBlocksEvent(webids) {
        syncScope();
        if (!Array.isArray(webids)) return;
        blocked.clear();
        for (const w of webids) if (typeof w === 'string') blocked.add(w);
        onAfterChange?.();
    }

    function requestBlocks() {
        return _send('list_blocks');
    }

    // Pod hydrate: block anything the pod has that this device doesn't. We do
    // NOT auto-unblock local-only blocks (keeping a block is the safe default;
    // removals propagate through explicit unblock).
    function reconcileFromPod(podWebids) {
        syncScope();
        if (!Array.isArray(podWebids)) return;
        for (const w of podWebids) if (typeof w === 'string' && !blocked.has(w)) block(w);
    }

    function renderBlockedList() {
        syncScope();
        const list = document.getElementById('settings-blocked-list');
        if (!list) return;
        list.innerHTML = '';
        if (!blocked.size) {
            const p = document.createElement('p');
            p.className = 'state-msg state-msg--start';
            p.textContent = t('blocks.none');
            list.appendChild(p);
            return;
        }
        for (const webid of blocked) {
            const row = document.createElement('div');
            row.className = 'list-row';
            const label = document.createElement('code');
            label.className = 'list-row__main list-row__code';
            label.textContent = webid;
            const btn = document.createElement('button');
            btn.textContent = t('blocks.unblock');
            btn.className = 'btn btn--outline btn--sm';
            const capturedScope = scope;
            btn.addEventListener('click', () => {
                if (capturedScope !== getScope()) return;
                unblock(webid); renderBlockedList();
            });
            row.appendChild(label);
            row.appendChild(btn);
            list.appendChild(row);
        }
    }

    // R65: push the current block set to the pod (on enabling sync).
    function pushToPod() {
        syncScope(); podWriteBlocks([...blocked]).catch(() => {}); }

    return {
        reset, isBlocked, block, unblock, toggle, handleBlocksEvent, requestBlocks,
        reconcileFromPod, renderBlockedList, pushToPod,
    };
}
