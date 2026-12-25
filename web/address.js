import { t } from './i18n.js';
import { icon } from './icons.js';
import { appStorage } from './sealed-local.js';
// address.js — the user's own Proxion address bar + invite sharing: copy
// address, render the QR code, open the QR share panel, and update the address
// bar from a gateway event.
//
// A factory with no host mutable state. showToast / showCopyModal are injected;
// QRCode and the window.proxion* invite globals stay global. Returned functions
// are destructured into same-named bindings in main.js.
export function createAddress({ showToast, showCopyModal, getScope = () => '' }) {

    let serial = 0, timer = null, lastAddress = '', sharingReady = true, ownerScope = null;
    function restoreButton() {
        const btn = document.getElementById('copy-addr-btn');
        if (!btn) return;
        btn.innerHTML = icon('copy', { size: 14 });
        btn.setAttribute?.('aria-label', t('ui.copyAddress')); btn.title = t('ui.copyAddress');
    }
    function reset() {
        serial++; clearTimeout(timer); timer = null; sharingReady = false; ownerScope = null; lastAddress = '';
        restoreButton();
        for (const id of ['my-address-short', 'settings-proxion-address', 'my-qr']) {
            const el = document.getElementById(id); if (el) { el.textContent = ''; el.title = ''; if (id === 'my-qr') el.innerHTML = ''; }
        }
        for (const id of ['my-address-bar', 'qr-share-panel']) { const el = document.getElementById(id); if (el) el.style.display = 'none'; }
    }
    async function copyMyAddress() {
        let addr = lastAddress;
        try { addr = appStorage.getItem('proxion_my_address') || addr; } catch { /* the displayed address can still be copied */ }
        if (!addr) return false;
        const stamp = ++serial, scope = getScope(); clearTimeout(timer); restoreButton();
        const current = () => stamp === serial && scope === getScope();
        try {
            if (!navigator.clipboard?.writeText) throw Error('clipboard_unavailable');
            await navigator.clipboard.writeText(addr);
            if (!current()) return false;
            showToast(t('address.copied'));
            const btn = document.getElementById('copy-addr-btn');
            if (btn) {
                btn.innerHTML = icon('check', { size: 14 }); btn.setAttribute?.('aria-label', t('common.copied')); btn.title = t('common.copied');
                timer = setTimeout(() => { timer = null; if (current()) restoreButton(); }, 2000);
            }
            return true;
        } catch { if (current()) showCopyModal(addr); return false; }
    }

    // R17.1: Render QR code into #my-qr container
    function renderMyQR(url) {
        if (!url || typeof QRCode === 'undefined') return;
        const container = document.getElementById('my-qr');
        if (!container) return;
        container.innerHTML = '';
        new QRCode(container, {
            text: url,
            width: 200,
            height: 200,
            colorDark: '#0f172a',
            colorLight: '#ffffff',
            correctLevel: QRCode.CorrectLevel.M,
        });
    }

    // R17.1: Open QR share panel anchored near the button
    function shareInviteLink() {
        const link = window.proxionInviteLink;
        if (!sharingReady || (ownerScope !== null && ownerScope !== getScope()) || !link) { showToast(t('address.noInviteLink')); return; }
        const panel = document.getElementById('qr-share-panel');
        if (!panel) return;
        // A phone camera cannot open a proxion:// link, so the QR carries the
        // https invite. Its landing page offers "Open the desktop app" itself.
        renderMyQR(window.proxionShortInviteUrl || link);
        // position near the top inline-end corner
        panel.style.top = '64px';
        panel.style.insetInlineEnd = '12px';
        panel.style.insetInlineStart = 'auto';
        panel.style.display = 'block';
    }

    function updateMyAddressBar(addr) {
        if (!addr) { reset(); return; }
        if (lastAddress !== addr || ownerScope !== getScope()) reset();
        lastAddress = addr; sharingReady = true; ownerScope = getScope();
        const bar = document.getElementById("my-address-bar");
        const short = document.getElementById("my-address-short");
        const full = document.getElementById("settings-proxion-address");
        if (full) full.textContent = addr || "";
        if (!addr || !bar || !short) return;
        const atIdx = addr.lastIndexOf("@");
        const truncDid = addr.slice(0, 20) + "…";
        // The scheme is left off the short form so host and port fit the
        // sidebar; the tooltip and the copy action keep the full address.
        const domain = atIdx > -1 ? "@" + addr.slice(atIdx + 1).replace(/^[a-z]+:\/\//i, "") : "";
        short.textContent = truncDid + domain;
        short.title = addr;
        bar.style.display = "flex";
    }

    return { reset, copyMyAddress, renderMyQR, shareInviteLink, updateMyAddressBar };
}
