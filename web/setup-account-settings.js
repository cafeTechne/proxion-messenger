// Settings wiring for pod sign-in and sign-out, identity reset, autostart, export and import, and read receipts. Split out of main.js setupEventListeners.
import { appStorage } from './sealed-local.js';
import { setupApkUpdate } from './apk-update.js';
export function setupAccountSettings(main) {
    const {
        LOCAL_DATABASES, _invalidateWebRoomSession, accountDbName, attachListener, gatewayUrl,
        initPodSettingsPanel, podWriteMutes, purgeWebAccount, pushAllGifsToPod, pushAllSavedToPod,
        pushSettingsToPod, resetLocalData, showConfirm, solidLogin, solidLogout, t,
    } = main;
    const _settingsLogin = (url) => Promise.resolve(solidLogin(url))
        .catch(() => main.showToast(t('web.signin.failed'), 'error'));
    attachListener('#settings-solid-privatedatapod', 'click', () => _settingsLogin('https://privatedatapod.com'));
    attachListener('#settings-solid-inrupt', 'click', () => _settingsLogin('https://inrupt.net'));
    attachListener('#settings-solid-custom-btn', 'click', () => {
        const url = (document.getElementById('settings-solid-custom-url')?.value || '').trim();
        if (!url.startsWith('https://')) { main.showToast(t('pod.urlMustHttps'), 'error'); return; }
        _settingsLogin(url);
    });
    // Disconnect from the CSS/Solid pod without touching the local identity key or
    // room/message history. The user's DID, display name, and all rooms are preserved.
    async function _signOutOfPod() {
        main._pendingSendsUi.reset();
        main._assetInventory?.reset(); main._podCapacity?.reset();
        // Browser build: there is no gateway holding pod credentials. End
        // the Solid session, forget this account here, and reload to the
        // sign-in screen.
        if (main.transport.mode === 'web') {
            _invalidateWebRoomSession();
            try { await solidLogout(); } catch (_) {}
            purgeWebAccount(appStorage);
            await appStorage.flush();
            window.location.reload();
            return;
        }
        if (window.__TAURI__?.core?.invoke) {
            window.__TAURI__.core.invoke('clear_pod_credentials').catch(() => {});
        }
        // Tell the gateway to drop the pod credentials. Over a shared link
        // the HTTP endpoint answers 403 (it does not throw), so fall back to
        // the owner's WebSocket command and wait for pod_disconnected;
        // otherwise sign-out looked done while the gateway kept syncing.
        let _dropped = false;
        try { _dropped = (await fetch(gatewayUrl('/api/pod-disconnect'), { method: 'POST' })).ok; } catch (_) { /* offline */ }
        if (!_dropped && main.socket && main.socket.readyState === WebSocket.OPEN) {
            _dropped = await new Promise((resolve) => {
                main._podDisconnectWaiter = resolve;
                main.socket.send(JSON.stringify({ cmd: 'disconnect_pod' }));
                setTimeout(() => resolve(false), 5000);
            });
            main._podDisconnectWaiter = null;
        }
        if (!_dropped) {
            main.showToast(t('pod.signOutFailed'), 'error');
            return;
        }
        main._boundBridgeWebId = null;
        try { appStorage.removeItem('proxion_bridge_actor::' + main.clientDid); } catch { /* private mode */ }
        // End the Solid session and purge what this browser cached from
        // it: decrypted DM history, saved messages, ratchet state, the
        // SW cache and the offline queue.
        _invalidateWebRoomSession();
        try { await solidLogout(); } catch (_) {}
        // The identity key and the gateway's rooms and messages survive.
        const _podKeys = [
            'proxion_pod_connected', 'proxion_pod_webid', 'proxion_css_url',
            'proxion_pod_setup_skipped', 'proxion_pod_banner_dismissed',
            'proxion_pod_banner_snooze_until',
        ];
        _podKeys.forEach(k => appStorage.removeItem(k));
        await appStorage.flush();
        window.location.reload();
    }

    // Full wipe: clears identity key, all data, and pod credentials.
    // Only used by "Reset Identity" — not by normal pod sign-out.
    async function _resetIdentity() {
        main._nativeEdits.stop();
        main._nativeRefs.stop();
        if (window.__TAURI__?.core?.invoke) {
            window.__TAURI__.core.invoke('clear_pod_credentials').catch(() => {});
        }
        // Erase this account on the gateway too (its DMs, contacts, keys
        // and room memberships). A linked device only wipes itself. The
        // browser build has no gateway, so nothing would ever answer.
        const _hasGateway = main.transport.mode !== 'web';
        if (_hasGateway && main.socket && main.socket.readyState === WebSocket.OPEN) {
            const _erased = await new Promise((resolve) => {
                main._accountDeleteWaiter = resolve;
                main.socket.send(JSON.stringify({ cmd: 'delete_account', confirm: 'delete' }));
                setTimeout(() => resolve(false), 8000);
            });
            main._accountDeleteWaiter = null;
            if (!_erased) console.warn('[Proxion] gateway did not confirm account deletion');
        }
        if (_hasGateway) {
            try { await fetch(gatewayUrl('/api/pod-disconnect'), { method: 'POST' }); } catch (_) {}
        }
        _invalidateWebRoomSession();
        const accountNames = LOCAL_DATABASES.map(accountDbName);
        try { await solidLogout(); } catch (_) {}
        appStorage.reset();
        if (!await resetLocalData({ accountNames })) {
            main.showToast(t('settings.resetFailed'), 'error');
            return;
        }
        window.location.reload();
    }
    attachListener('#settings-pod-logout-btn', 'click', () => {
        showConfirm(t('confirm.signOutPod.body'), _signOutOfPod, null, {
            title: t('confirm.signOutPod.title'), confirmLabel: t('confirm.signOutPod.verb'), danger: true,
        });
    });
    // R18.1.3: autostart toggle
    attachListener('#settings-autostart-toggle', 'change', (e) => {
        if (!window.__TAURI__?.core?.invoke) return;
        const cmd = e.target.checked ? 'plugin:autostart|enable' : 'plugin:autostart|disable';
        window.__TAURI__.core.invoke(cmd).catch(() => {});
    });
    // R18.3.3: about website
    attachListener('#settings-about-website-btn', 'click', () => {
        const url = 'https://github.com/cafeTechne/proxion-messenger';
        if (window.__TAURI__?.shell?.open) {
            window.__TAURI__.shell.open(url);
        } else {
            window.open(url, '_blank', 'noopener');
        }
    });
    setupApkUpdate({ t });
    attachListener('#settings-reset-identity-btn', 'click', () => {
        showConfirm(t('confirm.deleteIdentity'),
            () => { _resetIdentity(); }, null, {
                title: t('confirm.deleteIdentity.title'),
                confirmLabel: t('confirm.deleteIdentity.verb'),
                checkLabel: t('confirm.deleteIdentity.check'),
                danger: true,
            });
    });

    // R14.3: Export/Import
    const exportBtn = document.getElementById('export-data-btn');
    // The export is this account's data only: ask the gateway for a
    // one-time ticket over our socket, then download with it (the
    // "export_ticket" event below).
    if (exportBtn) exportBtn.onclick = () => main.accountTransfer.exportData();
    const importInput = document.getElementById('import-file-input');
    // Import Data is now a real button (was a <label>, which isn't
    // keyboard-focusable) that opens the hidden file input, like Restore.
    const importBtn = document.getElementById('import-data-btn');
    if (importBtn && importInput) importBtn.onclick = () => {
        showConfirm(t('confirm.importData.body'), () => importInput.click(), null, {
            title: t('confirm.importData.title'), confirmLabel: t('confirm.importData.verb'),
        });
    };
    if (importInput) importInput.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        main.showToast(t('import.importing'));
        importInput.value = '';
        await main.accountTransfer.importData(file);
    };

    initPodSettingsPanel();

    // R10.3.1: Read receipt toggle
    const receiptsToggle = document.getElementById('settings-receipts-toggle');
    if (receiptsToggle) {
        receiptsToggle.checked = appStorage.getItem("proxion_receipts_enabled") !== "0";
        receiptsToggle.onchange = () => {
            const enabled = receiptsToggle.checked;
            appStorage.setItem("proxion_receipts_enabled", enabled ? "1" : "0");
            if (main.socket?.readyState === WebSocket.OPEN)
                main.socket.send(JSON.stringify({cmd: "set_receipts_enabled", enabled}));
            main.accountSync.pushPref("proxion_receipts_enabled");
            pushSettingsToPod();   // R62
        };
    }

    // R10.3.2: Link preview toggle (default off)
    const previewsToggle = document.getElementById('settings-link-previews-toggle');
    if (previewsToggle) {
        previewsToggle.checked = appStorage.getItem("proxion_link_previews_enabled") === "1";
        previewsToggle.onchange = () => {
            const enabled = previewsToggle.checked;
            appStorage.setItem("proxion_link_previews_enabled", enabled ? "1" : "0");
            if (main.socket?.readyState === WebSocket.OPEN)
                main.socket.send(JSON.stringify({cmd: "set_link_previews_enabled", enabled}));
            main.accountSync.pushPref("proxion_link_previews_enabled");
            pushSettingsToPod();   // R62
        };
    }

    // R62: opt-in bookmarks + settings sync toggle (default OFF).
    const podSyncToggle = document.getElementById('settings-pod-sync-toggle');
    if (podSyncToggle) {
        podSyncToggle.checked = appStorage.getItem("proxion_pod_sync") === "1";
        podSyncToggle.onchange = () => {
            const on = podSyncToggle.checked;
            appStorage.setItem("proxion_pod_sync", on ? "1" : "0");
            if (on) {
                // Immediately reflect this device on the pod.
                pushSettingsToPod();
                pushAllSavedToPod().catch(() => {});
                pushAllGifsToPod().catch(() => {});   // R63
                podWriteMutes([...main.mutedThreads]).catch(() => {});   // R64
                main.blocks.pushToPod();   // R65
            }
        };
    }
}
