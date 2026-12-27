// Address and invite sharing, QR share and scan, and multi-device linking. Split out of main.js setupEventListeners.
export function setupSharing(main) {
    const {
        attachListener, canShareLinks, isCoarsePointer, shareLink, showCopyModal, t,
    } = main;
    attachListener('#my-address-short', 'click', main.copyMyAddress);
    attachListener('#copy-addr-btn', 'click', main.copyMyAddress);
    attachListener('#settings-proxion-address', 'click', main.copyMyAddress);
    attachListener('#settings-copy-address-btn', 'click', main.copyMyAddress);
    attachListener('#share-invite-btn', 'click', main.shareInviteLink);

    // R17.1: QR share panel buttons
    const _closeQrPanel = () => {
        document.getElementById('qr-share-panel').style.display = 'none';
    };
    attachListener('#qr-close-btn', 'click', _closeQrPanel);
    // Escape is handled via focus-trap closeTopmostDialog; outside click still closes the popover.
    document.addEventListener('click', (e) => {
        const panel = document.getElementById('qr-share-panel');
        if (!panel || panel.style.display === 'none') return;
        if (panel.contains(e.target) || e.target.closest('#share-invite-btn')) return;
        _closeQrPanel();
    });
    attachListener('#qr-download-btn', 'click', () => {
        const canvas = document.querySelector('#my-qr canvas');
        if (!canvas) return;
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = 'proxion-invite-qr.png';
        a.click();
    });
    attachListener('#qr-copy-invite-btn', 'click', () => {
        const link = window.proxionInviteLink || '';
        if (!link) return;
        navigator.clipboard.writeText(link)
            .then(() => main.showToast(t('onboarding.inviteCopied')))
            .catch(() => showCopyModal(link));
    });
    // Invite links also get a Share button on phones and tablets. On a
    // desktop the share sheet is a detour (and Windows drops the link
    // from its Copy), so Copy is the only action there.
    if (canShareLinks() && isCoarsePointer()) {
        document.querySelectorAll('button[data-share-from]').forEach((btn) => {
            btn.hidden = false;
            btn.addEventListener('click', async () => {
                const src = btn.dataset.shareFrom || '';
                const url = (src.startsWith('#')
                    ? document.querySelector(src)?.textContent
                    : window[src]) || '';
                const link = String(url).trim();
                if (!/^[a-z][\w+.-]*:\/\//i.test(link)) return;
                const r = await shareLink(link, { title: t('share.inviteTitle'), text: t('share.inviteText') });
                if (r === 'failed' || r === 'unsupported') {
                    navigator.clipboard.writeText(link)
                        .then(() => main.showToast(t('onboarding.inviteCopied')))
                        .catch(() => showCopyModal(link));
                }
            });
        });
    }
    attachListener('#qr-copy-short-btn', 'click', () => {
        const link = window.proxionShortInviteUrl || window.proxionInviteLink || '';
        if (!link) return;
        navigator.clipboard.writeText(link)
            .then(() => main.showToast(t('invite.shortLinkCopied')))
            .catch(() => showCopyModal(link));
    });

    // R17.2: QR scan — decode image and pre-fill add-peer input
    const scanInput = document.getElementById('scan-qr-input');
    // A real button opens the hidden file picker: a <label> around a
    // display:none input was never a tab stop.
    attachListener('#scan-qr-btn', 'click', () => scanInput?.click());
    if (scanInput) {
        scanInput.addEventListener('change', async (e) => {
            const file = e.target.files[0];
            const errEl = document.getElementById('scan-qr-error');
            if (!file) return;
            let result = null;
            let bitmap = null;
            try {
                bitmap = await createImageBitmap(file);
                const canvas = document.createElement('canvas');
                canvas.width = bitmap.width;
                canvas.height = bitmap.height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(bitmap, 0, 0);
                const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                result = typeof jsQR !== 'undefined' ? jsQR(imgData.data, imgData.width, imgData.height) : null;
            } catch (_) {
                result = null;
            } finally {
                bitmap?.close?.();
                scanInput.value = '';
            }
            if (!result) {
                if (errEl) { errEl.textContent = t('qr.notFound'); errEl.style.display = 'inline'; }
                return;
            }
            if (errEl) { errEl.textContent = ''; errEl.style.display = 'none'; }
            // extract proxion_address from invite URL param "from"
            let address = result.data;
            try {
                const u = new URL(result.data);
                const from = u.searchParams.get('from');
                if (from) address = decodeURIComponent(from);
            } catch (_) {}
            const peerInput = document.getElementById('add-peer-input');
            if (peerInput) {
                peerInput.value = address;
                peerInput.focus();
            }
        });
    }

    // --- Multi-device linking (delegation pairing) ---
    attachListener('#link-device-btn', 'click', () => {
        document.getElementById('settings-modal').style.display = 'none';
        main.pairing.startLinking();
    });
    attachListener('#device-link-approve', 'click', () => main.pairing.approve());
    attachListener('#device-link-deny', 'click', () => main.pairing.deny());
    // Close must release the gateway pairing session, not just hide the UI.
    attachListener('#device-link-close', 'click', () => main.pairing.deny());
    attachListener('#ob-link-device', 'click', (e) => {
        e.preventDefault();
        const ob = document.getElementById('onboarding-modal'); if (ob) ob.style.display = 'none';
        const m = document.getElementById('pair-device-modal'); if (m) m.style.display = 'flex';
        const inp = document.getElementById('pair-code-input'); if (inp) inp.focus();
    });
    attachListener('#pair-device-submit', 'click', () => {
        const inp = document.getElementById('pair-code-input');
        main.pairing.beginAsNewDevice((inp && inp.value.trim()) || '');
    });
    attachListener('#pair-device-cancel', 'click', () => {
        main.pairing.deny(); // release the gateway session if we already submitted
        const ob = document.getElementById('onboarding-modal'); if (ob) ob.style.display = 'flex';
    });
    // New device: scan the primary's pairing QR to fill the code field.
    const pairScan = document.getElementById('pair-scan-input');
    attachListener('#pair-scan-btn', 'click', () => pairScan?.click());
    if (pairScan) {
        pairScan.addEventListener('change', async (e) => {
            const file = e.target.files[0]; if (!file) return;
            const statusEl = document.getElementById('pair-device-status');
            let res = null;
            let bitmap = null;
            try {
                bitmap = await createImageBitmap(file);
                const c = document.createElement('canvas'); c.width = bitmap.width; c.height = bitmap.height;
                const cx = c.getContext('2d'); cx.drawImage(bitmap, 0, 0);
                const img = cx.getImageData(0, 0, c.width, c.height);
                res = typeof jsQR !== 'undefined' ? jsQR(img.data, img.width, img.height) : null;
            } catch (_) {
                res = null;
            } finally {
                bitmap?.close?.();
                pairScan.value = '';
            }
            if (!res) {
                if (statusEl) statusEl.textContent = t('qr.notFound');
                return;
            }
            let obj = null;
            try { obj = JSON.parse(res.data); } catch (_) { /* not a pairing QR */ }
            if (obj && obj.code) {
                const inp = document.getElementById('pair-code-input');
                if (inp) { inp.value = obj.code; inp.focus?.(); }
                if (statusEl && statusEl.textContent === t('qr.notFound')) statusEl.textContent = '';
            } else if (statusEl) {
                statusEl.textContent = t('qr.notFound');
            }
        });
    }
}
