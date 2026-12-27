// Delegated click and context-menu handlers for the feed, lists and floating panels. Split out of main.js setupEventListeners.
export function setupDelegatedHandlers(main) {
    const {
        _jumpReply, _memeFromMsg, _openAddFriend, _saveGifFromMsg, closeMenu, deleteMsg, makeListNavigable,
        openCtxMenu, openMenu, podDeleteInvite, refreshMenu, setReply, showConfirm, showRoomMembers, t,
    } = main;
    document.getElementById('message-feed')?.addEventListener('click', e => {
        const el = e.target.closest('[data-msg-action]');
        if (!el) return;
        e.stopPropagation();
        const { msgAction, msgId, webid, name, replyId } = el.dataset;
        switch (msgAction) {
            case 'edit':         main.startEdit(msgId); break;
            case 'delete': {
                const fromWebid = el.dataset.fromWebid || '';
                const isSender = fromWebid === main.selfWebId;
                const sub = document.getElementById('delete-submenu');
                if (sub) {
                    sub.querySelector('#delete-for-me-btn').dataset.msgId = msgId;
                    sub.querySelector('#delete-for-everyone-btn').dataset.msgId = msgId;
                    sub.querySelector('#delete-for-everyone-btn').style.display = isSender ? '' : 'none';
                    // Clamped to the viewport after measuring (menu.js) so
                    // it doesn't open off-screen near a phone edge.
                    // A keyboard click has no pointer position: anchor to the button.
                    const _kb = !e.clientX && !e.clientY;
                    const _br = _kb ? el.getBoundingClientRect() : null;
                    openMenu(sub, { x: _kb ? _br.left : e.clientX, y: _kb ? _br.bottom : e.clientY, opener: el });
                } else { deleteMsg(msgId); }
                break;
            }
            case 'forward':      main.openForwardModal(msgId); break;
            case 'react':        main.togglePicker(msgId, e.clientX, e.clientY); break;
            case 'poll-vote':    main.votePoll(msgId, el.dataset.emoji); break;
            case 'reply':        setReply(msgId); break;
            case 'pin':          main.pinMsg(msgId); break;
            case 'profile': {
                // The popover is the quick look; the side panel (contacts
                // list) is where a contact is managed. Not both at once.
                // A keyboard click has no pointer position: anchor to the avatar button.
                const _kb = !e.clientX && !e.clientY;
                const _br = _kb ? el.getBoundingClientRect() : null;
                main.showProfileCard(webid, name, _kb ? _br.left : e.clientX, _kb ? _br.bottom : e.clientY);
                break;
            }
            case 'scroll-reply': _jumpReply(replyId).catch(() => main.showToast(t('file.unavailable'))); break;
            case 'bookmark':
                main.savedMsgs.toggleBookmark(main.messageMap[msgId], main.activeView);
                break;
            case 'meme':         _memeFromMsg(msgId); break;
            case 'save-gif':     _saveGifFromMsg(msgId); break;
            case 'more': {
                // Open the message context menu under the More button,
                // right-aligned to it, holding the less frequent actions.
                const r = el.getBoundingClientRect();
                openCtxMenu({ clientX: r.left, clientY: r.bottom + 4,
                              preventDefault: () => {}, stopPropagation: () => {} }, msgId);
                const menu = document.getElementById('ctx-menu');
                if (menu && menu.style.display !== 'none') {
                    const mw = menu.offsetWidth, mh = menu.offsetHeight;
                    const rtl = document.documentElement.dir === 'rtl';
                    const x = rtl ? r.left : r.right - mw;
                    let y = r.bottom + 4;
                    if (y + mh > window.innerHeight - 4) y = r.top - mh - 4;
                    menu.style.left = Math.max(4, Math.min(x, window.innerWidth - mw - 4)) + 'px';
                    menu.style.top = Math.max(4, y) + 'px';
                    // Return focus to the More button, not the whole row.
                    menu._menuOpener = el;
                }
                break;
            }
        }
    });

    // Message requests share the requests list (msgrequests.js).
    document.getElementById('friend-request-list')?.addEventListener('click', e => main.messageRequests.handleClick(e));
    // Event delegation: #friend-request-list
    document.getElementById('friend-request-list')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-fr-action]');
        if (!btn) return;
        const { frAction, invId } = btn.dataset;
        if (frAction === 'accept') main.acceptFriendRequest(invId, btn);
        else if (frAction === 'dismiss') {
            document.getElementById(`fri-${invId}`)?.remove();
            main.refreshFriendRequestsBadge();
            // Remember the decision: the gateway stops listing it, the pod
            // copy goes, and the sender's side stops showing it as pending.
            if (main.socket?.readyState === WebSocket.OPEN)
                main.socket.send(JSON.stringify({cmd: "decline_friend_request", invitation_id: invId}));
            podDeleteInvite(invId).catch(() => {});
        }
    });

    // Event delegation: #sent-request-list (Cancel on a request we sent)
    document.getElementById('sent-request-list')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-fr-action="withdraw"]');
        if (btn) main.withdrawFriendRequest(btn.dataset.invId, btn);
    });

    // (The old #room-members-list delegation was removed: that element was
    // replaced by the members PANEL, so the block was dead code — and it
    // held the last native prompt() calls. Moderation lives in the member
    // context menu on #members-list below.)

    // Round 64: member-context-menu — right-click on member items to assign roles
    document.getElementById('members-list')?.addEventListener('contextmenu', e => {
        const item = e.target.closest('.member-item');
        if (!item) return;
        e.preventDefault();
        // Everyone can add a contact; moderation remains owner-only.
        const targetWebid = item.dataset.webid || '';
        const isOwner = !!(main.activeView && main.roomCreatorOf.has(main.activeView.id));
        if (!targetWebid || targetWebid === main.selfWebId || targetWebid === main.clientDid) return;
        // A pod room (the browser build's, or a desktop one shared with it)
        // has one moderation action: taking someone out of its ACL.
        const _podRoom = main.transport.mode === 'web' || !!main.crossRooms?.isPodRoom(main.activeView?.id);
        const canModerate = isOwner && (main.transport.supports('room-admin') || _podRoom);
        const menu = document.getElementById('member-context-menu');
        if (!menu) return;
        // Restore the default items — a previous "Mute…" click swaps the
        // menu body for duration options.
        if (menu.dataset.defaultHtml) menu.innerHTML = menu.dataset.defaultHtml;
        else menu.dataset.defaultHtml = menu.innerHTML;
        for (const el of menu.querySelectorAll('button, hr')) {
            if (el.hasAttribute('data-member-add-friend')) continue;
            el.hidden = !canModerate || (_podRoom && el.dataset.roleAction !== 'kick');
        }
        main.updateFriendAction(menu.querySelector('[data-member-add-friend]'), targetWebid);
        menu.dataset.targetWebid = targetWebid;
        // Clamped to the viewport after measuring (menu.js).
        openMenu(menu, { x: e.clientX, y: e.clientY, opener: item });
    });
    document.getElementById('member-context-menu')?.addEventListener('click', e => {
        if (!e.target.closest('[data-member-add-friend]')) return;
        const menu = document.getElementById('member-context-menu');
        const webid = menu.dataset.targetWebid;
        closeMenu(menu);
        _openAddFriend(webid);
    });
    // Member rows: click (or Enter) opens the profile card; arrows move
    // between rows; Shift+F10 / the ContextMenu key opens the menu above.
    {
        const _membersList = document.getElementById('members-list');
        const _openMemberProfile = (item, x, y) => {
            main.showProfileCard(item.dataset.webid, item.dataset.name, x, y);
        };
        const _rowPoint = (item) => {
            const r = item.getBoundingClientRect();
            return { x: r.left + 24, y: r.top + r.height / 2 };
        };
        _membersList?.addEventListener('click', e => {
            const item = e.target.closest('.member-item');
            if (!item) return;
            e.stopPropagation();
            const p = (e.clientX || e.clientY) ? { x: e.clientX, y: e.clientY } : _rowPoint(item);
            _openMemberProfile(item, p.x, p.y);
        });
        makeListNavigable(_membersList, {
            itemSelector: '.member-item',
            onContextMenu: (item) => {
                const p = _rowPoint(item);
                item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y }));
            },
        });
    }

    // Dismiss floating members panels outside the panel. At tablet widths
    // the panel overlays the feed too, including inline Save controls.
    document.addEventListener('click', e => {
        const panel = document.getElementById('members-panel');
        if (!panel || window.innerWidth > 1100) return;
        if (e.target.closest('#members-panel') || e.target.closest('#members-toggle')) return;
        panel.classList.remove('mobile-open');
        if (window.innerWidth > 768) panel.style.display = 'none';
    });

    // The pinned and saved drawers float over the feed: a click anywhere
    // else closes them. Their own buttons, and the room options menu
    // that proxies those buttons, open them.
    document.addEventListener('click', e => {
        if (e.target.closest('#room-options-menu')) return;
        for (const [id, btn] of [['pin-panel', '#pin-panel-btn'], ['saved-panel', '#saved-panel-btn']]) {
            const panel = document.getElementById(id);
            if (!panel || panel.style.display === 'none') continue;
            if (e.target.closest('#' + id) || e.target.closest(btn)) continue;
            if (id === 'pin-panel') main.closePinPanel();
            else panel.style.display = 'none';
        }
    });

    document.getElementById('member-context-menu')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-role-action]');
        if (!btn) return;
        const menu = document.getElementById('member-context-menu');
        const targetWebid = menu?.dataset.targetWebid;
        if (!targetWebid || !main.activeView || !main.socket || btn.hidden || btn.disabled
            || !main.roomCreatorOf.has(main.activeView.id)) { closeMenu(menu); return; }
        const action = btn.dataset.roleAction;
        const _rid = main.activeView.id;
        if (action === 'kick') {
            main.kickMember(_rid, targetWebid);
        } else if (action === 'transfer') {
            main.transferOwnership(_rid, targetWebid);
            main.showToast(t('room.transferOffered'));
        } else if (action === 'ban') {
            showConfirm(t('confirm.banMember'), () => {
                main.socket.send(JSON.stringify({cmd: 'ban_member', room_id: _rid, webid: targetWebid, reason: ''}));
            }, null, { title: t('confirm.banMember.title'), confirmLabel: t('confirm.banMember.verb'), danger: true });
        } else if (action === 'mute') {
            // Second-stage menu: swap in duration choices instead of the old
            // native prompt() that made the user TYPE "5m"/"1h"/"24h".
            menu.innerHTML =
                `<button data-role-action="mute-300">${t('mute.for5m')}</button>` +
                `<button data-role-action="mute-3600">${t('mute.for1h')}</button>` +
                `<button data-role-action="mute-86400">${t('mute.for24h')}</button>` +
                `<button data-role-action="mute-0">${t('mute.untilUnmuted')}</button>` +
                `<hr><button data-role-action="mute-cancel">${t('btn.cancel')}</button>`;
            refreshMenu(menu);
            return; // keep the menu open on the duration choices
        } else if (action.startsWith('mute-')) {
            const secs = parseInt(action.slice(5), 10);
            if (!Number.isNaN(secs)) {
                main.socket.send(JSON.stringify({
                    cmd: 'mute_member', room_id: _rid, webid: targetWebid,
                    ...(secs > 0 ? {duration_seconds: secs} : {}),
                }));
                main.showToast(t('members.muted'));
            } // "mute-cancel" parses NaN → just close
        } else if (action === 'unmute') {
            // The missing reverse of mute_member: "Mute until unmuted" was a
            // UI dead-end without this.
            main.socket.send(JSON.stringify({cmd: 'unmute_member', room_id: _rid, webid: targetWebid}));
            main.showToast(t('members.unmuted'));
        } else {
            main.socket.send(JSON.stringify({cmd: 'set_member_role', room_id: _rid, webid: targetWebid, role: action}));
        }
        closeMenu(menu);
    });

    document.addEventListener('click', e => {
        if (!e.target.closest('#member-context-menu')) {
            const _mm = document.getElementById('member-context-menu');
            if (_mm) closeMenu(_mm);
        }
    }, true);

    // Event delegation: #room-list — sidebar members button
    document.getElementById('room-list')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-sidebar-action="members"]');
        if (btn) { e.stopPropagation(); showRoomMembers(btn.dataset.roomId); }
    });

    // Event delegation: #pin-panel — jump/unpin buttons
    document.getElementById('pin-panel')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-pin-action]');
        if (!btn) return;
        if (btn.dataset.pinAction === 'jump')  main.jumpToMsg(btn.dataset.msgId);
        if (btn.dataset.pinAction === 'unpin') main.unpinMsg(btn.dataset.msgId, btn.dataset.threadId);
    });

    // Event delegation: #mention-dropdown — mention selection
    document.getElementById('mention-dropdown')?.addEventListener('click', e => {
        const item = e.target.closest('[data-name]');
        if (item) main._selectMention(item.dataset.name);
    });
}
