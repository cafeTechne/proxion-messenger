// peer-key-notice.js: persistent in-conversation notice when a contact's E2E
// X25519 key changes. Per-contact state lives in sealed appStorage under the
// same account-scoped namespace as verification marks, so it survives reloads
// and clears when the contact is verified for the new key or dismissed.

import { t } from './i18n.js';
import { icon } from './icons.js';
import { appStorage } from './sealed-local.js';
import { cachedPeerPub, e2eScopedKey, isPeerVerified } from './e2e.js';

export const PEER_KEY_CHANGED_PREFIX = 'proxion_e2e_key_changed_';

export function createPeerKeyNotice({
    storage = appStorage,
    scopeKey = e2eScopedKey,
    getPeerPub = cachedPeerPub,
    isVerified = isPeerVerified,
    getActivePeer,
    resolveName,
    compareSafetyNumber,
    openPeerDm,
    showToast,
    doc = document,
} = {}) {
    const announced = new Map(); // peerId -> pub already toasted on this page

    function _key(peerId) {
        return scopeKey(PEER_KEY_CHANGED_PREFIX + peerId);
    }

    function _nameOf(peerId) {
        return (resolveName && resolveName(peerId)) || (peerId.slice(0, 20) + '…');
    }

    function _readPending(peerId) {
        if (!peerId || typeof peerId !== 'string') return null;
        try { return storage.getItem(_key(peerId)) || null; } catch { return null; }
    }

    function _removePending(peerId) {
        if (!peerId || typeof peerId !== 'string') return;
        try { storage.removeItem(_key(peerId)); } catch { /* ignore */ }
    }

    function hasPending(peerId) {
        const recorded = _readPending(peerId);
        if (!recorded) return false;
        const current = getPeerPub?.(peerId) || null;
        if (!current) return false;
        if (isVerified?.(peerId)) {
            _removePending(peerId);
            return false;
        }
        return recorded === current;
    }

    function handleChanged(peerId) {
        if (!peerId || typeof peerId !== 'string') return;
        const pub = getPeerPub?.(peerId) || null;
        if (!pub) return;
        try { storage.setItem(_key(peerId), pub); } catch { /* ignore */ }
        if (announced.get(peerId) !== pub) {
            announced.set(peerId, pub);
            const opts = openPeerDm
                ? { action: { label: t('dmMedia.openConversation'), onClick: () => openPeerDm(peerId) } }
                : undefined;
            showToast?.(t('keyChange.toast', { name: _nameOf(peerId) }), 'warning', opts);
        }
        renderBar(getActivePeer?.());
    }

    function clear(peerId) {
        if (!peerId || typeof peerId !== 'string') return;
        announced.delete(peerId);
        _removePending(peerId);
        renderBar(getActivePeer?.());
    }

    function dismiss(peerId) {
        const bar = doc?.getElementById?.('peer-key-bar');
        const restoreFocus = !!(bar && doc?.activeElement && bar.contains?.(doc.activeElement));
        clear(peerId);
        if (restoreFocus) {
            const input = doc?.getElementById?.('message-input');
            if (input && !input.disabled && typeof input.focus === 'function') input.focus();
        }
    }

    function reset() {
        announced.clear();
        const bar = doc?.getElementById?.('peer-key-bar');
        if (bar) { bar.replaceChildren(); bar.hidden = true; }
    }

    function _button(label, action, cls, onClick) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = cls;
        b.dataset.action = action;
        b.textContent = label;
        b.addEventListener('click', onClick);
        return b;
    }

    // The notice on the open DM, or nothing when that contact's key is unchanged.
    function renderBar(peerId) {
        const bar = doc?.getElementById?.('peer-key-bar');
        if (!bar) return false;
        bar.replaceChildren();
        if (!hasPending(peerId)) {
            bar.hidden = true;
            return false;
        }
        const name = _nameOf(peerId);
        const body = doc.createElement('div');
        body.className = 'peer-key-bar__body';
        const glyph = doc.createElement('span');
        glyph.className = 'peer-key-bar__icon';
        glyph.innerHTML = icon('exclamation-triangle', { size: 16 });
        const text = doc.createElement('p');
        text.className = 'peer-key-bar__text';
        const title = doc.createElement('strong');
        title.className = 'peer-key-bar__title';
        title.textContent = t('keyChange.notice', { name });
        const detail = doc.createElement('span');
        detail.textContent = t('keyChange.detail');
        text.append(title, doc.createTextNode(' '), detail);
        body.append(glyph, text);

        const actions = doc.createElement('div');
        actions.className = 'peer-key-bar__actions';
        actions.append(
            _button(t('pqkey.compare'), 'compare', 'btn btn--slate btn--sm', () => compareSafetyNumber?.(peerId)),
            _button(t('common.dismiss'), 'dismiss', 'btn btn--outline btn--sm', () => dismiss(peerId)),
        );
        bar.append(body, actions);
        bar.hidden = false;
        return true;
    }

    return { handleChanged, clear, dismiss, reset, hasPending, renderBar };
}
