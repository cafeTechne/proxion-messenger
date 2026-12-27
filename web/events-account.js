// Account events from the gateway: sign-in, devices and sessions, pod connection, push, webhooks and scheduled messages. Split out of main.js handleEvent.
import { appStorage } from './sealed-local.js';
export function createAccountEvents(main) {
    return function handle(event) {
        const {
            _dmOutbox, _gatewayReceives, _nativeEdits, _nativeRefs, _pendingSendsUi,
            _publishDeviceXwing, _respondToAuthChallenge, _syncNativeDirect, _syncNativeRoomDirect, _updateSettingsPodDot, accountSync,
            accountTransfer, blocks, clearButtonBusy, escHtml, flushPending, formatTimestamp, gatewayUrl,
            getLocale, inlineNotice, invite, obGoto, obReopenStep, onPodLoggedIn, openSettingsToPod, ownerClaim, push,
            restorePersisted, scheduledComposer, sendStatus, setButtonBusy, setGatewayStun, setPodBanner,
            showConfirm, showOnboarding, showToast, solidChat, solidSession, subscribeWebhook, t, tn, transport,
            updateMyAddressBar, updatePushStatus, voice,
        } = main;
        switch (event.type) {
            case "identity":
                // pub_hex is the gateway's signing key (for pod crypto) — not the user's DID
                main.selfPubHex = event.pub_hex || null;
                main.turnUrl = event.turn_url;
                main.turnSecret = event.turn_secret;
                // selfWebId stays as clientDid (set at startup); no re-registration needed
                break;
            case "auth_challenge":
                _respondToAuthChallenge(event.nonce).catch(() => {});
                break;
            case "auth_failed":
                console.warn('[Proxion] Auth failed:', event.reason);
                break;
            case "registered":
                main._dmCommitV = event.dm_commit_v === 1 ? 1 : 0;
                main._pqDmFields = event.pq_dm_fields === 1;
                main._nativeDirectAccount = event.native_direct_v === 1 && typeof event.native_direct_account === 'string' ? event.native_direct_account : null;
                _syncNativeDirect();
                _syncNativeRoomDirect(event.room_direct_v === 1 ? 1 : 0);
                // The gateway's own STUN responder, if it runs one (calls and direct files).
                fetch(gatewayUrl('/turn-credentials')).then(r => r.json()).then(body => setGatewayStun(body?.stun_urls)).catch(() => {});
                queueMicrotask(() => { if (document.getElementById('settings-modal')?.style.display === 'flex') _pendingSendsUi.refresh(); });
                _nativeEdits.start(event.native_edit_v);
                _nativeRefs.start(event.native_ref_v, event.native_action_v);
                _dmOutbox.start();
                main._browserDirectControls?.start().catch(() => {});
                main._browserDirectFiles?.start().catch(() => {});
                if (transport.mode !== 'web') _gatewayReceives.start();
                if (event.turn) voice.state._turnIceServer = event.turn;
                accountSync.setAccount(event.webid);
                _publishDeviceXwing(event.webid).catch(() => {});
                // R85 Track 1: cache the gateway's cert for our signing key so calls
                // can prove this browser speaks for our gateway identity (the id a
                // federated contact knows us by). Refreshed on every register;
                // only the gateway owner's account gets one, so a did:key register
                // without one drops a stale copy (a pod WebID register never carries it).
                try {
                    if (event.gateway_delegation_cert) appStorage.setItem("proxion_gateway_delegation_cert", JSON.stringify(event.gateway_delegation_cert));
                    else if (String(event.webid || '').startsWith('did:key:')) appStorage.removeItem("proxion_gateway_delegation_cert");
                } catch (_) {}
                ownerClaim.onRegistered(event);
                // The gateway's locked-delivery key was changed on disk while it was
                // locked: what arrived meanwhile was set aside unread. Once per page.
                if (event.owner && Number.isInteger(event.spool_tampered) && !main._spoolTamperedShown) {
                    main._spoolTamperedShown = true;
                    showToast(t('security.spoolTampered', { count: event.spool_tampered }), 'warning');
                }
                // Auth is complete — now safe to send all init commands that
                // require an authenticated socket (they were withheld from onopen).
                (function _postAuthInit() {
                    if (!main.socket || main.socket.readyState !== WebSocket.OPEN) return;
                    // Now that we're registered (past the auth challenge), send
                    // any commands queued while offline — they'd have been dropped
                    // if flushed at onopen, before registration.
                    flushPending();
                    sendStatus.resumeWaiting();   // queued sends just went out
                    // Writes a closed tab left unsent (once per page load).
                    restorePersisted().catch(() => {});
                    accountSync.request();   // after the flush, so offline changes land first
                    // A contact DM opened while offline shows a notice in
                    // place of history: fetch that history now.
                    if (main.activeView?.type === "dm" && document.getElementById("feed-notice")) {
                        main.socket.send(JSON.stringify({cmd: "read_dm", cert_id: main.activeView.id}));
                    }
                    const _podWid = appStorage.getItem("proxion_pod_webid");
                    if (_podWid) main.socket.send(JSON.stringify({cmd: "link_pod", webid: _podWid}));
                    const _statusMsg = appStorage.getItem("proxion_status_message");
                    if (_statusMsg) main.socket.send(JSON.stringify({cmd: "set_presence", status: "online", status_message: _statusMsg}));
                    const _rcpts = appStorage.getItem("proxion_receipts_enabled") !== "0";
                    main.socket.send(JSON.stringify({cmd: "set_receipts_enabled", enabled: _rcpts}));
                    const _prvw = appStorage.getItem("proxion_link_previews_enabled") === "1";
                    main.socket.send(JSON.stringify({cmd: "set_link_previews_enabled", enabled: _prvw}));
                    main.socket.send(JSON.stringify({cmd: "pod_status"}));
                    if (main.crossMode) main.crossMode.onReconnect();   // pod bridge for WebID contacts
                    // Multi-device: learn our own device list so sends can be
                    // fanned to our other linked devices (sender self-sync).
                    main.socket.send(JSON.stringify({cmd: "get_peer_device_keys", peer_webid: main.selfWebId}));
                    // Defer discovery commands 150ms so a flapping connection dies first
                    setTimeout(() => {
                        if (!main.socket || main.socket.readyState !== WebSocket.OPEN) return;
                        document.getElementById("room-list").innerHTML = "";
                        // The DM list is not cleared here: the gateway's `dms`
                        // snapshot is merged into it when it arrives.
                        main.socket.send(JSON.stringify({cmd: "get_rooms"}));
                        main.socket.send(JSON.stringify({cmd: "get_dms"}));
                        main.socket.send(JSON.stringify({cmd: "get_identity"}));
                        // The address bar, QR share and invite link all read
                        // my_address; without this they stay empty until
                        // Settings is opened.
                        main.socket.send(JSON.stringify({cmd: "get_my_address"}));
                        main.socket.send(JSON.stringify({cmd: "list_friend_requests"}));
                        main.socket.send(JSON.stringify({cmd: "get_relationships"}));
                        blocks.requestBlocks();   // R65: hydrate block state
                        // D4: subscribe to WebPush so messages arrive with the
                        // window closed (idempotent; no-op until permission is
                        // granted, which is asked for in context, not here).
                        if (main.desktopNotifEnabled) push.enablePush();
                        // A4: if we arrived via an invite link, add the inviter now
                        // that the socket is registered (routes via confirm modal).
                        invite.consumePendingInvite();
                    }, 150);
                })();
                break;
            case "config":
                // Sync pod state from authoritative gateway truth first
                if (event.pod_connected) {
                    appStorage.setItem("proxion_pod_connected", "1");
                    if (event.pod_webid) appStorage.setItem("proxion_pod_webid", event.pod_webid);
                    if (event.pod_url)   appStorage.setItem("proxion_css_url", event.pod_url);
                    setPodBanner(false);
                    // Show the sign-out button in settings (same as pod_status does)
                    {
                        const _cd = document.getElementById("settings-pod-connected");
                        const _dd = document.getElementById("settings-pod-disconnected");
                        const _we = document.getElementById("settings-pod-webid");
                        if (_cd) _cd.style.display = "block";
                        if (_dd) _dd.style.display = "none";
                        if (_we && event.pod_webid) _we.textContent = event.pod_webid;
                        _updateSettingsPodDot('connected');
                    }
                } else {
                    // Gateway has no CSS credentials — that's fine if the browser has
                    // a live Solid session (pod ops run via solidSession.fetch directly).
                    if (solidSession.info.isLoggedIn) break;
                    appStorage.removeItem("proxion_pod_connected");
                    const bannerDismissed = appStorage.getItem("proxion_pod_banner_dismissed");
                    // Reopen an unfinished wizard where it was left: no name
                    // (step 1), pod not chosen (4), or pod skipped but not
                    // finished (5 or 6). Finished or linked devices skip it.
                    const _reopen = obReopenStep(appStorage);
                    if (_reopen === 1) {
                        showOnboarding();
                    } else if (_reopen) {
                        showOnboarding();
                        obGoto(_reopen, { returning: true });
                    } else if (!bannerDismissed) {
                        setPodBanner(true);
                    }
                }
                break;
            case "account_deleted":
                main._accountDeleteWaiter?.(true);
                break;
            case "export_ticket":
                accountTransfer.handleTicket(event);
                break;
            case "account_sync":
                accountSync.apply(event);
                break;
            case "css_connected":
                if (main.crossMode) main.crossMode.requestInfo();
                appStorage.setItem("proxion_my_address", event.proxion_address || "");
                appStorage.setItem("proxion_pod_connected", "1");
                appStorage.removeItem("proxion_pod_setup_skipped");
                if (event.webid) {
                    main.socket.send(JSON.stringify({cmd: "link_pod", webid: event.webid}));
                    onPodLoggedIn(event.webid);
                }
                if (event.proxion_address) updateMyAddressBar(event.proxion_address);
                {
                    const addrEl = document.getElementById("settings-proxion-address");
                    if (addrEl && event.proxion_address) addrEl.textContent = event.proxion_address;
                }
                break;
            case "css_error":
                {
                    appStorage.removeItem("proxion_pod_connected");
                    setPodBanner(true);
                    const connDiv = document.getElementById("settings-pod-connected");
                    const discDiv = document.getElementById("settings-pod-disconnected");
                    if (connDiv) connDiv.style.display = "none";
                    if (discDiv) discDiv.style.display = "block";
                    if (event.message) showToast(t('pod.connectionFailed', { message: event.message }), "error");
                    // If the browser has a live Solid session but the gateway lost its
                    // credentials (e.g. after sign-out cleared pod_creds.json), drop the
                    // user onto the pod-credentials step so they can reconnect.
                    // Only prompt for credentials on genuine auth failures,
                    // not transient WebSocket drops (1001 going away).
                    const isCredError = event.message && !event.message.includes('1001') && !event.message.includes('going away');
                    if (solidSession.info.isLoggedIn && isCredError) {
                        showOnboarding();
                        obGoto(4, { returning: true });
                    }
                }
                break;
            case "inbox_webhook": {
                // R77: the gateway handed us a webhook token; point CSS at the
                // gateway so inbox invites push even with the app closed.
                if (event.token && main._inboxWebhookUrl && !main._inboxWebhookSubscribed) {
                    main._inboxWebhookSubscribed = true;
                    const sendTo = location.origin + (event.path || '/solid-webhook/') + event.token;
                    subscribeWebhook(main._inboxWebhookUrl, sendTo).catch(() => {});
                }
                break;
            }
            case "gateway_webid": {
                // R78 (L2): grant the gateway read on our inbox so it can poll it
                // and push us even when it is not publicly reachable (behind NAT).
                if (event.webid && !main._gatewayInboxGranted) {
                    main._gatewayInboxGranted = true;
                    solidChat.grantInboxReader(event.webid).catch(() => {});
                }
                break;
            }
            case "pod_status": {
                // event.connected — user-initiated connect/disconnect
                // event.available — watchdog mid-session reachability change
                const isConnected = event.connected;
                const isAvailable = event.available;
                // Availability/setup events can carry replacement pod
                // credentials; retire old bridge work before rediscovery.
                if (main.crossMode && typeof isAvailable === 'boolean') main.crossMode.onReconnect();

                if (isConnected === true) {
                    appStorage.setItem("proxion_pod_connected", "1");
                    if (event.webid)   appStorage.setItem("proxion_pod_webid", event.webid);
                    if (event.pod_url) appStorage.setItem("proxion_css_url", event.pod_url);
                    setPodBanner(false);
                } else if (isConnected === false && !solidSession.info.isLoggedIn) {
                    appStorage.removeItem("proxion_pod_connected");
                    if (appStorage.getItem("proxion_display_name")) setPodBanner(true);
                }

                // Watchdog reachability events (available field, no connected field)
                if (isConnected === undefined && isAvailable === false) {
                    showToast(t('pod.unreachable'), "warning");
                } else if (isConnected === undefined && isAvailable === true) {
                    showToast(t('pod.reconnected'));
                }

                const connDiv = document.getElementById("settings-pod-connected");
                const discDiv = document.getElementById("settings-pod-disconnected");
                const webidEl = document.getElementById("settings-pod-webid");
                if (isConnected === true) {
                    if (connDiv) connDiv.style.display = "block";
                    if (discDiv) discDiv.style.display = "none";
                    if (webidEl && event.webid) webidEl.textContent = event.webid;
                    if (main.crossMode && !main.crossMode.isReady()) main.crossMode.requestInfo();
                } else if (isConnected === false && !solidSession.info.isLoggedIn) {
                    // Only show disconnected if the browser also has no Solid session.
                    // Gateway lacking CSS credentials ≠ user logged out.
                    if (connDiv) connDiv.style.display = "none";
                    if (discDiv) discDiv.style.display = "block";
                }

                // R16.4.2: keep settings header dot in sync
                if (isConnected === true) {
                    _updateSettingsPodDot('connected');
                } else if (isConnected === false) {
                    _updateSettingsPodDot('none');
                } else if (isAvailable === false) {
                    _updateSettingsPodDot('unreachable');
                } else if (isAvailable === true) {
                    _updateSettingsPodDot('connected');
                }
                break;
            }
            case "session_list": {
                const sl = document.getElementById("sessions-list");
                if (!sl) break;
                sl.innerHTML = event.sessions.map(s => `
                    <div class="session-item">
                        <div class="session-info">
                            <span class="session-ip">${escHtml(s.ip_addr || "unknown")}</span>
                            <span class="session-time">${formatTimestamp(s.connected_at)}</span>
                            ${s.is_current ? `<span class="session-current status-dot">${t('session.thisDevice')}</span>` : ''}
                        </div>
                        ${!s.is_current ? `<button class="session-revoke-btn btn-danger" data-session-id="${escHtml(s.session_id)}">${t('confirm.revokeSession.verb')}</button>` : ''}
                    </div>`).join('') || inlineNotice(t('empty.sessions'), 'empty');
                // Only offer "log out all other devices" when there are others.
                const _logoutAll = document.getElementById("settings-logout-all-btn");
                if (_logoutAll) _logoutAll.hidden = !event.sessions.some(s => !s.is_current);
                sl.querySelectorAll('.session-revoke-btn').forEach(btn => {
                    btn.addEventListener('click', () => {
                        showConfirm(t('confirm.revokeSession.body'), () => {
                            if (main.socket) main.socket.send(JSON.stringify({cmd:'revoke_session',session_id:btn.dataset.sessionId}));
                        }, null, { title: t('confirm.revokeSession.title'), confirmLabel: t('confirm.revokeSession.verb'), danger: true });
                    });
                });
                break;
            }
            case "session_revoked":
                showToast(t('session.revoked'), "error");
                setTimeout(() => { if (main.socket) main.socket.close(); }, 1500);
                break;
            case "logout_all_complete":
                showToast(tn('session.loggedOutOthers', event.revoked_count || 0));
                break;
            case "pod_auth_error": {
                if (event.message) console.warn("[Proxion] pod auth error:", event.message);
                showToast(
                    t('toast.podAuthExpired'),
                    "error",
                    openSettingsToPod ? { action: { label: t('control.settings'), onClick: openSettingsToPod } } : undefined,
                );
                break;
            }
            case "pod_auth_restored": {
                showToast(t('pod.credentialsRefreshed'), "success");
                break;
            }
            case "webhook_created":
                if (event.direction === "incoming") {
                    document.getElementById("webhook-url-display").textContent = event.webhook_url || "";
                    const wm = document.getElementById("webhook-created-modal");
                    if (wm) { wm.style.display = "flex"; }
                } else {
                    showToast(t('webhook.createdCopySecret'));
                    if (event.secret) { showToast(t('webhook.secret', { secret: event.secret }), "info"); }
                }
                break;
            case "webhook_deleted":
                showToast(t('webhook.deleted'));
                // Drop its row from the open integrations list, which
                // otherwise kept showing the deleted webhook.
                {
                    const wl = document.getElementById("webhook-list-area");
                    const row = event.id && wl && [...wl.querySelectorAll("[data-del-wh]")]
                        .find(b => b.dataset.delWh === event.id)?.closest(".list-row");
                    if (row) row.remove();
                    if (wl && !wl.querySelector("[data-del-wh]")) wl.innerHTML = inlineNotice(t('empty.webhooks'), 'empty');
                }
                break;
            case "webhook_list": {
                const wl = document.getElementById("webhook-list-area");
                if (!wl) break;
                if (!event.webhooks || !event.webhooks.length) { wl.innerHTML = inlineNotice(t('empty.webhooks'), 'empty'); break; }
                wl.innerHTML = event.webhooks.map(h => `<div class="list-row">
                    <span class="list-row__main">${escHtml(h.bot_name)} (${escHtml(h.direction)})</span>
                    <button data-del-wh="${escHtml(h.id)}" class="btn btn--sm btn-danger">${escHtml(t('btn.delete'))}</button>
                </div>`).join('');
                wl.querySelectorAll('[data-del-wh]').forEach(btn => {
                    btn.addEventListener('click', () => main.socket && main.socket.send(JSON.stringify({cmd:'delete_webhook',id:btn.dataset.delWh})));
                });
                break;
            }
            case "scheduled_list": {
                // The gateway lists every pending message of ours; the
                // picker shows the ones for this conversation.
                const sp = document.getElementById("scheduled-msgs-list");
                if (!sp) break;
                const items = (event.items || []).filter(s => !main.activeView || s.thread_id === main.activeView.id);
                sp.hidden = !items.length;
                sp.innerHTML = items.map(s => {
                    const at = new Date(typeof s.send_at === 'number' ? s.send_at * 1000 : s.send_at);
                    const when = isNaN(at) ? '' : at.toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' });
                    return `<div class="list-row">
                    <span class="list-row__main">${escHtml((s.content_preview || '').slice(0, 40))} <em class="list-row__meta">${escHtml(when)}</em></span>
                    <button type="button" data-cancel-sched="${escHtml(s.id)}" class="btn btn--sm btn--slate">${escHtml(t('schedule.unschedule'))}</button>
                </div>`;
                }).join('');
                sp.querySelectorAll('[data-cancel-sched]').forEach(btn => {
                    btn.addEventListener('click', () => main.socket && main.socket.send(JSON.stringify({cmd:'cancel_scheduled',id:btn.dataset.cancelSched})));
                });
                break;
            }
            case "message_scheduled":
                scheduledComposer.handleEvent(event);
                showToast(t('schedule.scheduled'));
                main.socket?.send(JSON.stringify({ cmd: 'list_scheduled' }));
                break;
            case "scheduled_cancelled":
                showToast(t('schedule.cancelled'));
                main.socket?.send(JSON.stringify({ cmd: 'list_scheduled' }));
                break;
            case "devices": {
                const container = document.getElementById("settings-devices-list");
                if (!container) break;
                const devs = event.devices || [];
                if (devs.length === 0) {
                    container.innerHTML = inlineNotice(t('empty.devices'), 'empty');
                    break;
                }
                container.innerHTML = devs.map(d => {
                    const label = escHtml(d.display_name || d.device_id.slice(0, 16));
                    const since = d.registered_at
                        ? new Date(d.registered_at * 1000).toLocaleDateString(getLocale()) : "";
                    // The account's own identity is not a linked device and cannot be revoked.
                    const btn = d.device_id === main.selfWebId ? "" :
                        `<button data-device-id="${escHtml(d.device_id)}" class="link-btn link-btn--danger">${escHtml(t('confirm.revokeDevice.verb'))}</button>`;
                    return `<div class="list-row">
                        <span class="list-row__main">${label}<br><span class="list-row__meta">${since}</span></span>
                        ${btn}
                    </div>`;
                }).join("");
                container.querySelectorAll("[data-device-id]").forEach(btn => {
                    btn.addEventListener("click", () => {
                        const id = btn.dataset.deviceId;
                        showConfirm(t('confirm.revokeDevice', { id: id.slice(0, 16) }), () => {
                            // revoke_device_and_rekey, not unregister_device: removing
                            // the row alone left the device signed in, still sent DM
                            // copies, and re-registered it on its next connect.
                            setButtonBusy(btn);
                            main.socket.send(JSON.stringify({cmd: "revoke_device_and_rekey", device_id: id}));
                            // An error reply (shown as a toast) leaves the row; free the button.
                            setTimeout(() => { if (btn.isConnected) clearButtonBusy(btn); }, 8000);
                        }, null, { title: t('confirm.revokeDevice.title'), confirmLabel: t('confirm.revokeDevice.verb'), danger: true });
                    });
                });
                break;
            }
            case "gateway_claimed":
                try {
                    if (event.gateway_delegation_cert) appStorage.setItem("proxion_gateway_delegation_cert", JSON.stringify(event.gateway_delegation_cert));
                } catch (_) {}
                ownerClaim.onClaimed(event);
                break;
            case "claim_failed":
                ownerClaim.onClaimFailed(event);
                break;
            case "owner_devices":
                ownerClaim.renderOwnerDevices(event);
                break;
            case "owner_device_removed":
                ownerClaim.onOwnerDeviceRemoved(event);
                break;
            case "identity_restored":
                // The gateway's identity was restored from a backup. The cached
                // key that marks our own messages, the TURN credentials and the
                // call certificate all belong to the old one, so start fresh.
                showToast(t('identity.restoredReload'));
                setTimeout(() => location.reload(), 1500);
                break;
            case "pod_disconnected":
                main._podDisconnectWaiter?.(true);
                break;
            case "push_subscription_expired":
                push.recoverExpiredSubscription(event).catch(() => {});
                break;
            case "push_subscribed":
                push.rememberSubscription(event.subscription_id, event);
                updatePushStatus();
                break;
            case "push_unsubscribed":
                break;
            case "device_revoked_ack":
                showToast(t('device.revoked'));
                if (main.socket) {
                    main.socket.send(JSON.stringify({ cmd: "list_devices" }));
                    main.socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: main.selfWebId }));
                }
                break;
            case "device_revoked":
                // Another of our sessions revoked a device: refresh the list and
                // stop fanning DM copies out to it.
                if (main.socket) {
                    main.socket.send(JSON.stringify({ cmd: "list_devices" }));
                    main.socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: main.selfWebId }));
                }
                break;
            case "import_complete":
                showToast(t('import.completeEvent', { count: event.counts?.messages || 0 }));
                // Reload relationships and rooms
                main.socket.send(JSON.stringify({cmd: 'get_relationships'}));
                break;
            default:
                return false;
        }
        return true;
    };
}
