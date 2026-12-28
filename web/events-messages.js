// Message events from the gateway: messages, edits, pins, reactions, receipts, presence, history, DM device delivery and gateway errors. Split out of main.js handleEvent.
import { roomDeletion } from './rooms.js';
import { verifiedRosterXwing } from './device-xwing.js';
import { cachePeerXwing } from './e2e.js';
import { appStorage } from './sealed-local.js';

export function createMessageEvents(main) {
    return function handle(event) {
        const {
            _JOIN_FAILURE_ERRORS, _announceThrottle, _applyHistoryReactions, _applyPeerRename,
            _applyThreadCatchUp, _clearJoinPendingBanner, _clearUnread, _confirmDmSend, _confirmFromHistory,
            _deviceKeyWaiter, _gatewayReceives, _isDmThread, _isPodRoomView, _knownPlaintext, _localPlaintext,
            _markRoomSeen, _nameDmPeer, _peerDeviceKeys, _perConnection, _podUpdateDmIndex, _rateRetry,
            _refreshSavedPanel, _refreshSeenBy, _remoteRooms, _searchWithLocalDms, _setStatusBadge, _statusHost,
            _syncPreviewAfterChange, _threadNames, _unsealHistory, _updateHeaderSubtitle, _webRoomSessionId,
            adoptDmThreadId, announce, catchUpUnread, clearButtonBusy, contactEntry, dmHistoryDelete,
            dmHistoryDeleteBefore, dmHistorySave, dmHistoryUpdateContent, dmLastMessages, forgetSavedExpired,
            forgetSavedMessage, friendlyErrorKey, handleMessageEdited, handlePresenceUpdate, handleReactionEvent,
            handleTyping, hiddenDms, isButtonBusy, isExpired, isUndecryptable, localDmPeers, markdownToPlain,
            maybeShowEmptyState, mergeDmLocalHistory, mergeDmSnapshot, mutedThreads, normalizeRelayThreadId,
            peerDidToCertId, peerDiscovery, playNotificationSound, podArchiveDeleteDmMessage,
            podArchiveDmMessage, podDeleteInvite, podDeleteMessage, podEditChatMessageAt, podEditLongChatMessage,
            podSetChatSeqAt, podSetLongChatSeq, podSoftDeleteChatMessageAt, podSoftDeleteLongChatMessage,
            previewText, refreshFriendRequestsBadge, removeSentRequest, renderDmSidebar, renderLinkPreview,
            renderMessage, renderPins, renderSearchResults, rendering, replyQuoteHtml, roomLastMessages,
            scheduledComposer, seenByText, sendStatus, showOsNotification, showPinPanel, showToast, solidSession,
            t, transport, unreadCounts, unreadMentions, unsealCopy, unsealList, updatePresence,
            updateRoomPreview, updateSidebarBadge, userPresence, voice,
        } = main;
        const _badgeHost = (el) => el.querySelector('.read-receipt')?.parentNode || _statusHost(el);
        switch (event.type) {
            case "message": {
                // Web build: our own DM came back from the pod drop. It carries
                // no content (the payload was ciphertext), so it only confirms
                // the optimistic plaintext copy and must not replace it.
                if (event._podEcho) {
                    if (event.message_id) _confirmDmSend(event.message_id, { kind: 'pod', from: event.from_webid });
                    break;
                }
                const msg = normalizeRelayThreadId(event);
                const id = msg.thread_id;
                if (main.activeView && id === main.activeView.id) _refreshSeenBy();
                // The gateway stored our DM under another id (another account
                // here already uses the one we picked): follow it there.
                if (msg.own && msg.client_thread_id && msg.client_thread_id !== id) {
                    adoptDmThreadId(msg.client_thread_id, id);
                }

                // Cache decrypted E2E DM plaintext locally so DM history survives
                // reopen — the server keeps only ciphertext, which the forward
                // ratchet can't re-decrypt. (dmHistorySave guards ciphertext.)
                if (msg._persistDm && msg.message_id) {
                    if (!msg._dmHistoryManaged) dmHistorySave({ ...msg, thread_id: id });
                    // R61: opt-in archive of decrypted DM history to the pod
                    podArchiveDmMessage(id, { ...msg, thread_id: id }).catch(() => {});
                } else if (msg.message_id && msg.file?.data_b64
                        && (msg.source === "local_dm" || msg.source === "relay")) {
                    // A DM file (our own echo, or one sent without E2E): the
                    // gateway keeps only "📎", so this device keeps the file.
                    dmHistorySave({ ...msg, thread_id: id });
                }

                // If this is the server echo of an optimistically-rendered message,
                // mark it confirmed (clear the pending state). renderMessage below
                // then dedups by message_id, so no duplicate is appended.
                if (msg.message_id) _confirmDmSend(msg.message_id, { kind: 'echo', from: msg.from_webid });

                // D4: the echo carries the gateway's server-clock timestamp. Stamp
                // it as the pod order hint (px:seq) on OUR OWN room message, so this
                // user's other devices order it correctly despite client clock skew.
                // Rooms only, own messages only (each client mirrors its own sends
                // to its own pod); the write ran optimistically before this echo.
                if (solidSession.info.isLoggedIn && msg.message_id && msg.timestamp
                    && (msg.source === "room" || msg.source === "local_room")
                    && msg.from_webid && msg.from_webid === main.selfWebId) {
                    const _seq = Date.parse(msg.timestamp);
                    if (Number.isFinite(_seq)) {
                        // Address the day file by the client pod-partition timestamp
                        // (where the message was written), not the echo's clock; the
                        // seq value itself stays the order hint. Joined room writes
                        // to the owner's container.
                        const _seqTs = main.messageMap[msg.message_id]?.pod_ts || msg.timestamp;
                        const _rr = _remoteRooms[id];
                        (_rr ? podSetChatSeqAt(_rr.container, msg.message_id, _seqTs, _seq)
                             : podSetLongChatSeq(id, msg.message_id, _seqTs, _seq)).catch(() => {});
                    }
                }

                // Auto-add an unknown sender to the DM sidebar: a cross-gateway
                // relay, or a same-gateway DM whose thread the gateway only
                // lists (local_dms) at the next connect.
                const _newLocalDm = msg.source === "local_dm" && !msg.own
                    && msg.from_webid && msg.from_webid !== main.selfWebId;
                if ((msg.source === "relay" || _newLocalDm) && !document.getElementById("nav-" + id)) {
                    localDmPeers[id] = { display_name: msg.from_display_name || null, peer_webid: msg.from_webid || id };
                    renderDmSidebar();
                    // Web build: keep the thread across reloads and watch the
                    // sender's heartbeat, as Add contact does.
                    if (transport.mode === 'web' && _newLocalDm && msg.sender_verified === true) {
                        _podUpdateDmIndex(id, true).catch(() => {});
                        window.proxionWebPresence?.subscribeContact(msg.from_webid);
                    }
                } else if (!msg.own && msg.from_display_name && localDmPeers[id]
                    && localDmPeers[id].peer_webid === msg.from_webid) {
                    // A thread we opened by address had no name yet; take the one the
                    // peer sent. The row shows the id tag beside it, as for any
                    // peer-chosen name.
                    _nameDmPeer(id, msg.from_display_name);
                }

                renderMessage(msg, { live: true });
                if (msg.message_id?.startsWith('native:') && msg.file && main.activeView?.id === id) mergeDmLocalHistory(id).catch(() => {});

                // A contact's DM landing in the open, visible thread is read now:
                // tell the gateway, which sends the read receipt to the sender.
                if (main.activeView && main.activeView.id === id && main.activeView.type === "dm" && !msg.own
                    && msg.message_id && msg.from_webid && msg.from_webid !== main.selfWebId
                    && document.visibilityState === "visible"
                    && main.socket?.readyState === WebSocket.OPEN) {
                    main.socket.send(JSON.stringify({cmd: "mark_read", thread_id: id, message_id: msg.message_id}));
                }
                // Same for a room, batched: one mark_read a second at most.
                if (main.activeView && main.activeView.id === id && (main.activeView.type === "local_room" || main.activeView.type === "room")
                    && !msg.own && msg.message_id && msg.from_webid !== main.selfWebId) {
                    _markRoomSeen(id, msg.message_id);
                }

                // Update unread badges + DM last-message preview. Our own message,
                // sent from another tab or device, is never unread here.
                const _fromMe = msg.own || (!!main.selfWebId && msg.from_webid === main.selfWebId);
                if (!_fromMe && (!main.activeView || main.activeView.id !== id)) {
                    if (!mutedThreads.has(id)) {
                        unreadCounts[id] = (unreadCounts[id] || 0) + 1;
                        updateSidebarBadge(id);
                    }
                    // Check for @mention. Muted threads stay SILENT — the sound
                    // was previously played regardless of mute, so a muted thread
                    // still pinged on mention (the badge + OS notification below
                    // were already suppressed; the sound was the outlier).
                    const selfName = appStorage.getItem("proxion_display_name") || "";
                    const mentionsMe = (msg.mentions && main.selfWebId && msg.mentions.includes(main.selfWebId)) ||
                        (selfName && (msg.content || "").toLowerCase().includes("@" + selfName.toLowerCase()));
                    if (mentionsMe && !mutedThreads.has(id)) {
                        playNotificationSound();
                        // Flag the thread so its sidebar badge renders as a mention
                        // (accent pill) rather than an ordinary unread count.
                        unreadMentions.add(id);
                        updateSidebarBadge(id);
                    }
                    const sender = msg.from_display_name || (msg.from_webid || "").slice(0, 12);
                    if (!mutedThreads.has(id)) {
                        showOsNotification(`${sender}`, previewText(msg, t('e2e.undecryptable')), id);
                        // A DM in a thread you're not viewing gets a visible
                        // prompt; a room message is announced to screen readers
                        // only (the open thread is covered by role="log"). One
                        // per thread per 10s so a burst doesn't pile up.
                        const _now = Date.now();
                        if (_now - (_announceThrottle[id] || 0) > 10000) {
                            _announceThrottle[id] = _now;
                            const _threadName = _threadNames[id] || sender;
                            const isDm = !msg.room_id && (msg.source === "local_dm" || msg.source === "relay");
                            if (isDm) {
                                showToast(t('toast.newDm', { name: sender }), 'info', { action: {
                                    label: t('dmMedia.openConversation'),
                                    onClick: () => {
                                        const row = document.getElementById(`nav-${id}`);
                                        (row?.querySelector("[data-roving-target]") || row)?.click();
                                    },
                                } });
                            } else announce(t('a11y.newMessageIn', { name: sender, thread: _threadName }));
                        }
                    }
                }
                // Track last message for DM/room preview
                if (msg.local && !msg.room_id && (msg.source === "local_dm" || msg.source === "relay")) {
                    // A message still sealed here (our own, sent from another
                    // device) has no plaintext to preview.
                    dmLastMessages[id] = {
                        message_id: msg.message_id,
                        snippet: msg.e2e ? t('dm.encryptedPreview')
                            : isUndecryptable(msg.content) ? t('e2e.undecryptable')
                            : markdownToPlain(previewText(msg, t('e2e.undecryptable'))).slice(0, 40),
                        timestamp: msg.timestamp || new Date().toISOString(),
                    };
                    if (hiddenDms.has(id)) { hiddenDms.delete(id); appStorage.setItem("proxion_hidden_dms", JSON.stringify([...hiddenDms])); }
                    renderDmSidebar();
                }
                // local_room: the browser build's echo of our own room send.
                // A room message from a member on another gateway arrives as
                // source "relay" with its room_id and no local flag.
                if ((msg.local && (msg.source === "room" || msg.source === "local_room"))
                        || (msg.source === "relay" && msg.room_id && msg.room_id === id)) {
                    roomLastMessages[id] = {
                        message_id: msg.message_id,
                        snippet: markdownToPlain(previewText(msg, t('e2e.undecryptable'))).slice(0, 40),
                        senderName: msg.from_display_name || (msg.from_webid || "").slice(0, 8),
                        timestamp: msg.timestamp || new Date().toISOString(),
                    };
                    updateRoomPreview(id);
                }
                break;
            }
            case "relay_pending": {
                const el = document.querySelector(`.message[data-message-id="${CSS.escape(event.message_id)}"]`);
                if (el && !el.querySelector(".relay-pending-badge")) {
                    const badge = document.createElement("span");
                    badge.className = "relay-pending-badge";
                    badge.title = t('relay.queuedHint');
                    _setStatusBadge(badge, 'clock', t('relay.queued'));
                    _badgeHost(el).appendChild(badge);
                }
                break;
            }
            case "relay_delivered": {
                // R9.4.2: Update pending badge to delivered ✓
                const msgEl = document.querySelector(`[data-message-id="${CSS.escape(event.message_id)}"]`);
                if (msgEl) {
                    const badge = msgEl.querySelector('.relay-pending-badge');
                    if (badge) {
                        _setStatusBadge(badge, 'check', t('relay.delivered'));
                        badge.title = t('relay.delivered');
                        badge.classList.replace('relay-pending', 'relay-delivered');
                    }
                }
                break;
            }
            case "relay_expired":   // queued past its expiry: same as out of retries
            case "relay_failed": {
                // R94: retries exhausted. Flip the pending badge to a failed
                // state and, when we know how long the destination gateway has
                // been unreachable, say so ("offline since ...") instead of a
                // generic failure.
                const msgEl = document.querySelector(`[data-message-id="${CSS.escape(event.message_id)}"]`);
                if (msgEl) {
                    const badge = msgEl.querySelector('.relay-pending-badge')
                        || (() => {
                            const b = document.createElement("span");
                            b.className = "relay-pending-badge";
                            _badgeHost(msgEl).appendChild(b);
                            return b;
                        })();
                    _setStatusBadge(badge, 'exclamation-triangle', t('relay.failedShort'));
                    badge.classList.remove('relay-pending', 'relay-delivered');
                    badge.classList.add('relay-failed');
                    let title = t('relay.failed');
                    if (event.down_since) {
                        const since = new Date(event.down_since * 1000).toLocaleString();
                        title = t('relay.failedOfflineSince', { since });
                    }
                    badge.title = title;
                }
                break;
            }
            case "link_preview":
                renderLinkPreview(event);
                break;
            case "message_edited": {
                // Read the original send time BEFORE handleMessageEdited runs,
                // so we know which UTC day file the Long Chat copy lives in.
                const _editedTs = main.messageMap[event.message_id]?.pod_ts || main.messageMap[event.message_id]?.timestamp;
                handleMessageEdited(event);
                if (event.new_content != null) _syncPreviewAfterChange(event.message_id, event.new_content);
                if (event.message_id && event.new_content != null) {
                    dmHistoryUpdateContent(event.message_id, event.new_content, {
                        edited_at: event.edited_at || new Date().toISOString(),
                        edited_by: event.from_webid || '',
                    });
                }
                // Mirror the edit into the room's Long Chat so other Solid apps
                // see the latest text. Rooms only; DMs are E2E, never mirrored.
                if (!event.pod_change && !event.room_sealed && event.thread_id && _editedTs && main.activeView
                    && main.activeView.type === "local_room" && main.activeView.id === event.thread_id) {
                    // A joined room lives on the owner's pod; edit their container
                    // directly (self-pod wrapper would patch the editor's own pod).
                    const _rr = _remoteRooms[event.thread_id];
                    (_rr ? podEditChatMessageAt(_rr.container, event.message_id, _editedTs, event.new_content)
                         : podEditLongChatMessage(event.thread_id, event.message_id, _editedTs, event.new_content))
                        .catch(() => {});
                }
                break;
            }
            case "message_pinned":
                showToast(t('pin.pinned'));
                if (document.getElementById("pin-panel").style.display !== "none") {
                    showPinPanel();
                }
                break;
            case "unpinned":
                showToast(t('pin.unpinned'));
                if (document.getElementById("pin-panel").style.display !== "none") {
                    showPinPanel();
                }
                break;
            case "pins": {
                if (_isPodRoomView(main.activeView)) break;
                const _pinView = main.activeView && { ...main.activeView };
                const _pinSession = _webRoomSessionId();
                if (!_pinView || event.thread_id !== ((['dm', 'local_dm'].includes(_pinView.type) ? 'dm:' : 'room:') + _pinView.id)) break;
                // A sealed DM pin shows this device's plaintext copy or a notice.
                const _seq = ++main._pinsRenderSeq;
                const _dm = String(event.thread_id || '').startsWith('dm:');
                unsealList(event.pins, { isDm: () => _dm, lookup: _localPlaintext })
                    .then((pins) => { if (_seq === main._pinsRenderSeq && _pinSession === _webRoomSessionId() && main.activeView?.id === _pinView.id && main.activeView?.type === _pinView.type) renderPins(pins); });
                break;
            }
            case "reaction_added":
                handleReactionEvent(event, "add");
                break;
            case "reaction_removed":
                handleReactionEvent(event, "remove");
                break;
            case "read_receipt":
                if (main.activeView && event.thread_id === main.activeView.id) _refreshSeenBy();
                // R10.2.2: upgrade delivery badge to ✓✓
                (function() {
                    if (!event.message_id) return;
                    const msgEl = document.querySelector(`[data-message-id="${CSS.escape(event.message_id)}"]`);
                    if (msgEl) {
                        let badge = msgEl.querySelector('.relay-pending-badge, .relay-delivered, .relay-read');
                        // A DM delivered straight away never got a queued badge.
                        if (!badge && main.messageMap[event.message_id]?.from_webid === main.selfWebId) {
                            badge = document.createElement("span");
                            _badgeHost(msgEl).appendChild(badge);
                        }
                        if (badge) {
                            _setStatusBadge(badge, 'check-double', t('receipt.read'));
                            badge.title = t('receipt.read');
                            badge.className = 'relay-read';
                        }
                    }
                })();
                break;
            case "presence":
                updatePresence(event);
                if (event.display_name) _applyPeerRename(event.webid, event.display_name);
                _updateHeaderSubtitle();
                break;
            case "presence_update":
                handlePresenceUpdate(event);
                _updateHeaderSubtitle();
                break;
            case "all_presence": {
                const map = event.presence || {};
                Object.entries(map).forEach(([webid, data]) => {
                    userPresence[webid] = { status: data.status || "offline", updated_at: data.updated_at };
                });
                break;
            }
            case "presence_set":
                if (main.selfWebId) userPresence[main.selfWebId] = { status: event.status, updated_at: new Date().toISOString() };
                break;
            case "dms":
                mergeDmSnapshot(localDmPeers, event.dms);
                renderDmSidebar();
                break;
            case "search_results":
                _searchWithLocalDms(event).then(renderSearchResults);
                break;
            case "typing":
                handleTyping(event);
                break;
            case "local_dms": {
                // Restore local DM threads persisted from previous sessions
                event.dms.forEach(dm => {
                    localDmPeers[dm.id] = { display_name: dm.name, peer_webid: dm.peer_webid };
                });
                renderDmSidebar();
                _applyThreadCatchUp(event.dms);
                break;
            }
            case "history": {
                const tid = event.thread_id;
                const msgs = _unsealHistory(event.messages, tid);
                _confirmFromHistory(msgs);
                const isActive = main.activeView && main.activeView.id === tid;
                const feed = document.getElementById("message-feed");
                if (isActive) feed.querySelector("#feed-notice")?.remove();
                // A11y: mark the log busy during a bulk restore so screen
                // readers don't announce every one of the loaded messages.
                feed.setAttribute("aria-busy", "true");
                const isPagination = msgs.length > 0 && isActive && main.allMessages.length > 0
                    && msgs[msgs.length - 1].timestamp < main.allMessages[0].timestamp;

                if (isPagination) {
                    rendering.state._loadingOlderHistory = false;
                    rendering.mergeOlderHistory(msgs);
                } else if (isActive) {
                    if (msgs.length > 0) {
                        msgs.forEach(m => renderMessage(m));
                    } else {
                        maybeShowEmptyState();
                    }
                } else if (msgs.length > 0) {
                    unreadCounts[tid] = catchUpUnread(unreadCounts[tid], msgs.length);
                    updateSidebarBadge(tid);
                }
                _applyHistoryReactions(event.reactions);
                mergeDmLocalHistory(tid);
                feed.removeAttribute("aria-busy");
                break;
            }
            case "local_history": {
                const tid = event.thread_id;
                const msgs = _unsealHistory(event.messages, tid);
                _confirmFromHistory(msgs);
                const lastReadTs = event.last_read_ts || 0;
                const feed = document.getElementById("message-feed");
                feed.setAttribute("aria-busy", "true");
                // Remove loading skeleton (and any offline / load-failed notice)
                const skel = document.getElementById("history-skeleton");
                if (skel) skel.remove();
                feed.querySelector("#feed-notice")?.remove();
                const isActive = main.activeView && main.activeView.id === tid;
                const isPagination = msgs.length > 0 && isActive && main.allMessages.length > 0
                    && msgs[msgs.length - 1].timestamp < main.allMessages[0].timestamp;

                if (isPagination) {
                    // Prepend older messages, keeping the newest ones rendered
                    // and the message the reader was on anchored in place.
                    rendering.state._loadingOlderHistory = false;
                    rendering.mergeOlderHistory(msgs);
                } else if (isActive) {
                    // Initial load or catch-up
                    if (msgs.length > 0) {
                        // Unread divider. Catch-up batch while open: in front of
                        // the first message we did not have. Initial load: in
                        // front of the first message newer than the read marker,
                        // and open the thread there instead of at the bottom.
                        const hadMessages = main.allMessages.length > 0;
                        if (hadMessages) {
                            const firstNew = msgs.find(m => !main.messageMap[m.message_id]);
                            if (firstNew) rendering.setUnreadBefore(firstNew.message_id);
                        } else {
                            rendering.markUnread(msgs, lastReadTs);
                        }
                        msgs.forEach(m => renderMessage(m));
                        if (!hadMessages) rendering.scrollToUnread();
                        _refreshSeenBy();
                        if (main.activeView.type === "local_room" || main.activeView.type === "room") {
                            const lastOther = [...msgs].reverse().find(m => m.message_id && !m.own && m.from_webid !== main.selfWebId);
                            if (lastOther) _markRoomSeen(tid, lastOther.message_id);
                        }
                    } else {
                        maybeShowEmptyState();
                    }
                } else {
                    // Not viewing this thread: count unseen messages as unread (skip if muted)
                    if (msgs.length > 0 && !mutedThreads.has(tid)) {
                        const lastReadTime = new Date(lastReadTs * 1000);
                        const unreadCount = msgs.filter(m => new Date(m.timestamp) > lastReadTime).length;
                        unreadCounts[tid] = catchUpUnread(unreadCounts[tid], unreadCount);
                        updateSidebarBadge(tid);
                    }
                }
                _applyHistoryReactions(event.reactions);
                mergeDmLocalHistory(tid);
                feed.removeAttribute("aria-busy");
                break;
            }
            case "file_data":
                // Bytes of a stored room file requested by rendering (get_files).
                if (event.message_id) {
                    rendering.fillAttachment(event.message_id, event.available ? event.file : null);
                }
                break;
            case "message_deleted": {
                // Original send time, before the local record is dropped: it
                // says which UTC day file the Long Chat copy lives in.
                const _deletedTs = main.messageMap[event.message_id]?.pod_ts || main.messageMap[event.message_id]?.timestamp;
                // Drops the element (re-heading a group it led) and leaves a
                // tombstone in messageMap for replies that quote it.
                rendering.removeMessage(event.message_id);
                main.allMessages = main.allMessages.filter(m => m.message_id !== event.message_id);
                _syncPreviewAfterChange(event.message_id, null);
                dmHistoryDelete(event.message_id);
                // A bookmark must not outlive the message (local and pod copy).
                forgetSavedMessage(event.message_id).then(_refreshSavedPanel).catch(() => {});
                if (!event.pod_change && event.message_id && event.thread_id) {
                    const _isRoom = !!(main.activeView && main.activeView.type === 'local_room');
                    if (_isRoom) {
                        podDeleteMessage(event.thread_id, event.message_id, true).catch(() => {});
                        // Soft-delete the Long Chat copy so other Solid apps see
                        // the message was withdrawn rather than keeping stale text.
                        // A joined room lives on the owner's pod — tombstone their
                        // container, not the deleter's own (which would be a no-op).
                        if (_deletedTs) {
                            const _rr = _remoteRooms[event.thread_id];
                            (_rr ? podSoftDeleteChatMessageAt(_rr.container, event.message_id, _deletedTs)
                                 : podSoftDeleteLongChatMessage(event.thread_id, event.message_id, _deletedTs))
                                .catch(() => {});
                        }
                    } else {
                        // R61: remove from the DM archive AND its per-thread index
                        podArchiveDeleteDmMessage(event.thread_id, event.message_id).catch(() => {});
                    }
                }
                break;
            }
            case "thread_read":
                // Read on another tab or device of ours.
                if (event.thread_id && (unreadCounts[event.thread_id] || unreadMentions.has(event.thread_id)))
                    _clearUnread(event.thread_id);
                break;
            case "error": {
                if (event.cmd === "delete_room") roomDeletion(event.room_id || null, false);
                scheduledComposer.handleEvent(event);
                // A read refused by the gateway's rate budget is resent once the
                // window resets instead of leaving a sidebar or feed empty.
                _perConnection();
                if (_rateRetry.handle(event)) break;
                // A refused send names its message_id: retry it after the
                // rate window, or fail its bubble now instead of after the
                // confirm timeout.
                if (typeof event.message_id === "string" && event.message_id) {
                    if (event.code === "E_RATE") {
                        sendStatus.retryLater(event.message_id, Math.max(1, Number(event.retry_after) || 1) * 1000);
                        break;
                    }
                    sendStatus.fail(event.message_id);
                }
                // A contact lookup that the gateway could not resolve: show
                // the inline not-found note now, not after the 8 s timeout.
                if (peerDiscovery.receive(event)) break;

                // A refused withdrawal: gone already (answered meanwhile) or
                // its Cancel button works again.
                // An accept that was refused: a request that is no longer
                // waiting (answered elsewhere, or a stale copy) loses its card;
                // otherwise its Accept button works again.
                if (event.invitation_id && event.cmd === "withdraw_friend_request") {
                    if (event.message === "invite_not_found" || event.message === "request_already_accepted")
                        removeSentRequest(event.invitation_id);
                    else {
                        const _wb = document.querySelector(`#frs-${CSS.escape(event.invitation_id)} [data-fr-action="withdraw"]`);
                        if (_wb) _wb.disabled = false;
                    }
                } else if (event.invitation_id) {
                    const _card = document.getElementById("fri-" + event.invitation_id);
                    if (_card && (event.message === "invite_not_found" || event.message === "request_withdrawn")) {
                        _card.remove();
                        refreshFriendRequestsBadge();
                        podDeleteInvite(event.invitation_id).catch(() => {});
                    } else if (_card) {
                        const _ab = _card.querySelector('[data-fr-action="accept"]');
                        if (_ab) _ab.disabled = false;
                        const _db = _card.querySelector('[data-fr-action="dismiss"]');
                        if (_db && _card.dataset.accepting !== "true") _db.disabled = false;
                    }
                }
                if (contactEntry.failed(event)) break;
                // Friendly, translated text for known backend errors
                // (errors.js); anything else shows a generic message and the
                // raw text goes to the console.
                const _raw = event.message || "";
                const _msg = t(friendlyErrorKey(_raw));
                voice.handleCallError(_raw);   // a refused invite ends "Calling..."
                // The join modal stays open while a join is pending, so a
                // failed join shows its error inline there, not as a toast.
                const _joinBtn = document.getElementById("join-room-submit-btn");
                const _joinErrEl = document.getElementById("join-room-error");
                if (isButtonBusy(_joinBtn) && _joinErrEl) _joinErrEl.textContent = _msg;
                else showToast(_msg, "error");
                // A pending room create/join failed: let the user retry.
                clearButtonBusy(document.getElementById("room-create-submit"));
                clearButtonBusy(_joinBtn);
                // A join request that was pending owner approval failed
                // (banned, room full, expired invite, rate limit, not
                // found), so stop showing it as still awaiting approval.
                if (main._joinPending && (_JOIN_FAILURE_ERRORS.has(_raw) || _raw.startsWith("No room found with invite code"))) {
                    _clearJoinPendingBanner();
                }
                break;
            }
            case "message_fetched": {
                const m = event.message
                    && unsealCopy(event.message, { isDm: _isDmThread(event.message.thread_id),
                        plaintext: _knownPlaintext(event.message.message_id) });
                if (!m || m.thread_id !== main.activeView?.id || main.messageMap[m.message_id]?.deleted) break;
                main.messageMap[m.message_id] = m;
                // Fill in any placeholders waiting for this message
                document.querySelectorAll(`.reply-context-loading[data-reply-target="${CSS.escape(m.message_id)}"]`)
                    .forEach(el => {
                        el.classList.remove("reply-context-loading");
                        el.innerHTML = replyQuoteHtml(m);
                    });
                break;
            }
            case "peer_device_keys":
                // Multi-device: cache a peer's per-device E2E keys for DM fanout.
                _peerDeviceKeys[event.peer_webid] = event.devices || [];
                _deviceKeyWaiter.resolve(event.peer_webid, event.devices || []);
                verifiedRosterXwing(event.peer_webid, event.devices || []).then(list => {
                    if (!list?.length) return;
                    cachePeerXwing(event.peer_webid, list[0].xwingPub);
                    for (const d of list) cachePeerXwing(event.peer_webid + '#' + d.device, d.xwingPub);
                }).catch(() => {});
                break;
            case "device_xwing_published":
                if (!event.ok) console.warn('[e2e] gateway did not accept this device\'s X-Wing key');
                break;
            case "device_roster_changed":
                // A device just linked/unlinked to our account: refresh our own
                // device-key cache and alert on newly linked devices.
                if (main.socket) main.socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: main.selfWebId }));
                if (event.new_device) main.showToast(main.t('pairing.newDeviceAlert'), 'info');
                break;
            case "dm_receive_committed":
                _gatewayReceives.confirmCommit(event).catch(err => console.warn('[gateway-dm] commit receipt:', err)); break;
            case "native_ref_fanout_ack":
                _confirmDmSend(event.message_id, { kind: 'native-ref', native_ref_v: event.native_ref_v, native_action_v: event.native_action_v, delivered: event.delivered });
                break;
            case "send_dm_fanout_ack":
                // Fanout has no self-echo; confirm the optimistic send on ack.
                _confirmDmSend(event.message_id, { kind: 'fanout', delivered: event.delivered });
                break;
            case "dm_messages_expired": {
                const expBefore = event.before_timestamp;
                const expSince = event.since_timestamp || '';
                // Purge the LOCAL plaintext cache first, and unconditionally
                // (not just for the active view) — otherwise "disappeared"
                // messages lived on in IndexedDB and, because the history
                // merge is local-always-wins, RE-RENDERED on the next open.
                if (expBefore) {
                    dmHistoryDeleteBefore(event.thread_id, expBefore, expSince);
                    // The cache may key this thread by the peer's DID rather
                    // than the cert id — purge that alias too.
                    const _expPeer = Object.keys(peerDidToCertId)
                        .find(d => peerDidToCertId[d] === event.thread_id);
                    if (_expPeer) dmHistoryDeleteBefore(_expPeer, expBefore, expSince);
                    forgetSavedExpired([event.thread_id, _expPeer], expBefore, expSince)
                        .then(_refreshSavedPanel).catch(() => {});
                }
                if (main.activeView && (main.activeView.certId === event.thread_id || main.activeView.id === event.thread_id) && expBefore) {
                    document.querySelectorAll('#message-feed .message').forEach(el => {
                        const msgId = el.dataset.messageId;
                        const msg = msgId && main.messageMap[msgId];
                        if (msg && msg.timestamp && isExpired(msg.timestamp, expBefore, expSince)) {
                            el.remove();
                            main.allMessages = main.allMessages.filter(m => m.message_id !== msgId);
                            delete main.messageMap[msgId];
                        }
                    });
                }
                break;
            }
            case "message_readers": {
                // Only the message _refreshSeenBy last asked about (a late
                // reply for an older message must not put a row back there).
                if (event.message_id !== main._seenByMsgId) break;
                const msgEl = document.querySelector(`#message-feed [data-message-id="${CSS.escape(event.message_id)}"]`);
                if (!msgEl) break;
                const seen = seenByText(event.readers, main.selfWebId);
                let row = msgEl.querySelector(".seen-by-row");
                if (!seen) { row?.remove(); break; }
                if (!row) {
                    row = document.createElement("div");
                    row.className = "seen-by-row";
                    row.dataset.msgId = event.message_id;
                    _statusHost(msgEl).insertAdjacentElement("afterend", row);
                }
                row.textContent = seen;
                break;
            }
            default:
                return false;
        }
        return true;
    };
}
