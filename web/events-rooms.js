// Room events from the gateway: lists, membership, roles, moderation and room settings. Split out of main.js handleEvent.
import { appStorage } from './sealed-local.js';
import { roomDeletion } from './rooms.js';
export function createRoomEvents(main) {
    return function handle(event) {
        const {
            _appendSystemMsg, _applyThreadCatchUp, _clearJoinPendingBanner, _confirmFromHistory, _local_rooms,
            _moderationNote, _nativeRoomE2e, _newThreadEmptyState, _podUpdateRoomIndex, _referenceScope,
            _refreshSeenBy, _restoreJoinedRoom, _roomCodes, _showJoinPendingBanner, _showPodRoom,
            _showThreadClosed, _syncDisappearOption, _trackRoomSync, _updateHeaderSubtitle, addRoomToSidebar,
            applyRenewedInvite, buildRoomDescriptor, clearButtonBusy, escHtml, gatewayUrl, getLocale,
            inlineNotice, isButtonBusy, isLoopbackUrl, obGoto, podReadRoomDescriptor, podSetContainerAcl,
            podWriteRoomDescriptor, podWriteRoomMembers, populateSidebar, renameRoomInSidebar,
            renderMembersPanel, renderMessages, requestRoomMembers, resolvePeerName, roomAdminOf, roomCreatorOf,
            roomEmoji, roomTopics, showConfirm, showRoomMembers, showToast, signRoomDescriptor, solidSession, t,
            transport, updateDisappearBanner, updatePageTitle, withMembers,
        } = main;
        switch (event.type) {
            case "rooms":
                // Re-populate CSS rooms normally; also restore local rooms
                populateSidebar("room-list", event.rooms.filter(r => !r.local), "room");
                event.rooms.filter(r => r.local).forEach(r => {
                    // Browser build: a room we joined lives on its owner's pod
                    // and is registered (vetted, watched) from its record.
                    if (r.remote) { _restoreJoinedRoom(r.remote); return; }
                    addRoomToSidebar(r.id, r.name, r.invite_url);
                    roomTopics.set(r.id, r.topic || '');
                    if (r.creator_webid && r.creator_webid === main.selfWebId) {
                        roomCreatorOf.add(r.id);
                    }
                    _trackRoomSync(r.id);
                });
                // Desktop pod rooms are not the gateway's: the rebuild above dropped them.
                for (const rec of main.crossRooms?.list() || []) _showPodRoom(rec);
                // Unread badges from the list; history only for the open room.
                _applyThreadCatchUp(event.rooms.filter(r => r.local));
                break;
            case "room_invite_renewed":
                applyRenewedInvite(event);
                break;
            case "room_create_failed": {
                clearButtonBusy(document.getElementById("room-create-submit"));
                const err = document.getElementById("room-create-error");
                if (err) err.textContent = t('room.podCreateFailed');
                else showToast(t('room.podCreateFailed'), 'error');
                break;
            }
            case "room_created":
                clearButtonBusy(document.getElementById("room-create-submit"));
                roomCreatorOf.add(event.room_id);
                if (event.e2e === true && !event.pod_room && transport.mode !== 'web') {
                    _nativeRoomE2e.created(event.room_id, { history: main._pendingNativeRoomHistory })
                        .catch(err => { console.warn('[room-e2e] could not create room keys:', err); showToast(t('room.keyUnavailable'), 'error'); });
                }
                _local_rooms[event.room_id] = { memberWebIds: new Set(main.selfWebId ? [main.selfWebId] : []) };
                addRoomToSidebar(event.room_id, event.name, event.invite_url);
                _trackRoomSync(event.room_id);
                // B1: write the canonical room descriptor (owner + members +
                // Long Chat pointer) as room.json, keeping the legacy fields
                // (name/code/creator_webid) so existing readers still work. This
                // is the durable record a gateway rehydrates the room from (B2).
                if (transport.mode !== 'web' && !event.pod_room) {
                    const _desc = buildRoomDescriptor({
                        roomId: event.room_id, title: event.name, owner: main.selfWebId,
                        members: [{ webid: main.selfWebId, role: 'owner' }],
                    });
                    const _full = {
                        ..._desc, name: event.name, code: event.code,
                        creator_webid: main.selfWebId, created_at: _desc.created,
                    };
                    signRoomDescriptor(_full)
                        .then((signed) => podWriteRoomDescriptor(signed))
                        .catch(() => {});
                }
                if (transport.mode !== 'web' && !event.pod_room) _podUpdateRoomIndex(event.room_id, true).catch(() => {});
                if (transport.mode !== 'web' && !event.pod_room && solidSession.info.isLoggedIn && main.selfWebId) {
                    podSetContainerAcl(`rooms/${event.room_id}/`, main.selfWebId, []).catch(() => {});
                    podWriteRoomMembers(event.room_id, [{ webid: main.selfWebId, role: 'admin' }])
                        .catch(() => {});
                }
                if (window._obFromOnboarding) {
                    window._obFromOnboarding = false;
                    document.getElementById("room-create-modal").style.display = "none";
                    document.getElementById("onboarding-modal").style.display = "flex";
                    const obUrl = document.getElementById("ob-room-invite-url");
                    if (obUrl) {
                        obUrl.textContent = event.invite_url || event.code || "";
                        const display = document.getElementById("ob-invite-display");
                        if (display && obUrl.textContent) display.style.display = "block";
                    }
                    obGoto(6);
                } else {
                    document.getElementById("room-create-form").style.display = "none";
                    document.getElementById("room-invite-url").textContent = event.invite_url;
                    // A loopback link opens only on this computer: say so
                    // before it is shared.
                    const _localHint = document.getElementById("room-invite-local-hint");
                    if (_localHint) _localHint.hidden = !isLoopbackUrl(event.invite_url);
                    document.getElementById("room-invite-result").style.display = "";
                    // The busy submit that held focus is now hidden with the
                    // form; hand focus to the result's own button.
                    {
                        const _form = document.getElementById("room-create-form");
                        const _a = document.activeElement;
                        if (!_a || _a === document.body || _form.contains(_a)) {
                            document.getElementById("room-create-done-btn")?.focus();
                        }
                    }
                    // A room list that was already in flight can rebuild the
                    // sidebar just after this, briefly dropping the new row;
                    // wait for it rather than leave the user on the welcome pane.
                    let _tries = 0;
                    const _openNew = () => {
                        const li = document.getElementById(`nav-${event.room_id}`);
                        if (li) li.click();
                        else if (++_tries < 40) setTimeout(_openNew, 50);
                    };
                    setTimeout(_openNew, 50);
                }
                break;
            case "join_request_sent":
                showToast(t('join.requestSent'));
                clearButtonBusy(document.getElementById("join-room-submit-btn"));
                _showJoinPendingBanner(event.room_id ? { room_id: event.room_id, owner: event.owner_webid || '' } : null);
                { const _jm = document.getElementById("join-room-modal"); if (_jm) _jm.style.display = "none"; }
                break;
            case "join_invalid_invite": {
                const _jb = document.getElementById("join-room-submit-btn");
                const _je = document.getElementById("join-room-error");
                const _jmsg = t({
                    desktop_room: 'join.desktopRoomInWeb', no_pod: 'join.podNeeded',
                    own_room: 'join.ownPodRoom', unreachable: 'join.ownerUnreachable',
                }[event.reason] || 'join.invalidInvite');
                if (isButtonBusy(_jb) && _je) _je.textContent = _jmsg;
                else showToast(_jmsg, 'error');
                clearButtonBusy(_jb);
                _clearJoinPendingBanner();
                break;
            }
            case "room_joined":
                _clearJoinPendingBanner();
                document.getElementById("room-create-modal").style.display = "none";
                {
                    const _jb = document.getElementById("join-room-submit-btn");
                    if (isButtonBusy(_jb)) {
                        clearButtonBusy(_jb);
                        document.getElementById("join-room-modal").style.display = "none";
                    }
                }
                addRoomToSidebar(event.room_id, event.name, event.invite_url);
                if (event.topic != null) roomTopics.set(event.room_id, event.topic);
                _podUpdateRoomIndex(event.room_id, true).catch(() => {});
                setTimeout(() => {
                    const li = document.getElementById(`nav-${event.room_id}`);
                    if (li) li.click();
                }, 50);
                // R34: remember room code for REST history catch-up
                if (event.code) _roomCodes[event.room_id] = event.code;
                // R31: register home gateway for federated relay fanout.
                // A federated join already went through our own gateway.
                if (!event.federated) {
                    const _homeGw = appStorage.getItem("proxion_gateway_http_url") || "";
                    if (_homeGw && main.socket?.readyState === WebSocket.OPEN) {
                        main.socket.send(JSON.stringify({
                            cmd: "announce_room_join",
                            room_id: event.room_id,
                            code: event.code || "",
                            home_gateway: _homeGw,
                        }));
                    }
                }
                break;
            case "federated_room_joined":
                // R34: pull older history via REST to supplement the WebSocket snapshot
                if (!event.same_gateway && event.room_id) {
                    const _rc = _roomCodes[event.room_id] || "";
                    if (_rc) {
                        fetch(gatewayUrl(`/room-history/${encodeURIComponent(event.room_id)}?code=${encodeURIComponent(_rc)}&limit=100`))
                            .then(r => r.ok ? r.json() : null)
                            .then(data => {
                                if (!data || !data.messages || !data.messages.length) return;
                                const existing = new Set(main.allMessages.map(m => m.message_id));
                                const newMsgs = data.messages.filter(m => !existing.has(m.message_id));
                                if (!newMsgs.length) return;
                                main.allMessages = [...newMsgs, ...main.allMessages];
                                newMsgs.forEach(m => { main.messageMap[m.message_id] = m; });
                                if (main.activeView && main.activeView.id === event.room_id) renderMessages();
                            })
                            .catch(() => {});
                    }
                }
                break;
            case "room_history":
                _confirmFromHistory(event.messages);
                if (main.activeView && main.activeView.id === event.room_id) {
                    const _rhFeed = document.getElementById("message-feed");
                    _rhFeed.setAttribute("aria-busy", "true");
                    const _existingIds = new Set(main.allMessages.map(m => m.message_id));
                    const _newMsgs = (event.messages || []).filter(m => !_existingIds.has(m.message_id));
                    if (_newMsgs.length > 0) {
                        main.allMessages = [..._newMsgs, ...main.allMessages];
                        _newMsgs.forEach(m => { main.messageMap[m.message_id] = m; });
                        renderMessages();
                    }
                    _refreshSeenBy();
                    _rhFeed.removeAttribute("aria-busy");
                }
                break;
            case "room_member_joined":
                if (_local_rooms[event.room_id]) {
                    _local_rooms[event.room_id].memberWebIds = _local_rooms[event.room_id].memberWebIds || new Set(main.selfWebId ? [main.selfWebId] : []);
                    if (event.webid) _local_rooms[event.room_id].memberWebIds.add(event.webid);
                    if (solidSession.info.isLoggedIn && main.selfWebId) {
                        const members = Array.from(_local_rooms[event.room_id].memberWebIds || []);
                        const others = members.filter(w => w !== main.selfWebId);
                        podSetContainerAcl(`rooms/${event.room_id}/`, main.selfWebId, others).catch(() => {});
                    }
                }
                if (main.activeView && main.activeView.id === event.room_id) {
                    const _jn = event.display_name || resolvePeerName(event.webid);
                    _appendSystemMsg(_jn ? t('room.memberJoined', { name: _jn }) : t('room.someoneJoined'));
                }
                // Refresh the member list (panel, @-mentions, header count)
                // so the newcomer can be seen and moderated right away.
                if (main.activeView?.id === event.room_id || main._membersRoomId === event.room_id) {
                    requestRoomMembers(event.room_id);
                }
                break;
            case "room_member_left":
                _local_rooms[event.room_id]?.memberWebIds?.delete(event.webid);
                if (main.activeView?.id === event.room_id || main._membersRoomId === event.room_id) {
                    requestRoomMembers(event.room_id);
                }
                break;
            case "room_emoji":
                // R59G: per-room custom emoji list (initial fetch + live updates)
                roomEmoji.handleRoomEmojiEvent(event);
                break;
            case "room_rehosted": {
                // B2: the gateway reconstructed a room we own from our pod
                // descriptor. Re-establish it in the sidebar if it is not there.
                if (event.room_id && !document.getElementById('nav-' + event.room_id)) {
                    roomCreatorOf.add(event.room_id);
                    _local_rooms[event.room_id] = { memberWebIds: new Set(main.selfWebId ? [main.selfWebId] : []) };
                    addRoomToSidebar(event.room_id, event.name || event.room_id, event.invite_url || '');
                }
                break;
            }
            case "room_members": {
                const roomId = event.room_id, members = event.members;
                if (typeof roomId !== 'string' || !roomId || !Array.isArray(members)
                    || members.some(member => !member || typeof member.webid !== 'string' || !member.webid
                        || member.display_name != null && typeof member.display_name !== 'string')) break;
                if (main.activeView && ['room', 'local_room'].includes(main.activeView.type) && main.activeView.id === roomId) {
                    main.currentRoomMembers = members;
                    renderMembersPanel(members);
                    _updateHeaderSubtitle();
                    // Members arrive after history: refresh the "no messages" hint.
                    const _empty = document.querySelector('#message-feed [data-feed-empty="new-thread"]');
                    if (_empty && main.allMessages.length === 0) _empty.replaceWith(_newThreadEmptyState());
                }
                // B1: keep the pod room descriptor's membership current. Owner
                // only (only the owner's pod holds the room's descriptor), and
                // only when logged in. Read-modify-write preserves title/owner.
                {
                    const _rid = roomId;
                    // A browser-build list was read FROM the descriptor: nothing to write.
                    if (_rid && !event.from_pod && roomCreatorOf.has(_rid) && solidSession.info.isLoggedIn) {
                        const scope = _referenceScope();
                        const current = () => scope === _referenceScope() && roomCreatorOf.has(_rid) && solidSession.info.isLoggedIn;
                        podReadRoomDescriptor(_rid).then((desc) => {
                            if (!desc || !current()) return;
                            return signRoomDescriptor(withMembers(desc, members))
                                .then((signed) => signed && current() ? podWriteRoomDescriptor(signed) : false);
                        }).catch(() => {});
                    }
                }
                // (The old room-members-modal populate block was removed with
                // the modal itself — the members PANEL above is the only
                // surface; moderation lives in its right-click context menu.)
                break;
            }
            case "member_kicked":
                // Refresh the members panel if it's open for this room
                if (event.room_id === main._membersRoomId) {
                    showRoomMembers(event.room_id);
                }
                break;
            case "kicked_from_room": {
                // Remove room from sidebar and clear view if active
                const navEl = document.getElementById(`nav-${event.room_id}`);
                if (navEl) navEl.remove();
                if (main.activeView && main.activeView.id === event.room_id) {
                    main.activeView = null; updatePageTitle();
                    _showThreadClosed(t('feed.removedFromRoom'));
                }
                break;
            }
            case "left_room": {
                const leftId = event.room_id;
                roomCreatorOf.delete(leftId);
                const leftLi = document.getElementById(`nav-${leftId}`);
                if (leftLi) leftLi.remove();
                if (main.activeView && main.activeView.id === leftId) {
                    main.activeView = null; updatePageTitle();
                    _showThreadClosed(event.deleted
                        ? t('feed.roomDeletedLastMember')
                        : event.transferred_to
                        ? t('feed.leftRoomTransferred', { name: event.transferred_to })
                        : t('feed.leftRoom'));
                    document.getElementById("members-toggle").style.display = "none";
                    document.getElementById("leave-room-btn").style.display = "none";
                    document.getElementById("delete-room-btn").style.display = "none";
                    document.getElementById("members-panel").style.display = "none";
                    document.getElementById("members-panel").classList.remove("mobile-open");
                }
                break;
            }
            case "room_deleted": {
                // Whoever asked for the deletion is the owner; others are told who did it.
                const asked = roomDeletion(event.room_id, false, undefined, true);
                const own = roomCreatorOf.delete(event.room_id) || asked;
                const delLi = document.getElementById(`nav-${event.room_id}`);
                if (delLi) delLi.remove();
                if (main.activeView && main.activeView.id === event.room_id) {
                    main.activeView = null; updatePageTitle();
                    _showThreadClosed(own ? t('feed.roomDeleted') : t('feed.roomDeletedByOwner'));
                    document.getElementById("members-toggle").style.display = "none";
                    document.getElementById("leave-room-btn").style.display = "none";
                    document.getElementById("delete-room-btn").style.display = "none";
                    document.getElementById("members-panel").style.display = "none";
                }
                break;
            }
            case "room_updated": {
                // Renamed or new topic (owner or an admin), sent to every member.
                renameRoomInSidebar(event.room_id, event.name);
                roomTopics.set(event.room_id, event.topic || '');
                if (main.activeView && main.activeView.id === event.room_id) _updateHeaderSubtitle();
                if (event.by && event.by === main.selfWebId) showToast(t('roomEdit.saved'));
                // The owner's pod holds the room descriptor: keep its title current.
                if (roomCreatorOf.has(event.room_id) && solidSession.info.isLoggedIn) {
                    podReadRoomDescriptor(event.room_id).then((desc) => {
                        if (!desc) return;
                        return signRoomDescriptor({ ...desc, title: event.name, name: event.name })
                            .then((signed) => podWriteRoomDescriptor(signed));
                    }).catch(() => {});
                }
                break;
            }
            case "ownership_transferred": {
                if (event.new_owner_did === main.selfWebId) {
                    roomCreatorOf.add(event.room_id);
                    if (main.activeView && main.activeView.id === event.room_id) {
                        document.getElementById("delete-room-btn").style.display = "inline-block";
                    }
                    showToast(t('room.youAreOwner'));
                } else {
                    roomCreatorOf.delete(event.room_id);
                    if (main.activeView && main.activeView.id === event.room_id) {
                        document.getElementById("delete-room-btn").style.display = "none";
                    }
                    showToast(t('room.ownershipTransferred', { name: event.new_owner_name }));
                }
                // Owner-only menu items (disappearing, banned members,
                // integrations) follow the new owner.
                if (main.activeView && main.activeView.id === event.room_id) _syncDisappearOption();
                break;
            }
            case "ownership_transfer_offer": {
                showConfirm(
                    t('confirm.ownership.body', { name: event.from_name, room: event.room_name }),
                    () => main.socket.send(JSON.stringify({cmd: "accept_ownership", room_id: event.room_id})),
                    () => main.socket.send(JSON.stringify({cmd: "decline_ownership", room_id: event.room_id})),
                    { title: t('confirm.ownership.title'), confirmLabel: t('btn.accept'), cancelLabel: t('btn.decline') }
                );
                break;
            }
            case "disappear_timer_updated": {
                const ms = event.ms || 0;
                if (main.activeView && main.activeView.id === event.room_id) {
                    updateDisappearBanner(ms, event.since);
                    const sel = document.getElementById("disappear-timer-select");
                    if (sel) sel.value = String(ms);
                }
                break;
            }
            case "disappear_timer": {
                if (main.activeView && event.room_id && event.room_id !== main.activeView.id) break;
                const ms2 = event.ms || 0;
                updateDisappearBanner(ms2, event.since);
                const sel2 = document.getElementById("disappear-timer-select");
                if (sel2) sel2.value = String(ms2);
                break;
            }
            case "member_role_updated": {
                if (event.room_id && event.webid === main.selfWebId) {
                    if (event.role === "admin") roomAdminOf.add(event.room_id);
                    else roomAdminOf.delete(event.room_id);
                    if (main.activeView?.id === event.room_id) _syncDisappearOption();
                }
                if (event.room_id && event.webid) {
                    const _rm = main.currentRoomMembers.find(x => x.webid === event.webid);
                    showToast(t('room.roleUpdated', { webid: _rm?.display_name || event.webid.slice(-12), role: event.role }));
                    if (main.activeView && main.activeView.id === event.room_id) {
                        main.socket && main.socket.send(JSON.stringify({cmd:"get_room_members", room_id: event.room_id}));
                    }
                }
                break;
            }
            case "room_roles": {
                if (!event.room_id) break;
                const _wasAdmin = roomAdminOf.has(event.room_id);
                if ((event.roles || {})[main.selfWebId] === "admin") roomAdminOf.add(event.room_id);
                else roomAdminOf.delete(event.room_id);
                // Re-sync the menu only on a change, since the sync asks for roles again.
                if (_wasAdmin !== roomAdminOf.has(event.room_id) && main.activeView?.id === event.room_id) _syncDisappearOption();
                break;
            }
            case "member_banned":
                _moderationNote(event, event.reason ? 'room.memberBannedReason' : 'room.memberBanned', { reason: event.reason || '' });
                if (main._membersRoomId === event.room_id) showRoomMembers(event.room_id);
                break;
            case "member_unbanned":
                _moderationNote(event, 'room.memberUnbanned');
                break;
            case "member_muted":
                _moderationNote(event, event.expires_at ? 'room.memberMutedUntil' : 'room.memberMuted', {
                    time: event.expires_at ? new Date(event.expires_at * 1000).toLocaleTimeString(getLocale()) : '',
                });
                break;
            case "member_unmuted":
                _moderationNote(event, 'room.memberUnmuted');
                break;
            case "room_bans": {
                const list = document.getElementById("room-bans-list");
                if (!list) break;
                const bans = event.bans || [];
                if (bans.length === 0) {
                    list.innerHTML = inlineNotice(t('empty.bans'), 'empty');
                    break;
                }
                list.innerHTML = bans.map(b => `
                    <div class="list-row">
                      <span class="list-row__main">
                        <span class="text-primary">${escHtml(b.display_name || b.banned_did.slice(-12))}</span>
                        ${b.reason ? `<br><span class="list-row__meta">${escHtml(b.reason)}</span>` : ''}
                      </span>
                      <button data-unban-did="${escHtml(b.banned_did)}" data-room-id="${escHtml(event.room_id)}"
                              class="link-btn link-btn--success">${escHtml(t('btn.unban'))}</button>
                    </div>`).join("");
                list.querySelectorAll("[data-unban-did]").forEach(btn => {
                    btn.addEventListener("click", () => {
                        main.socket.send(JSON.stringify({cmd: "unban_member", room_id: btn.dataset.roomId, webid: btn.dataset.unbanDid}));
                        btn.closest("div").remove();
                    });
                });
                break;
            }
            default:
                return false;
        }
        return true;
    };
}
