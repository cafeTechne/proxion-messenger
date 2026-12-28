// Contact events from the gateway: addresses, friend requests, relationships, blocks and peer gateway moves. Split out of main.js handleEvent.
import { appStorage } from './sealed-local.js';
export function createContactEvents(main) {
    return function handle(event) {
        const {
            _clearUnread, _mergeContactsIntoDms, _showNatWarning, _showThreadClosed, blocks, cachePeerPub,
            catchUpUnread, contactEntry, dmFallbackName, dmHistoryDeleteThread, dmThreadIdForPeer,
            gatewayChanges, gatewayUrl, hasSentRequest, localDmPeers, markAcceptancePending, markSentDelivered,
            openContactThread, openLocalDmThread, peerDidToCertId, podDeleteContact, pqKeyNotice, podDeleteInvite,
            podSetContainerAcl, podWriteContact, podWriteInvite, refreshFriendRequestsBadge, removeSentRequest,
            renderContacts, renderDmSidebar, renderPendingInvite, renderSentRequest, resolvePeerName,
            setSentRequests, showToast, solidSession, t, tn, unreadCounts, updateMyAddressBar, updatePageTitle,
            updateSidebarBadge,
        } = main;
        switch (event.type) {
            case "blocks":
                blocks.handleBlocksEvent(event.webids);   // R65
                break;
            case "peer_gateway_changes":
                gatewayChanges.handleChangesEvent(event.changes);
                break;
            case "peer_gateway_change_approved":
            case "peer_gateway_change_rejected":
                gatewayChanges.handleResult(event);
                break;
            case "peer_pq_key_changed":
                pqKeyNotice.handleChanged(event);
                break;
            case "peer_pq_key_accepted":
                pqKeyNotice.handleAccepted(event);
                break;
            case "did_resolved": {
                const peerDid = event.did;
                const shortLabel = dmFallbackName(peerDid);
                const navId = dmThreadIdForPeer(peerDid)
                    || "local-" + peerDid.replace(/[^a-zA-Z0-9]/g, "-");
                // Opened from a room's member list: the name shown there.
                const memberName = (main.currentRoomMembers || []).find(m => m.webid === peerDid)?.display_name || null;
                if (!localDmPeers[navId]) {
                    localDmPeers[navId] = { display_name: memberName, peer_webid: peerDid };
                    renderDmSidebar();
                } else if (!localDmPeers[navId].display_name && memberName) {
                    localDmPeers[navId].display_name = memberName;
                    renderDmSidebar();
                }
                if (solidSession.info.isLoggedIn && main.selfWebId) {
                    const dmThreadId = event.thread_id || event.dm_room_id || navId;
                    if (dmThreadId) {
                        podSetContainerAcl(`rooms/${dmThreadId}/`, main.selfWebId, [event.webid || event.did]).catch(() => {});
                    }
                }
                openLocalDmThread(navId, localDmPeers[navId].display_name || shortLabel, peerDid);
                break;
            }
            case "my_address":
                if (event.proxion_address) {
                    window.proxionAddress = event.proxion_address;
                    appStorage.setItem("proxion_my_address", event.proxion_address);
                    const addrEl = document.getElementById("settings-proxion-address");
                    if (addrEl) addrEl.textContent = event.proxion_address;
                    updateMyAddressBar(event.proxion_address);
                    // Populate ob-my-addr if onboarding step-6 is visible
                    const obAddr = document.getElementById("ob-my-addr");
                    if (obAddr) obAddr.textContent = event.proxion_address;
                }
                // R28: NAT warning banner (shown once per session, never
                // over the onboarding wizard on first launch)
                if (!sessionStorage.getItem('proxion_nat_warned')
                    && document.getElementById('onboarding-modal')?.style.display !== 'flex') {
                    fetch(gatewayUrl('/.well-known/proxion')).then(r => r.json()).then(d => {
                        if (d.nat_warning) {
                            sessionStorage.setItem('proxion_nat_warned', '1');
                            _showNatWarning();
                        }
                    }).catch(() => {});
                }
                // R8.2.2: Store invite_link from my_address event
                if (event.invite_link) {
                    window.proxionInviteLink = event.invite_link;
                }
                // R17: store short invite URL for QR code
                if (event.short_invite_url) {
                    window.proxionShortInviteUrl = event.short_invite_url;
                }
                // R16: store gateway HTTP URL so wizard can POST to /setup/pod
                if (event.gateway_http_url) {
                    appStorage.setItem("proxion_gateway_http_url", event.gateway_http_url);
                }
                break;
            case "friend_request_sent": {
                if (!contactEntry.acknowledge(event)) break;
                const _addr = event.target_address || event.target_did || "";
                const _short = _addr.includes("@") ? _addr.split("@").pop() : _addr.slice(0, 16) + "…";
                // Their gateway is down: the request waits on the gateway's
                // outbound queue and goes out when they are back.
                showToast(t(event.queued ? 'contact.requestQueued' : 'contact.requestSent', { name: _short }));
                renderSentRequest({ invitation_id: event.invitation_id, target_did: event.target_did,
                                    queued: !!event.queued });
                break;
            }
            case "friend_request_delivered":
                markSentDelivered(event.invitation_id);
                break;
            case "friend_request_withdrawn":
                if (hasSentRequest(event.invitation_id)) showToast(t('fr.withdrawn'));
                removeSentRequest(event.invitation_id);
                break;
            case "friend_request_failed":
                // A queued request that expired, or that their gateway refused.
                removeSentRequest(event.invitation_id);
                showToast(t(event.reason === "expired" ? 'fr.expiredUndelivered' : 'fr.refusedUndelivered'));
                break;
            case "friend_request_received":
                renderPendingInvite(event);
                // Persist to pod so it survives refresh
                if (event.invitation_id) {
                    podWriteInvite(event.invitation_id, event).catch(() => {});
                }
                break;
            case "friend_request_acceptance_pending":
                markAcceptancePending(event.invitation_id, event.retryable === true);
                break;
            case "friend_request_accepted": {
                const el = document.getElementById("fri-" + event.invitation_id);
                if (el) el.remove();
                refreshFriendRequestsBadge();
                // Write cert to pod and remove the pending invite
                if (event.certificate) {
                    const cert = event.certificate;
                    const certId = cert.certificate_id;
                    if (certId) podWriteContact(certId, cert).catch(() => {});
                    if (event.invitation_id) podDeleteInvite(event.invitation_id).catch(() => {});
                    showToast(t('contact.added'));
                    if (main.socket?.readyState === WebSocket.OPEN)
                        main.socket.send(JSON.stringify({ cmd: 'get_relationships' }));
                    // Store cert for auto-open after relationships reload
                    if (cert.certificate_id && cert.subject) {
                        sessionStorage.setItem("proxion_open_cert_after_load", cert.certificate_id);
                    }
                } else {
                    showToast(t('contact.requestAccepted'));
                }
                break;
            }
            case "contact_added": {
                // Requester side receives this after acceptor's gateway POSTs back
                const cert = event.certificate;
                if (cert?.certificate_id) {
                    podWriteContact(cert.certificate_id, cert).catch(() => {});
                    if (event.invitation_id) podDeleteInvite(event.invitation_id).catch(() => {});
                }
                if (event.invitation_id) removeSentRequest(event.invitation_id);
                if (event.peer_did && event.x25519_pub) cachePeerPub(event.peer_did, event.x25519_pub);
                showToast(t('contact.connected', { peer: (event.peer_did || "peer").slice(8, 22) + "…" }));
                if (main.socket?.readyState === WebSocket.OPEN)
                    main.socket.send(JSON.stringify({ cmd: 'get_relationships' }));
                break;
            }
            case "contact_removed_by_peer":
            case "contact_revoked":
                // R12.4.1+R12.4.2: the contact is gone. Take them out of the
                // contacts list (refetched) and the DM list, and close their
                // conversation if it is open, instead of leaving a live-looking
                // chat that the gateway now refuses to send from.
                (function() {
                    const certId = event.cert_id;
                    // The pod copy goes too, or the next pod login restores it.
                    if (certId) podDeleteContact(certId).catch(() => {});
                    if (certId && localDmPeers[certId]) {
                        delete localDmPeers[certId];
                        renderDmSidebar();
                    }
                    // Its unread count goes too, or the title and tray keep
                    // counting messages in a row that no longer exists.
                    if (certId) _clearUnread(certId);
                    if (certId && main.activeView && main.activeView.id === certId) {
                        main.activeView = null; updatePageTitle();
                        _showThreadClosed(t('contact.removed'));
                        for (const _id of ["start-call-btn", "start-video-call-btn"]) {
                            const _b = document.getElementById(_id); if (_b) _b.style.display = "none";
                        }
                    }
                    if (main.socket?.readyState === WebSocket.OPEN)
                        main.socket.send(JSON.stringify({ cmd: 'get_relationships' }));
                })();
                // Purge this contact's locally-cached plaintext DMs so they
                // don't linger in IndexedDB after the relationship is severed.
                if (event.cert_id) {
                    dmHistoryDeleteThread(event.cert_id);
                    if (peerDidToCertId && event.peer_did) dmHistoryDeleteThread(event.peer_did);
                }
                showToast(t(event.type === "contact_removed_by_peer" ? 'contact.removedByPeer' : 'contact.revoked'));
                break;
            case "relationship_established":
                document.querySelectorAll("[data-peer-did='" + (event.peer_did || "") + "']")
                    .forEach(el => el.remove());
                refreshFriendRequestsBadge();
                showToast(t('contact.connectedWith', {
                    peer: resolvePeerName(event.peer_did) || dmFallbackName(event.peer_did || "") }));
                if (main.socket && main.socket.readyState === WebSocket.OPEN)
                    main.socket.send(JSON.stringify({cmd: "get_relationships"}));
                break;
            case "relationships":
                renderContacts(event.contacts);
                _mergeContactsIntoDms(event.contacts);
                const _openAfter = sessionStorage.getItem("proxion_open_cert_after_load");
                if (_openAfter) {
                    sessionStorage.removeItem("proxion_open_cert_after_load");
                    const _newContact = (event.contacts || []).find(c => c.certificate_id === _openAfter);
                    if (_newContact) openContactThread(_newContact);
                }
                (event.contacts || []).forEach(c => {
                    if (c.peer_did && c.x25519_pub) cachePeerPub(c.peer_did, c.x25519_pub);
                    if (c.unread_count > 0) {
                        unreadCounts[c.certificate_id] = catchUpUnread(unreadCounts[c.certificate_id], c.unread_count);
                        updateSidebarBadge(c.certificate_id);
                    }
                });
                break;
            case "friend_requests":
                if (event.complete) {
                    // The gateway's full list of requests still waiting: a card
                    // not on it (restored from the pod, or answered on another
                    // device while this one was offline) is over.
                    main._gatewayPendingInvites = new Set((event.pending || []).map(p => p.invitation_id));
                    document.querySelectorAll("#friend-request-list li.fr-card").forEach(li => {
                        const _iid = li.id.slice(4);
                        if (!main._gatewayPendingInvites.has(_iid)) {
                            li.remove();
                            podDeleteInvite(_iid).catch(() => {});
                        }
                    });
                    refreshFriendRequestsBadge();
                }
                (event.pending || []).forEach(renderPendingInvite);
                // list_friend_requests also lists the requests we sent.
                if (Array.isArray(event.sent)) setSentRequests(event.sent);
                break;
            case "friend_request_dismissed":
                if (event.acceptance_failed) showToast(t('fr.acceptanceFailed'), 'error');
                // Ignored here or on another device, or the person we asked
                // ignored it, or the sender withdrew it: the request is over on
                // both sides.
                if (event.invitation_id) {
                    document.getElementById("fri-" + event.invitation_id)?.remove();
                    removeSentRequest(event.invitation_id);
                    refreshFriendRequestsBadge();
                    podDeleteInvite(event.invitation_id).catch(() => {});
                }
                break;
            case "cert_expiring_soon": {
                const warnKey = "cert_warned_" + event.certificate_id;
                if (sessionStorage.getItem(warnKey)) break;
                sessionStorage.setItem(warnKey, "1");
                const days = Math.ceil((event.expires_at - Date.now() / 1000) / 86400);
                showToast(tn('contact.expiresInDays', days, { peer: (event.peer_did || "a contact").slice(8, 18) + "…" }));
                break;
            }
            default:
                return false;
        }
        return true;
    };
}
