// Gateway ownership: the one-time claim of a public gateway and the owner list
// in Settings.
//
// A gateway that requires sign-in by configuration (a server, not the desktop
// app) starts with no owner and logs a link like https://host/#claim=CODE.
// Opening it signs in as usual and then presents the code once. The fragment
// is taken out of the address bar before anything else runs, so it never
// stays in history or a bookmark, and a fragment is never sent in a request.
// Without the link, an unclaimed gateway shows a banner that asks for the
// code (or the operator's admin token).
//
// createOwnerClaim({ send, showToast, showConfirm, showPromptModal, t, escHtml, initialCode })

const CODE_RE = /^[A-Za-z0-9_-]{16,256}$/;

/** Read and strip a `#claim=CODE` fragment. Returns the code, or '' when the
 *  fragment is absent or malformed (a malformed one is still stripped). */
export function takeClaimFragment(loc, hist) {
    const hash = String(loc?.hash || '');
    if (!hash.startsWith('#claim=')) return '';
    let code = '';
    try { code = decodeURIComponent(hash.slice('#claim='.length)); } catch { code = ''; }
    try {
        hist?.replaceState?.(hist.state ?? null, '', String(loc.pathname || '/') + String(loc.search || ''));
    } catch { /* an address we cannot rewrite still must not be used twice */ }
    return CODE_RE.test(code) ? code : '';
}

export function createOwnerClaim({ send, showToast, showConfirm, showPromptModal, t, escHtml,
    initialCode = '', doc = document, getScope = () => '' } = {}) {
    let pending = initialCode || '';
    let owner = false;
    let selfId = '';
    let revision = 0, listRevision = 0, prompting = null;
    let scope = getScope();
    function reset() {
        revision++; listRevision++; prompting = null;
        scope = getScope(); selfId = ''; setOwner(false); setBanner(false);
        const list = doc.getElementById('settings-owner-devices-list');
        if (list) list.innerHTML = '';
    }
    function syncScope() { if (scope !== getScope()) reset(); }
    function transmit(payload) {
        try { if (send(payload) !== false) return true; } catch { /* disconnected */ }
        showToast(t('common.updateFailed')); return false;
    }

    const banner = () => doc.getElementById('owner-claim-banner');
    const setBanner = (on) => banner()?.classList.toggle('visible', !!on);
    const section = () => doc.getElementById('settings-owner-devices');

    function setOwner(on) {
        owner = !!on;
        const s = section();
        if (s) s.hidden = !owner;
    }

    /** On every `registered`: an owner needs nothing; a pending link claims;
     *  otherwise an unclaimed gateway offers the banner. */
    function onRegistered(event) {
        syncScope(); revision++; listRevision++; prompting = null;
        selfId = event?.webid || '';
        setOwner(event?.owner);
        if (owner) {
            pending = '';
            setBanner(false);
            return;
        }
        if (pending) {
            const code = pending;
            if (transmit({ cmd: 'claim_gateway', code })) pending = '';
            else setBanner(true);
            return;
        }
        setBanner(!!event?.claimable);
    }

    async function promptForCode() {
        syncScope();
        if (prompting) return;
        const token = {}, capturedScope = scope, capturedRevision = revision;
        prompting = token;
        try {
            const value = await showPromptModal(t('claim.prompt'), {
                title: t('claim.title'), confirmLabel: t('claim.verb'), type: 'password', required: true,
            });
            if (getScope() !== capturedScope || revision !== capturedRevision || prompting !== token) return;
            const code = String(value || '').trim();
            if (code) transmit({ cmd: 'claim_gateway', code });
        } catch { /* cancelled or replaced modal */ }
        finally { if (prompting === token) prompting = null; }
    }

    function onClaimed() {
        setBanner(false);
        setOwner(true);
        showToast(t('claim.done'));
    }

    function onClaimFailed(event) {
        const reason = event?.reason;
        if (reason === 'rate_limited') showToast(t('claim.failed.rateLimited'));
        else if (reason === 'already_claimed') showToast(t('claim.failed.alreadyClaimed'));
        else if (reason === 'auth_required') showToast(t('claim.failed.authRequired'));
        else showToast(t('claim.failed.invalid'));
        setBanner(reason !== 'already_claimed' && reason !== 'auth_required');
    }

    function requestOwnerDevices() {
        syncScope();
        if (owner) return transmit({ cmd: 'list_owner_devices' });
        return false;
    }

    function renderOwnerDevices(event) {
        syncScope();
        if (!owner || !Array.isArray(event?.devices)) return;
        const list = doc.getElementById('settings-owner-devices-list');
        const listToken = ++listRevision, capturedScope = scope, capturedRevision = revision;
        if (!list) return;
        const devices = Array.isArray(event?.devices) ? event.devices : [];
        list.innerHTML = devices.map((d) => {
            const did = String(d?.did || '');
            const name = escHtml(d?.display_name || did.slice(0, 24));
            const meta = d?.self ? t('owners.thisDevice') : escHtml(did.slice(0, 24));
            return `<div class="list-row">
                <span class="list-row__main">${name}<br><span class="list-row__meta">${meta}</span></span>
                <button data-owner-did="${escHtml(did)}" class="link-btn link-btn--danger">${escHtml(t('owners.remove'))}</button>
            </div>`;
        }).join('');
        list.querySelectorAll('[data-owner-did]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const current = () => owner && scope === getScope() && scope === capturedScope
                    && revision === capturedRevision && listRevision === listToken;
                if (current()) removeOwner(btn.dataset.ownerDid, devices.length, current);
            });
        });
    }

    function removeOwner(did, count, current) {
        if (!did || !current()) return;
        const self = did === selfId;
        if (!self) {
            transmit({ cmd: 'remove_owner_device', did });
            return;
        }
        // Removing yourself takes away your own owner rights; as the last owner
        // it leaves the gateway unclaimed.
        showConfirm(t(count <= 1 ? 'owners.removeSelfLast' : 'owners.removeSelf'), () => {
            if (current() && transmit({ cmd: 'remove_owner_device', did, confirm: true })) listRevision++;
        }, null, { title: t('owners.removeSelfTitle'), confirmLabel: t('owners.remove'), danger: true });
    }

    function onOwnerDeviceRemoved(event) {
        if (event?.did && event.did === selfId) {
            revision++; listRevision++; setOwner(false);
            const list = doc.getElementById('settings-owner-devices-list');
            if (list) list.innerHTML = '';
        }
    }

    doc.getElementById('owner-claim-btn')?.addEventListener('click', () => { promptForCode(); });

    return {
        onRegistered, onClaimed, onClaimFailed, promptForCode,
        requestOwnerDevices, renderOwnerDevices, onOwnerDeviceRemoved,
        reset, isOwner: () => { syncScope(); return owner; }, hasPending: () => !!pending,
    };
}
