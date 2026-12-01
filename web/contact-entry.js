import { t } from './i18n.js';
import { contactAddressFromInput, contactInputKind } from './invite.js';
import { isDmPeerWebId } from './webdm.js';

// One form intent owns its async work. A replacement account, socket or dialog
// cannot inherit its navigation, requests, busy state or delayed feedback.
export function createContactEntry({ getContext, getMode, getPurpose, getSocket, getFriends,
    canLookupWebId, lookupWebId, openWebId, discoverPeer, setPendingRequest, showToast,
    document: doc = globalThis.document, delay = setTimeout }) {
    let generation = 0, active = null;
    const element = id => doc.getElementById(id);
    const matches = intent => intent.generation === generation && intent.context === getContext()
        && intent.socket === getSocket() && intent.mode === getMode() && intent.purpose === getPurpose()
        && element('add-peer-modal')?.style.display === 'flex';
    function busy(value, key) {
        const button = element('add-peer-submit-btn'); button.disabled = value;
        if (key) button.textContent = t(key);
    }
    function reset() { ++generation; active = null; busy(false); setPendingRequest(false); }
    function submit() {
        if (active && matches(active)) return active.promise;
        if (element('add-peer-submit-btn').disabled) return Promise.resolve(false);
        const intent = { generation: ++generation, context: getContext(), socket: getSocket(), mode: getMode(),
            purpose: getPurpose(), raw: element('add-peer-input').value.trim() };
        active = intent;
        intent.promise = perform(intent).catch(() => {
            if (matches(intent)) { setPendingRequest(false); busy(false, 'btn.add'); element('add-peer-error').textContent = t('error.fr.delivery_failed'); }
            return false;
        }).finally(() => { if (active === intent) active = null; });
        return intent.promise;
    }
    async function perform(intent) {
        const error = element('add-peer-error');
        let raw = intent.raw;
        if (!raw) { error.textContent = t('contact.enterAddress'); return false; }
        if (intent.mode === 'web') {
            if (raw.startsWith('http')) {
                try { const from = new URL(raw).searchParams.get('from'); if (from && isDmPeerWebId(from)) raw = from; } catch { /* Validate below. */ }
            }
            const kind = contactInputKind(raw);
            if (kind !== 'webid') { error.textContent = t(kind === 'proxion' ? 'contact.desktopAddressInWeb' : 'contact.notAWebId'); return false; }
            if (intent.purpose !== 'friend') {
                busy(true, 'contact.lookingUp'); await lookupWebId(raw).catch(() => false);
                if (!matches(intent)) return false;
                busy(false, 'btn.add'); openWebId(raw); element('add-peer-modal').style.display = 'none'; return true;
            }
            const friends = getFriends();
            if (!friends?.view().ready) { error.textContent = t('friends.loading'); return false; }
            busy(true, 'contact.sending');
            let result;
            try { result = await friends.request(raw); } catch { result = { ok: false }; }
            if (!matches(intent) || friends !== getFriends()) return false;
            busy(false, 'friends.sendRequest');
            if (!result?.ok) { error.textContent = t(result?.reason === 'blocked' ? 'contact.unblockToAdd' : 'friends.actionFailed'); return false; }
            element('add-peer-modal').style.display = 'none';
            showToast(t(friends.stateFor(raw).queued ? 'friends.savedForDelivery' : 'friends.requestSent')); return true;
        }
        if (!intent.socket || intent.socket.readyState !== 1) { error.textContent = t('conn.notConnectedGateway'); return false; }
        if (contactInputKind(raw) === 'webid') {
            if (!canLookupWebId() || !isDmPeerWebId(raw)) { error.textContent = t('contact.webIdNeedsPod'); return false; }
            busy(true, 'contact.lookingUp'); await lookupWebId(raw).catch(() => false);
            if (!matches(intent)) return false;
            busy(false, 'btn.add'); openWebId(raw); element('add-peer-modal').style.display = 'none'; return true;
        }
        const parsed = contactAddressFromInput(raw); raw = parsed.address;
        error.textContent = ''; error.style.color = '';
        if (!parsed.shortLink && !raw.includes('@') && !raw.startsWith('did:key:')) { error.textContent = t('error.fr.invalid_address'); return false; }
        if (parsed.shortLink || raw.includes('@') && (raw.includes('http') || raw.startsWith('did:'))) {
            busy(true, 'contact.lookingUp'); const discovered = await discoverPeer(raw);
            if (!matches(intent)) return false;
            busy(false, 'contact.sendRequest');
            if (!discovered) { error.textContent = t('error.fr.delivery_failed'); return false; }
            if (parsed.shortLink) {
                raw = discovered.address || (discovered.did && discovered.gateway_http_url ? `${discovered.did}@${discovered.gateway_http_url}` : '');
                if (!raw.includes('@')) { error.textContent = t('error.fr.delivery_failed'); return false; }
            }
            const found = t('contact.found', { name: discovered.display_name || (discovered.did || '').slice(0, 20), fingerprint: discovered.fingerprint || '' });
            error.style.color = 'var(--color-success-soft)'; error.textContent = found;
            delay(() => { if (matches(intent) && error.textContent === found) { error.textContent = ''; error.style.color = ''; } }, 3000);
        }
        if (!matches(intent) || intent.socket.readyState !== 1) return false;
        busy(true, 'contact.sending'); setPendingRequest(true);
        if (raw.includes('@')) intent.socket.send(JSON.stringify({ cmd: 'send_friend_request', target_address: raw }));
        else {
            intent.socket.send(JSON.stringify({ cmd: 'resolve_did', did: raw }));
            setPendingRequest(false); busy(false, 'contact.sendRequest'); element('add-peer-modal').style.display = 'none';
        }
        return true;
    }
    return { submit, reset };
}
