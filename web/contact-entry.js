import { t } from './i18n.js';
import { contactAddressFromInput, contactInputKind } from './invite.js';
import { isDmPeerWebId } from './webdm.js';
import { friendlyErrorKey } from './errors.js';

const REQUEST_ERRORS = {
    invalid_address: 'error.fr.invalid_address', delivery_failed: 'error.fr.delivery_failed',
    invalid_signature: 'error.fr.invalid_signature', expired: 'error.fr.expired', invite_not_found: 'error.fr.invite_not_found',
    contact_revoked: 'error.fr.contact_revoked', cannot_add_self: 'error.fr.cannot_add_self',
};

// One form intent owns its async work. A replacement account, socket or dialog
// cannot inherit its navigation, requests, busy state or delayed feedback.
export function createContactEntry({ getContext, getAccountContext = getContext, getMode, getPurpose, getSocket, getFriends,
    canLookupWebId, lookupWebId, openWebId, discoverPeer, setPendingRequest = () => {}, showToast,
    document: doc = globalThis.document, delay = setTimeout, requestId = () => crypto.randomUUID() }) {
    let generation = 0, active = null, pendingRequest = null;
    const sent = new Map(), ambiguous = new WeakSet();
    const element = id => doc.getElementById(id);
    const matches = intent => intent.generation === generation && intent.context === getContext()
        && intent.socket === getSocket() && intent.mode === getMode() && intent.purpose === getPurpose()
        && element('add-peer-modal')?.style.display === 'flex';
    function busy(value, key) {
        const button = element('add-peer-submit-btn'); button.disabled = value;
        if (key) button.textContent = t(key);
    }
    function reset() {
        if (pendingRequest) ambiguous.add(pendingRequest.socket);
        ++generation; active = null; pendingRequest = null; busy(false); setPendingRequest(false);
    }
    function responseRecord(event) {
        if (event.request_id != null) return sent.get(event.request_id);
        const record = pendingRequest;
        if (!record || ambiguous.has(record.socket)) return null;
        if (event.type === 'friend_request_sent' && event.target_address !== record.target
            && event.target_did !== record.target.slice(0, record.target.lastIndexOf('@'))) return null;
        return record;
    }
    function owned(record) { return record && !record.settled && record.account === getAccountContext() && record.socket === getSocket(); }
    function acknowledge(event) {
        if (event?.type !== 'friend_request_sent') return false;
        const record = responseRecord(event);
        if (!owned(record)) return false;
        record.settled = true;
        if (record === pendingRequest) {
            pendingRequest = null; setPendingRequest(false);
            if (matches(record.intent)) { busy(false, 'contact.sendRequest'); element('add-peer-modal').style.display = 'none'; }
        }
        return true;
    }
    function failed(event) {
        if (event?.type !== 'error') return false;
        const record = responseRecord(event);
        const tagged = event.cmd === 'send_friend_request';
        if (!tagged && (event.cmd || !REQUEST_ERRORS[event.message] || !record)) return false;
        if (owned(record)) {
            record.settled = true;
            if (record === pendingRequest) {
                pendingRequest = null; setPendingRequest(false);
                if (matches(record.intent)) {
                    busy(false, 'contact.sendRequest');
                    const error = element('add-peer-error'); error.style.color = '';
                    error.textContent = t(REQUEST_ERRORS[event.message] || friendlyErrorKey(event.message));
                }
            }
        }
        return true;
    }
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
        if (raw.includes('@')) {
            const id = requestId(), record = { intent, target: raw, socket: intent.socket, account: getAccountContext() };
            sent.set(id, record); pendingRequest = record;
            while (sent.size > 100) sent.delete(sent.keys().next().value);
            try { intent.socket.send(JSON.stringify({ cmd: 'send_friend_request', target_address: raw, request_id: id })); }
            catch (sendError) { sent.delete(id); pendingRequest = null; throw sendError; }
        }
        else {
            intent.socket.send(JSON.stringify({ cmd: 'resolve_did', did: raw }));
            setPendingRequest(false); busy(false, 'contact.sendRequest'); element('add-peer-modal').style.display = 'none';
        }
        return true;
    }
    return { submit, reset, acknowledge, failed };
}
