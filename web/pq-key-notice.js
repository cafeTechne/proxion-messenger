// pq-key-notice.js: a contact's pinned post-quantum signing key changed. The
// gateway stops sealing to them until the user accepts the new key. This keeps
// the pending changes it reports, shows the notice on that contact's DM with the
// new fingerprint, and sends the accept decision.

import { t } from './i18n.js';
import { icon } from './icons.js';

export function createPqKeyNotice({ getSocket, showConfirm, showToast, getActivePeer, resolveName, compareSafetyNumber, openPeerDm, getScope = () => '', doc = document }) {
    const pending = new Map();      // peer did -> { peer_did, pq_sig_pub, fingerprint }
    const announced = new Map();    // peer did -> key already toasted on this page

    let scope, epoch = 0, cancelReview = null;
    function reset() {
        epoch++; pending.clear(); announced.clear();
        if (typeof cancelReview === 'function') cancelReview();
        cancelReview = null;
        const bar = doc.getElementById('pq-key-bar');
        if (bar) { bar.replaceChildren(); bar.hidden = true; }
    }
    function ensureScope() {
        const next = getScope();
        if (scope !== next) { reset(); scope = next; }
    }
    function get(peerDid) { ensureScope(); return (peerDid && pending.get(peerDid)) || null; }
    function nameOf(c) {
        return (resolveName && resolveName(c.peer_did)) || (c.peer_did.slice(0, 20) + '…');
    }

    // gateway event peer_pq_key_changed
    function handleChanged(event) {
        ensureScope();
        if (!event || typeof event.peer_did !== 'string' || !event.peer_did
            || typeof event.pq_sig_pub !== 'string' || !event.pq_sig_pub) return;
        const c = {
            peer_did: event.peer_did,
            pq_sig_pub: event.pq_sig_pub,
            fingerprint: typeof event.fingerprint === 'string' ? event.fingerprint : '',
        };
        pending.set(c.peer_did, c);
        if (announced.get(c.peer_did) !== c.pq_sig_pub) {
            announced.set(c.peer_did, c.pq_sig_pub);
            const opts = openPeerDm
                ? { action: { label: t('dmMedia.openConversation'), onClick: () => openPeerDm(c.peer_did) } }
                : undefined;
            showToast?.(t('pqkey.toast', { name: nameOf(c) }), 'warning', opts);
        }
        renderBar(getActivePeer?.());
    }

    // gateway event peer_pq_key_accepted
    function handleAccepted(event) {
        ensureScope();
        if (!event?.peer_did) return;
        if (event.accepted) {
            pending.delete(event.peer_did);
            announced.delete(event.peer_did);
            showToast?.(t('pqkey.accepted'));
            renderBar(getActivePeer?.());
        } else if (get(event.peer_did)) {
            showToast?.(t('common.updateFailed'));
        }
    }

    function accept(peerDid) {
        const c = get(peerDid);
        if (!c) return;
        const owner = getScope(), socket = getSocket(), stamp = epoch;
        const current = () => owner === getScope() && socket === getSocket() && stamp === epoch && get(c.peer_did) === c;
        cancelReview = showConfirm(t('pqkey.confirm.body', { name: nameOf(c) }), () => {
            if (!current()) return;
            try {
                if (socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify({
                    cmd: 'accept_peer_pq_key', peer_did: c.peer_did, expected_pq_sig_pub: c.pq_sig_pub })) !== false) return;
            } catch { /* keep the notice for retry */ }
            showToast?.(t('common.updateFailed'));
        }, null, { title: t('pqkey.confirm.title'), confirmLabel: t('pqkey.accept'), danger: true });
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
    function renderBar(peerDid) {
        const bar = doc.getElementById('pq-key-bar');
        if (!bar) return;
        const c = get(peerDid);
        bar.replaceChildren();
        if (!c) { bar.hidden = true; return; }
        const name = nameOf(c);
        const title = doc.createElement('p');
        title.className = 'pq-key-bar__title';
        const glyph = doc.createElement('span');
        glyph.className = 'pq-key-bar__icon';
        glyph.innerHTML = icon('exclamation-triangle', { size: 16 });
        title.append(glyph, doc.createTextNode(' ' + t('pqkey.notice', { name })));
        const row = doc.createElement('div');
        row.className = 'pq-key-bar__row';
        const label = doc.createElement('span');
        label.textContent = t('pqkey.fingerprint');
        const fp = doc.createElement('code');
        fp.className = 'pq-key-bar__fingerprint';
        fp.textContent = c.fingerprint;
        row.append(label, doc.createTextNode(' '), fp);
        const warn = doc.createElement('p');
        warn.className = 'pq-key-bar__warning';
        warn.textContent = t('pqkey.warning', { name });
        const actions = doc.createElement('div');
        actions.className = 'pq-key-bar__actions';
        actions.append(
            _button(t('pqkey.compare'), 'compare', 'btn btn--slate btn--sm', () => compareSafetyNumber?.(c.peer_did)),
            _button(t('pqkey.accept'), 'accept', 'btn btn--outline btn--sm', () => accept(c.peer_did)));
        bar.append(title, row, warn, actions);
        bar.hidden = false;
    }

    return { reset, handleChanged, handleAccepted, renderBar, accept, get };
}
