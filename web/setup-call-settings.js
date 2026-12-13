// Settings wiring for calls and connectivity, finished transfers and advanced options. Split out of main.js setupEventListeners.
export function setupCallSettings(main) {
    const {
        TRANSFER_RETENTION, _closeSettings, _syncDesktopDirect, attachListener, loadFileRoute,
        loadTransferRetention, saveFileRoute, savePublicStun, saveTransferRetention, setFieldError,
        showConfirm, t,
    } = main;
    attachListener('#settings-cancel-btn', 'click', _closeSettings);

    // R91: Calls / connectivity — self-test and in-app relay config.
    attachListener('#calls-test-btn', 'click', async () => {
        const res = document.getElementById('calls-test-result');
        if (res) { res.style.display = ''; res.style.color = 'var(--text-secondary)'; res.textContent = t('conn.test.testing'); }
        let out;
        try { out = await main.voice.testConnectivity(); } catch (_) { out = null; }
        if (!res) return;
        const level = out?.verdict?.level || 'none';
        const color = level === 'relay' ? 'var(--color-success-soft)'
            : level === 'stun' ? 'var(--color-warning-soft)'
                : 'var(--color-danger-soft)';
        res.style.color = color;
        res.textContent = t(out?.verdict?.i18nKey || 'conn.test.none');
    });
    attachListener('#calls-relay-save', 'click', () => {
        const url = (document.getElementById('calls-relay-url')?.value || '').trim();
        const username = (document.getElementById('calls-relay-user')?.value || '').trim();
        const password = (document.getElementById('calls-relay-pass')?.value || '').trim();
        // Inline error under the field (role=alert), not only a toast.
        const _relayInput = document.getElementById('calls-relay-url');
        if (!/^turns?:/i.test(url)) {
            setFieldError(_relayInput, t('conn.relay.badUrl'));
            _relayInput?.focus();
            return;
        }
        setFieldError(_relayInput, '');
        try {
            localStorage.setItem('proxion_user_relay', JSON.stringify({ url, username, password }));
            main.voice.state._turnIceServer = null;   // re-resolve on next call
            main._applyFileRoute();
            main.showToast(t('conn.relay.saved'));
        } catch (_) {}
    });
    attachListener('#calls-relay-clear', 'click', () => {
        showConfirm(t('confirm.removeRelay.body'), () => {
            try { localStorage.removeItem('proxion_user_relay'); } catch (_) {}
            ['calls-relay-url', 'calls-relay-user', 'calls-relay-pass'].forEach(id => {
                const el = document.getElementById(id); if (el) el.value = '';
            });
            setFieldError(document.getElementById('calls-relay-url'), '');
            main.voice.state._turnIceServer = null;
            main._applyFileRoute();
            main.showToast(t('conn.relay.cleared'));
        }, null, { title: t('confirm.removeRelay.title'), confirmLabel: t('confirm.removeRelay.verb'), danger: true });
    });
    {
        const photoToggle = document.getElementById('settings-photo-metadata-toggle');
        if (photoToggle) photoToggle.checked = main._photoMetadataStripping();
    }
    {
        const row = document.getElementById('settings-desktop-direct-row'), toggle = document.getElementById('settings-desktop-direct-toggle');
        if (row) row.hidden = main.transport.mode === 'web';
        if (toggle) toggle.checked = main._desktopDirectEnabled();
    }
    attachListener('#settings-desktop-direct-toggle', 'change', (e) => {
        try { if (e.target.checked) localStorage.removeItem('proxion_desktop_direct_files'); else localStorage.setItem('proxion_desktop_direct_files', '0'); } catch { /* Session only. */ }
        _syncDesktopDirect();
        // Peers read file capabilities from the signer document: publish the change.
        main.crossMode?.republishIdentity?.().catch(() => {});
    });
    attachListener('#settings-photo-metadata-toggle', 'change', (e) => {
        try { if (e.target.checked) localStorage.removeItem('proxion_keep_photo_metadata'); else localStorage.setItem('proxion_keep_photo_metadata', '1'); } catch { /* Session only. */ }
    });
    // Self-deleting transfer metadata (Settings > Calls > Forget finished transfers).
    async function _forgetFinishedTransfers(maxAgeMs) {
        const service = main._browserDirectFiles;
        if (!service?.forgetFinished || !service.ready()) return null;
        // Smokes pass a shorter age; the timers always use the setting.
        const age = Number.isSafeInteger(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : TRANSFER_RETENTION[loadTransferRetention()];
        const result = await service.forgetFinished({ maxAgeMs: age }).catch(() => null);
        main._browserDirectPanel?.changed?.();
        return result;
    }
    window.proxionForgetTransfers = _forgetFinishedTransfers;   // for smokes
    setTimeout(() => _forgetFinishedTransfers(), 60000);
    setInterval(() => _forgetFinishedTransfers(), 10 * 60000);
    {
        const retention = document.getElementById('files-retention-select');
        if (retention) retention.value = loadTransferRetention();
    }
    attachListener('#files-retention-select', 'change', (e) => {
        try { saveTransferRetention(e.target.value); } catch { e.target.value = loadTransferRetention(); }
        _forgetFinishedTransfers();
    });
    attachListener('#files-route-select', 'change', (e) => {
        try { saveFileRoute(e.target.value); } catch { e.target.value = loadFileRoute(); }
        main._applyFileRoute();
    });
    main._applyFileRoute();
    attachListener('#calls-public-stun-toggle', 'change', (e) => savePublicStun(e.target.checked));
    attachListener('#calls-default-relay-toggle', 'change', (e) => {
        try {
            if (e.target.checked) localStorage.removeItem('proxion_no_default_relay');
            else localStorage.setItem('proxion_no_default_relay', '1');
        } catch (_) {}
    });

    // G1: Advanced settings progressive disclosure
    attachListener('#settings-advanced-toggle', 'click', () => {
        const adv = document.getElementById('settings-advanced');
        const open = adv.style.display === 'none';
        adv.style.display = open ? '' : 'none';
        document.getElementById('settings-advanced-toggle').setAttribute('aria-expanded', String(open));
        document.getElementById('settings-advanced-caret').textContent = open ? '▴' : '▾';
    });
}
