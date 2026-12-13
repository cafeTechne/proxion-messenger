import { createNotificationNavigation, consumeNotificationUrl } from './notification-navigation.js';
import { resetLocalData, LOCAL_DATABASES } from './local-data.js';
import { createHistorySettings } from './history-settings.js';
import { solidSession, initSolidAuth, solidLogin, solidLogout, podStorageRoot, discoverStorageRoot, accountDbName, boundWebId, authContext, takeAuthError, reauthIssuer } from './auth.js';
import {
    initE2E, setE2EActivityCheck, e2eSupported, isE2EEnabled, isPeerVerified, markPeerVerified, myX25519PubB64u, cachePeerPub, onPeerPubChanged,
    ratchetEncrypt, ratchetDecrypt, pqHeaderFromEnvelope, pqSignBytes, myPqSignerPubB64u, myXwingPubB64u, DM_SIGNATURE_CONTEXT, finishDmReceive, pendingDmReceives, finishDmSend, releaseDmSendHold, saveDmSendJob, listDmSendJobs, removeDmSendJob, hasPendingDmSend, cachedPeerPub, ratchetIdle, fetchAndCachePeerPub, E2EDecryptError, safetyNumber, hasRatchetSession,
    e2eScopedKey, peerXwingPub, openRoomKeyWrap, openSealedDrop,
} from './e2e.js';
import { podRoomKeys, podWriteMessageWithIndex, podWriteRoomMeta, podReadMessages, podSetContainerAcl,
         ensureProxionContainer, podWriteProfile, podReadProfile, podResolveWebIdName,
         podWriteMessageJsonLd, podDeleteMessage, podWriteRoomMembers,
         podWriteReactions, podWriteReadState,
         podUploadFile,
         podWriteScheduled, podDeleteScheduled,
         podWriteWebhook, podDeleteWebhook,
         podWriteContact, podReadContacts, podDeleteContact,
         podWriteInvite, podReadInvites, podDeleteInvite,
         podReadRoomIndex, _podUpdateRoomIndex, podReadRoomMeta,
         podReadDmIndex, _podUpdateDmIndex,
         podArchiveDmMessage, podArchiveDeleteDmMessage, podReadDmMessages,
         podSyncEnabled, podWriteSettings, podReadSettings,
         podWriteMutes, podReadMutes, podReadBlocks,
         podReadLongChatRecent, podEditLongChatMessage,
         podSoftDeleteLongChatMessage, podSetLongChatSeq,
         reconcileRoomHistory, podWriteRoomDescriptor, podReadRoomDescriptor,
         podReadRoomDescriptorVersion, podWriteRoomDescriptorVersion,
         podListOwnedRoomDescriptors, podEnsureProfileName,
         podEnsureDmInbox, podDropDm, podReadDmDrops, podDeleteDmDrop, podDmDropExists, podInboxDiagnostics,
         podWritePresence, podReadPresence, presenceUrlFor,
         podEnsureCallInbox, podDropSignal, podReadSignals, podDeleteSignal,
         podEnsureJoinInbox, podDropJoin, podReadJoins, podDeleteJoin,
         podWritePendingJoin, podHasPendingJoin, podDeletePendingJoin,
         podReadRoomDescriptorAt, podReadChatRecentAt, podWriteChatMessageAt,
         podReadPinsAt, podSetPinAt, podReadPinnedMessageAt, podChangeMessageAt, podEditChatMessageAt, podSoftDeleteChatMessageAt, podSetChatSeqAt,
         podGrantChatParticipants, podPublishSigner, podFetchPeerSigner,
         podSetLongChatSigner, podReadChatDayAt, podRegisterRoomChat,
         podReadJoinedRooms, podWriteJoinedRooms, podReadJoinedRoomsVersion, podWriteJoinedRoomsVersion, podReadRoomMembersAt, podDeleteOwnedRoom,
         podWriteChatMessageAtResult } from './pod.js';
import { signDm, verifyDmSig, signFanout, verifyFanoutSig, verifyEnvelopePqSig } from './dmsig.js';
import { mldsaVerify } from './pq-sign.js';
import { verifyDeviceCert } from './device-cert.js';
import { signedDeviceXwing } from './device-xwing.js';
import { createNativeRoomKeys } from './native-room-keys.js';
import { createNativeRoomE2e } from './native-room-e2e.js';
import { createSealedDrops } from './sealed-drop.js';
import { podQueueAdd, podQueueRemove, podQueueFlush, podQueueList, podQueueCount } from './podqueue.js';
import { createPodHealth } from './podhealth.js';
import { buildRoomDescriptor, withMembers, descriptorSigningBytes } from './roomdesc.js';
import {
    escHtml, formatTimestamp, webidColor, renderMarkdown, markdownToPlain, didIdTag, dmFallbackName, nameWithIdTag, timeAgo,
    expireLabel as _expireLabel, u8ToB64 as _u8ToB64, b64ToU8 as _b64ToU8, scrollBehavior,
    composerEnterAction, isCoarsePointer, supportsFieldSizing, canShareLinks, shareLink,
    gatewayUrl, gatewayHttpBase, readStringListPreference, formatFileSize,
} from './util.js';
import { createFileTransfer } from './filetransfer.js';
import { createSecondaryCrypto, createReactionTokens, isSealedPlain, sealedState, UNDECRYPTABLE, isUndecryptable, SEALED_FIELDS, SEALED_PQ_FIELDS, SEALED_FILE_NAME, SEALED_FILE_MIME, FILE_TAG_BYTES, FILE_MIMES } from './e2e-secondary.js';
import { createVoice, CallState } from './voice.js';
import { loadPublicStun, savePublicStun, setGatewayStun } from './connectivity.js';
import { createCallPreview } from './call-preview.js';
import { createContactEntry } from './contact-entry.js';
import { createPeerDiscovery } from './peer-discovery.js';
import { createNotifications } from './notifications.js';
import { createOnboarding, obReopenStep } from './onboarding.js';
import { createReactions } from './reactions.js';
import { createPins } from './pins.js';
import { createMedia, captureMediaTarget } from './media.js';
import { createRoomAttachments, parseRoomAttachment, ROOM_ASSET_PREFIX } from './room-attachments.js';
import { createRoomMedia } from './room-media.js';
import { createDmAttachments, parseDmAttachment, DM_ASSET_MAX, DM_ASSET_PREFIX } from './dm-attachments.js';
import { createDmMedia, createDmMediaStore, deliverDmMedia, forwardDmMedia } from './dm-media.js';
import { createDmReceiptStore } from './dm-receipts.js';
import { createDirectFileStore } from './direct-file-store.js';
import { inPlaceStreamSupported, streamStorageUsage, sweepOrphanStreamFiles } from './opfs-stream-sink.js';
import { createDirectFileDmTransport } from './direct-file-dm.js';
import { createDirectFiles } from './direct-files.js';
import { createCrossModeDirectFiles } from './crossmode-direct-file.js';
import { createNativeDirectLink, createNativeDirectFiles } from './native-direct-files.js';
import { createRoutedDirectFiles } from './routed-direct-files.js';
import { createCrossRoomDirectFiles } from './crossroom-direct-file.js';
import { createRoomDirectFilePanel } from './room-direct-file-panel.js';
import { parseRoomDirectOffer } from './room-direct-file.js';
import { createGatewayStreamBridge } from './gateway-stream-bridge.js';
import { browserDmFileMode, browserRoomFileMode } from './browser-dm-file-policy.mjs';
import { DIRECT_STREAM_MAX_BYTES, streamStoragePersistedNow } from './direct-file-stream.js';
import { createDirectFilePanel, directFileReasonKey } from './direct-file-panel.js';
import { createBrowserRoomDirectRuntime } from './room-direct-file-runtime.js';
import { createGatewayDmReceiver, isGatewayDmReceive } from './gateway-dm-receive.js';
import { createNativeMedia } from './native-media.js';
import { createNativeEdits } from './native-edits.js';
import { nativeMessageRef, nativeMessageIdForRef } from './native-message-ref.js';
import { createNativeReactionStore } from './native-reaction-store.js';
import { createReferenceNavigation } from './reference-navigation.js';
import { pinTarget } from './room-pins.js';
import { createNativeActions } from './native-actions.js';
import { createNativeReactions } from './native-reactions.js';
import { createNativeReferences } from './native-references.js';
import { createDmOutbox } from './dm-outbox.js';
import { createDmOutboxUi } from './dm-outbox-ui.js';
import { createAssetInventoryUi } from './asset-inventory-ui.js';
import { createPodCapacityUi } from './pod-capacity-ui.js';
import { createPodStorage } from './pod-storage.js';
import { createForwarding } from './forwarding.js';
import { createLegacyAttachmentReshare } from './legacy-attachment-reshare.js';
import { loadFileRoute, saveFileRoute, fileTransferIce, TRANSFER_RETENTION, loadTransferRetention, saveTransferRetention } from './file-route.js';
import { stripPhotoMetadata } from './photo-metadata.js';
import { createModals, canForwardExisting } from './modals.js';
import { createProfile } from './profile.js';
import { createEdit } from './edit.js';
import { createMute } from './mute.js';
import { createMentions } from './mentions.js';
import { isPopupOpen as isAcPopupOpen } from './autocomplete.js';
import { createRooms, setButtonBusy, clearButtonBusy, isButtonBusy } from './rooms.js';
import { friendlyErrorKey } from './errors.js';
import { createAddress } from './address.js';
import { createTyping, shortWebId } from './typing.js';
import { createMembers } from './members.js';
import { createFriendRequests } from './friend-requests.js';
import { createE2EStatus } from './e2e-status.js';
import { createStatusBanners } from './status-banners.js';
import { createConnection, normalizeGatewayUrl, planThreadCatchUp, createRateRetry, catchUpUnread } from './connection.js';
import { createTabLock, showTabNotice, hideTabNotice } from './tablock.js';
import { createTransport, detectMode, applyTransportGating, applyConversationFeatureGating, supportsConversationFeature } from './transport.js';
import { createCrossMode } from './crossmode.js';
import { createCrossRooms, webAppUrl } from './crossrooms.js';
import { createMessageRequests } from './msgrequests.js';
import { createOwnerMembership } from './room-membership.js';
import { createRoomAccessMonitor } from './room-access.js';
import { createAccountTransfer } from './account-transfer.js';
import { createScheduledComposer } from './schedule.js';
import { createPodSocket, searchLoadedRooms } from './podtransport.js';
import { purgeWebAccount, adoptWebAccount, shouldPromptForName, markNamePrompted } from './web-account.js';
import { createRendering, replyQuoteHtml, replySnippet } from './rendering.js';
import { createView, appendSidebarEmpty, mergeDmSnapshot, dropSupersededContactRows } from './view.js';
import { createInvite, isLoopbackUrl, addressIsOnHost, stashPendingJoin, readPendingJoin, PENDING_JOIN_KEY } from './invite.js';
import { createPush, closedAppPushStatus } from './push.js';
import { subscribeWebhook, watchResource } from './notify.js';
import { isPeerPodRootAllowed } from './ssrf.js';
import { createWebDm, createSenderVerifier, peerPodRootFromWebId, isDmPeerWebId, isDirectFileText } from './webdm.js';
import { resolveDmSendMode, canScheduleInView, primaryKeyFromDevices, createDeviceKeyWaiter, isPlaintextOptedIn, setPlaintextOptIn, DmKeyMissingError } from './dmkey.js';
import { createWebPresence } from './webpresence.js';
import { createWebCalls, createCallSigners } from './webcalls.js';
import { createRoomVoiceIo } from './room-voice-io.js';
import { createRoomVoice } from './room-voice.js';
import { createWebJoin, makeInvite, parseInvite } from './webjoin.js';
import { chatRootUrl, dayFileAt, messageIriAt } from './longchat.js';
import {
    createRoomSync, createJoinedRoomStore, normalizeJoinedRecord, withJoinedRecord, withoutJoinedRecord,
    joinPendingKey,
} from './webrooms.js';
import { createPairing } from './pairing.js';
import { takeClaimFragment, createOwnerClaim } from './ownerclaim.js';
import { createRecovery, importErrorKey } from './recovery.js';
import { createGifTray, saveFavorite, pushAllGifsToPod } from './gifs.js';
import { needsDownscale, downscaleImage, measureMedia, inlineFileLimit, ROOM_FILE_BYTES } from './media-resize.js';
import { attachGifMotion } from './gifmotion.js';
import { createDropZone } from './dropzone.js';
import { createEmoji } from './emoji.js';
import { createSaved, syncSavedFromPod, pushAllSavedToPod, forgetSavedMessage, forgetSavedExpired } from './saved.js';
import { createBlocks } from './blocks.js';
import { createGatewayChanges } from './gateway-change.js';
import { createSolidChat } from './solidchat.js';
import { createSolidChatUI } from './solidchat-ui.js';
import { createSendStatus, seenByText } from './send-status.js';
import { sendQueueStore } from './sendqueue.js';
import { createPolls, parsePoll } from './polls.js';
import { roomPollRevision } from './room-polls.js';
import { createRoomEmoji, getRoomEmoji } from './room-emoji.js';
import { createMeme } from './meme.js';
import { inlineNotice, feedEmptyState, showFeedNotice } from './states.js';
import { icon } from './icons.js';
import { installFocusTrap, closeTopmostDialog, closeDialog } from './focus-trap.js';
import { initSettingsNav, createDebouncedSaver } from './settings-panel.js';
import { makeListNavigable, announce } from './a11y.js';
import { buildPageTitle, viewLabel, createFaviconBadge, jumpToMessage } from './wayfinding.js';
import { openMenu, closeMenu, refreshMenu, isMenuOpen } from './menu.js';
import { showConfirm, showPromptModal, installDialogDismiss, installFieldErrorSync, setFieldError } from './dialogs.js';
import { dmHistoryApplyNativeAction, dmHistoryDeleteNativeLocal, dmHistoryNativeState, dmHistoryResolveNativeReply, dmHistoryApplyNativeEdit, dmHistorySave, dmHistorySaveFile, dmHistoryDirectRestoreSnapshot, dmHistoryDirectRestoreCurrent, dmHistoryRestoreDirectFile, dmHistoryLoad, dmHistoryDelete, dmHistoryUpdateContent, dmHistoryGetEdits, dmHistoryDeleteThread, dmHistoryDeleteBefore, dmHistorySetEnabled, dmHistoryClearAll, dmHistoryExportRecent, dmHistoryExportTranscript, dmHistoryImport, applyLocalRecord, isExpired, dmHistoryGet, dmHistorySearch, dmHistoryEnabled, dmHistorySetDelivery, dmHistoryUndelivered } from './dmhistory.js';
import { unsealCopy, unsealList, mergeSearchHits, previewText, isSealedCopy } from './dmtext.js';
import { initI18n, applyStaticI18n, t, tn, getLocale, setLocale, LOCALE_META } from './i18n.js';
import { createIdentityResolver } from './identity.js';
import { initThemePicker, applyTheme, readThemePref } from './theme.js';
import { createAccountSync } from './account-sync.js';
import { createRoomApprovalNotice } from './room-approvals.js';
import { createFriendIo, friendshipState } from './friendio.js';
import { createWebFriends } from './webfriends.js';
import { createBrowserFriendsUi } from './browser-friends-ui.js';
import { podEnsureFriendInbox, podDropFriend, podReadFriendDrops, podDeleteFriendDrop } from './pod.js';

        // A public gateway's one-time claim link (#claim=CODE) leaves the address
        // bar before anything else runs; ownerclaim.js presents it after sign-in.
        const _ownerClaimCode = takeClaimFragment(window.location, window.history);

        // Populate the settings language picker from the locale manifest, mark the
        // active one, and reload on change (J1). Endonyms so each language reads
        // in its own script; drafts flagged. Runs after initI18n resolves _locale.
        function _initLanguagePicker() {
            const sel = document.getElementById('settings-locale');
            if (!sel) return;
            const cur = getLocale();
            sel.innerHTML = '';
            for (const [code, meta] of Object.entries(LOCALE_META)) {
                const opt = document.createElement('option');
                opt.value = code;
                opt.textContent = meta.name + (meta.draft ? ` (${t('label.draft')})` : '');
                if (code === cur) opt.selected = true;
                sel.appendChild(opt);
            }
            sel.onchange = () => {
                if (sel.value && sel.value !== cur) {
                    if (!setLocale(sel.value, { reload: false })) {
                        sel.value = getLocale(); showToast(t('common.updateFailed')); return;
                    }
                    accountSync.pushPref('proxion_locale');
                    pushSettingsToPod();
                    location.reload();
                }
            };
        }

        // R62: account settings sync (opt-in via the pod-sync toggle). Only
        // account-level, non-sensitive prefs sync; device-specific keys (local
        // DM history, the sync toggles themselves, gateway URL) never do.
        const SYNCED_PREF_KEYS = [
            'proxion_receipts_enabled',
            'proxion_link_previews_enabled',
            'proxion_locale',
        ];
        function pushSettingsToPod() {
            if (!podSyncEnabled()) return;
            const prefs = {};
            for (const k of SYNCED_PREF_KEYS) {
                const v = localStorage.getItem(k);
                if (v !== null) prefs[k] = v;
            }
            podWriteSettings(prefs).catch(() => {});
        }
        async function hydratePodSyncedData() {
            if (!podSyncEnabled()) return;
            const scope = _referenceScope();
            const current = () => podSyncEnabled() && scope === _referenceScope();
            // An explicit local edit while the read is pending wins over the
            // older pod snapshot; untouched preferences can still hydrate.
            const initialPrefs = new Map(SYNCED_PREF_KEYS.map(k => [k, localStorage.getItem(k)]));
            // Bookmarks: merge pod-synced saved messages into the local store.
            syncSavedFromPod().catch(() => {});
            // R64: mutes — union pod-muted threads into the local set (non-destructive).
            podReadMutes().then((threads) => {
                if (!current()) return;
                if (!Array.isArray(threads) || !threads.length) return;
                let changed = false;
                for (const tid of threads) {
                    if (!mutedThreads.has(tid)) { mutedThreads.add(tid); changed = true; }
                }
                if (changed) {
                    for (const tid of threads) {
                        muteThread(tid);   // re-render icon + persist (idempotent)
                        _sendServerMute(tid, true);   // honor on this device's offline push
                    }
                }
            }).catch(() => {});
            // R65: blocks — reconcile pod-synced blocks into this device.
            podReadBlocks().then((webids) => { if (current()) blocks.reconcileFromPod(webids); }).catch(() => {});
            // Settings: apply pod values to localStorage before the toggles read
            // them; switch locale live if it changed.
            let prefs = null;
            try { prefs = await podReadSettings(); } catch (_) { return; }
            if (!current() || !prefs || typeof prefs !== 'object') return;
            let localeChanged = null, themeChanged = false;
            for (const k of SYNCED_PREF_KEYS) {
                if (typeof prefs[k] !== 'string' || localStorage.getItem(k) !== initialPrefs.get(k)) continue;
                if (k === 'proxion_theme') themeChanged = true;
                if (k === 'proxion_locale' && prefs[k] !== getLocale()) localeChanged = prefs[k];
                localStorage.setItem(k, prefs[k]);
            }
            // Reflect the applied values on any already-rendered toggles.
            const rt = document.getElementById('settings-receipts-toggle');
            if (rt) rt.checked = localStorage.getItem('proxion_receipts_enabled') !== '0';
            const pt = document.getElementById('settings-link-previews-toggle');
            if (pt) pt.checked = localStorage.getItem('proxion_link_previews_enabled') === '1';
            if (themeChanged) {
                const theme = readThemePref();
                applyTheme(theme);
                const picker = document.getElementById('settings-theme');
                if (picker) picker.value = theme;
            }
            if (localeChanged) { try { setLocale(localeChanged); } catch (_) { /* stays on reload */ } }
        }

        // Load the active locale BEFORE any translated UI paints, then apply the
        // static index.html translations (the English text stays in the markup as
        // per-key fallback, so a fetch failure — or `en` — renders unchanged).
        // Top-level await is safe: main.js is a deferred ES module, so the DOM is
        // already parsed. (PLAN_ROUND_56 F1/F3)
        await initI18n();
        applyStaticI18n();
        _initLanguagePicker();
        initThemePicker(document.getElementById('settings-theme'), {
            onPersisted: () => accountSync.pushPref('proxion_theme'),
            onPersistenceFailure: () => showToast(t('common.updateFailed')),
        });

        // Modal a11y: focus-restore + Tab-trap for every dialog (observer-based,
        // so it covers all ~20 modals without retrofitting their open/close sites).
        installFocusTrap();
        // Overlay click and header close button for data-dismissable dialogs.
        installDialogDismiss();
        installFieldErrorSync();

        // Keyboard nav for the sidebar conversation lists: their rows are <li>s
        // with click handlers but no tabindex, so without this a keyboard user
        // cannot open any conversation (WCAG 2.1.1). Roving tabindex → one tab
        // stop per list, arrows to move, Enter/Space to open. Delete on a DM row
        // hides it (its × button is otherwise made non-tabbable by the helper).
        // Shift+F10 / the ContextMenu key open the row's mute/read/emoji menu
        // through the same contextmenu listener the mouse uses (view.js).
        const _sidebarRowMenu = (li) => {
            const r = li.getBoundingClientRect();
            li.dispatchEvent(new MouseEvent("contextmenu", {
                bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.bottom,
            }));
        };
        makeListNavigable(document.getElementById("room-list"), { onContextMenu: _sidebarRowMenu });
        makeListNavigable(document.getElementById("dm-list"), {
            onDelete: (li) => li.querySelector(".dm-close-btn")?.click(),
            onContextMenu: _sidebarRowMenu,
        });
        // Message feed: one tab stop, arrows move between messages, Enter or the
        // ContextMenu/Shift+F10 key opens that message's actions (react / reply /
        // edit / delete / pin) — the hover action bar is otherwise mouse-only.
        {
            const _openMsgMenu = (msgEl) => {
                const r = msgEl.getBoundingClientRect();
                openCtxMenu({ clientX: r.left + 24, clientY: r.top + 24,
                    preventDefault() {}, stopPropagation() {} }, msgEl.dataset.messageId);
            };
            makeListNavigable(document.getElementById("message-feed"), {
                itemSelector: ".message",
                // Links, images, poll options, downloads, spoilers and reactions
                // in the current message stay reachable with Tab; the hover
                // action bar is reached through the menu instead.
                innerTabbable: true,
                innerSkip: ".msg-actions",
                onActivate: _openMsgMenu,
                onContextMenu: _openMsgMenu,
            });
        }

        const WS_URL = (() => {
            const metaUrl = document.querySelector('meta[name="x-gateway-url"]')?.content;
            const stored = metaUrl || localStorage.getItem("proxion_gateway_url") || "ws://127.0.0.1:7474";
            if (metaUrl) localStorage.setItem("proxion_gateway_url", metaUrl);
            // Normalize "localhost" → "127.0.0.1": on Windows, localhost can resolve to ::1
            // (IPv6) first but the gateway only binds IPv4 (0.0.0.0), causing silent failures.
            return stored.replace(/^(wss?):\/\/localhost([:\/])/i, "$1://127.0.0.1$2")
                         .replace(/^(wss?):\/\/localhost$/i,      "$1://127.0.0.1");
        })();
        // Allowed top-level keys per command — strips unrecognized keys before sending
        const CMD_ALLOWED_KEYS = {
            connect_css:      new Set(["cmd","css_url","email","password"]),
            create_webhook:   new Set(["cmd","thread_id","direction","url","bot_name"]),
            send_file:        new Set(["cmd","cert_id","room_id","filename","mime_type","data_b64","spoiler","width","height","native_media_v","message_id","media_digest", ...SEALED_FIELDS, ...SEALED_PQ_FIELDS]),
            schedule_message: new Set(["cmd","thread_id","content","send_at","plaintext_ok","request_id"]),
            file_offer:       new Set(["cmd","to_webid","file_id","filename","mime_type","size_bytes","total_chunks", ...SEALED_FIELDS, ...SEALED_PQ_FIELDS]),
            file_accept:      new Set(["cmd","to_webid","file_id"]),
            file_reject:      new Set(["cmd","to_webid","file_id","reason"]),
            file_chunk:       new Set(["cmd","to_webid","file_id","seq","data"]),
            file_complete:    new Set(["cmd","to_webid","file_id"]),
            file_received:    new Set(["cmd","to_webid","file_id"]),
        };

        function sendCmd(cmd, payload) {
            if (!socket || socket.readyState !== WebSocket.OPEN) return false;
            const allowed = CMD_ALLOWED_KEYS[cmd];
            const out = { cmd, ...payload };
            if (allowed) {
                for (const key of Object.keys(out)) {
                    if (!allowed.has(key)) delete out[key];
                }
            }
            socket.send(JSON.stringify(out));
            return true;
        }

        // Pre-fill name from previous session
        (function() {
            const n = localStorage.getItem("proxion_display_name");
            if (n) { const el = document.getElementById("ob-name"); if (el) el.value = n; }
            const addr = localStorage.getItem("proxion_my_address");
            if (addr) {
                // updateMyAddressBar is defined later; defer until functions are loaded
                setTimeout(() => { if (typeof updateMyAddressBar === "function") updateMyAddressBar(addr); }, 0);
            }
        })();

        // A4 (R41): invite-link carry-through. The fragile R8.3.1 fixed-timeout
        // pre-fill is replaced by createInvite() below — capturePendingInvite()
        // stashes ?from= into localStorage at startup (survives reload/first-run)
        // and consumePendingInvite() fires it on the "registered" event when the
        // socket is provably ready, routing through the deep-link confirm modal.

        // wizard-overlay removed: onboarding-modal is the single first-run wizard
        const RENDER_WINDOW = 100;
        const SCROLL_BATCH = 50;
        let allMessages = [];
        const _webRoomCache = {};      // web build: room id -> messages shown when last open
        // --- Client identity -------------------------------------------------------
        // Each browser generates its own Ed25519 keypair on first use (WebCrypto).
        // The resulting did:key is stable across sessions on this device and never
        // contains the gateway URL — it works the same over the internet.
        const _B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
        function _b58enc(u8) {
            let n = 0n;
            for (const b of u8) n = (n << 8n) | BigInt(b);
            let s = "";
            while (n > 0n) { const r = n % 58n; s = _B58[Number(r)] + s; n = (n - r) / 58n; }
            let leading = 0; for (const b of u8) { if (b !== 0) break; leading++; }
            return "1".repeat(leading) + s;
        }
        function _pubBytesToDid(pub32) {
            const mc = new Uint8Array(34); mc[0] = 0xed; mc[1] = 0x01; mc.set(pub32, 2);
            return "did:key:z" + _b58enc(mc);
        }
        // Returns the last 5 chars of a DID (or any identity string) as a short, unique suffix.
        // For did:key, these chars are from the base58btc-encoded key — cryptographically unique.
        let clientDid = localStorage.getItem("proxion_identity_did") || null;
        // R9.1: live handle to the non-extractable private CryptoKey — never serialised
        let _identityPrivKey = null;

        // R9.1.1: IndexedDB helpers for structured-clone-safe CryptoKey storage
        function _openIdentityDb() {
            return new Promise((resolve, reject) => {
                const req = indexedDB.open("proxion-identity", 1);
                req.onupgradeneeded = e => e.target.result.createObjectStore("keys");
                req.onsuccess = e => resolve(e.target.result);
                req.onerror = e => reject(e.target.error);
            });
        }
        function _idbGet(db, key) {
            return new Promise((resolve, reject) => {
                const req = db.transaction("keys", "readonly").objectStore("keys").get(key);
                req.onsuccess = e => resolve(e.target.result);
                req.onerror = e => reject(e.target.error);
            });
        }
        function _idbPut(db, key, value) {
            return new Promise((resolve, reject) => {
                const req = db.transaction("keys", "readwrite").objectStore("keys").put(value, key);
                req.onsuccess = () => resolve();
                req.onerror = e => reject(e.target.error);
            });
        }

        // R9.1.2: Load from IDB, migrate from localStorage, or generate fresh
        async function generateOrLoadIdentity() {
            if (clientDid && _identityPrivKey) return;
            try {
                const db = await _openIdentityDb();
                const record = await _idbGet(db, "identity");
                if (record && record.privateKey && record.did) {
                    // R9.1.2a: Already in IDB — load and done
                    _identityPrivKey = record.privateKey;
                    clientDid = record.did;
                    localStorage.setItem("proxion_identity_did", clientDid);
                    return;
                }

                // R9.1.2b: Migration — existing user has key in localStorage
                const legacyPrivJwkStr = localStorage.getItem("proxion_identity_priv_jwk");
                const legacyPubJwkStr = localStorage.getItem("proxion_identity_pub_jwk");
                if (legacyPrivJwkStr && legacyPubJwkStr) {
                    try {
                        const privJwk = JSON.parse(legacyPrivJwkStr);
                        const pubJwk = JSON.parse(legacyPubJwkStr);
                        // Import private as non-extractable — the JWK value itself is wiped below
                        const privKey = await crypto.subtle.importKey(
                            "jwk", privJwk, { name: "Ed25519" }, false, ["sign"]);
                        const pubKey = await crypto.subtle.importKey(
                            "jwk", pubJwk, { name: "Ed25519" }, true, ["verify"]);
                        const pubB64 = pubJwk.x.replace(/-/g, "+").replace(/_/g, "/");
                        const pubBytes = Uint8Array.from(atob(pubB64), c => c.charCodeAt(0));
                        clientDid = clientDid || _pubBytesToDid(pubBytes);
                        await _idbPut(db, "identity", { privateKey: privKey, publicKey: pubKey, did: clientDid });
                        _identityPrivKey = privKey;
                        // Remove the plaintext private key from localStorage
                        localStorage.removeItem("proxion_identity_priv_jwk");
                        localStorage.setItem("proxion_identity_did", clientDid);
                        return;
                    } catch (migErr) {
                        console.warn("[Proxion] Key migration failed, generating new identity:", migErr);
                    }
                }

                // R9.1.2c: Fresh generation — private key is non-extractable
                const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
                // Public key still extractable so we can compute the DID
                const pubKey = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
                // generateKey doesn't let us split extractability per key in one call; use importKey trick:
                // Generate extractable pair, use public key for DID, re-import private as non-extractable
                const kpExtractable = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
                const pubJwk = await crypto.subtle.exportKey("jwk", kpExtractable.publicKey);
                const privJwkTemp = await crypto.subtle.exportKey("jwk", kpExtractable.privateKey);
                const privKeyFinal = await crypto.subtle.importKey(
                    "jwk", privJwkTemp, { name: "Ed25519" }, false, ["sign"]);
                const pubKeyFinal = await crypto.subtle.importKey(
                    "jwk", pubJwk, { name: "Ed25519" }, true, ["verify"]);
                const pubB64 = pubJwk.x.replace(/-/g, "+").replace(/_/g, "/");
                const pubBytes = Uint8Array.from(atob(pubB64), c => c.charCodeAt(0));
                clientDid = _pubBytesToDid(pubBytes);
                await _idbPut(db, "identity", { privateKey: privKeyFinal, publicKey: pubKeyFinal, did: clientDid });
                _identityPrivKey = privKeyFinal;
                localStorage.setItem("proxion_identity_did", clientDid);
                localStorage.setItem("proxion_identity_pub_jwk", JSON.stringify(pubJwk));
                // privJwkTemp was only used during key generation — clear it
                Object.keys(privJwkTemp).forEach(k => { privJwkTemp[k] = null; });
            } catch (err) {
                // Fallback: random persistent ID if WebCrypto Ed25519 unavailable
                console.warn("[Proxion] WebCrypto Ed25519 unavailable, using random ID:", err);
                const rand = crypto.getRandomValues(new Uint8Array(32));
                const mc = new Uint8Array(34); mc[0] = 0xed; mc[1] = 0x01; mc.set(rand, 2);
                clientDid = "did:key:z" + _b58enc(mc);
                localStorage.setItem("proxion_identity_did", clientDid);
            }
        }

        // R9.1.3: Sign auth challenge using in-memory CryptoKey — no localStorage access
        async function _respondToAuthChallenge(nonce) {
            if (!socket || socket.readyState !== WebSocket.OPEN) return;
            try {
                if (!_identityPrivKey) await generateOrLoadIdentity();
                if (!_identityPrivKey) return; // fallback DID path — no key available
                const sig = await crypto.subtle.sign('Ed25519', _identityPrivKey,
                    new TextEncoder().encode(nonce));
                const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
                    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                socket.send(JSON.stringify({ cmd: 'auth_response', nonce, signature: sigB64 }));
            } catch (err) {
                console.warn('[Proxion] Auth challenge signing failed:', err);
            }
        }
        // ---------------------------------------------------------------------------

        let socket = null;
        let activeView = null;
        let _resetAccountTransfers = () => {}, _resetLegacyTransfers = () => {}, _resetProfile = () => {}, _resetEditing = () => {}, _resetTyping = () => {}, _resetReactions = () => {}, _closeReactionPicker = () => {}, _resetImageTools = () => {}, _closeImageTools = () => {}, _resetGatewayReviews = () => {}, _resetConnectivityStatus = () => {}, _resetPairing = () => {}, _resetMessageRequests = () => {}, _resetAddress = () => {}, _resetProfileSavers = () => {}, _resetNotifications = () => {}, _resetOwnerClaim = () => {}, _resetBlocks = () => {}, _resetSendStatus = () => {}, _resetRoomVoice = () => {};
        function _resetTransientOperations() {
            _resetContactEntry(true);
            _resetDirectControls();
            _resetRoomVoice();
            scheduledComposer.reset();
            media.stopVoiceRecording(false);
            _resetAccountTransfers();
            _resetLegacyTransfers();
            _resetProfile();
            _resetEditing();
            _resetTyping();
            _resetReactions();
            _resetImageTools();
            _resetGatewayReviews();
            _resetConnectivityStatus();
            _resetPairing();
            _resetMessageRequests();
            _resetAddress();
            _resetProfileSavers();
            _resetNotifications();
            _resetOwnerClaim();
            _resetBlocks();
            _resetSendStatus();
        }
        let _referenceViewRevision = 0, _resetReferencePanels = () => {}, _resetCallPreview = () => {}, _resetContactEntry = () => {}, _forwarding = null;
        const _roomCodes = {};            // room_id -> invite code (for REST history catch-up)
        let unreadCounts = {}; // id -> count
        const unreadMentions = new Set(); // ids with an unread @mention (distinct sidebar badge)
        let messageReactions = {}; // messageId -> { emoji: [webid] } (host-owned; reactions.js mutates by reference)
        let replyingTo = null; // { id, name, content }
        let messageMap = {}; // id -> msg object
        let currentRoomMembers = []; // [{ webid, display_name, status }] for @mention autocomplete
        const roomTopics = new Map(); // room_id -> topic, shown under the room name
        let sidebarPreferenceFailed = false;
        const readSidebarPreference = key => readStringListPreference(key, { onInvalid: () => { sidebarPreferenceFailed = true; } });
        let mutedThreads = new Set(readSidebarPreference('proxion_muted_threads'));
        // Per-connection connect bookkeeping (connection.js planThreadCatchUp /
        // createRateRetry): threads whose history this socket already refetched,
        // and retries of reads the gateway refused with E_RATE.
        const _rateRetry = createRateRetry({
            send: (p) => { if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(p)); },
            payloadFor: (cmd) => {
                if (cmd === "get_local_history") return activeView ? { cmd, thread_id: activeView.id, limit: 100 } : null;
                if (cmd === "get_room_members") return activeView?.type === "local_room" ? { cmd, room_id: activeView.id } : null;
                return { cmd };
            },
        });
        let _connSock = null, _connFetched = new Set();
        function _perConnection() {
            if (_connSock !== socket) { _connSock = socket; _connFetched = new Set(); _rateRetry.reset(); }
            return _connFetched;
        }
        function _applyThreadCatchUp(entries) {
            const { counts, fetch } = planThreadCatchUp(entries, {
                activeId: activeView ? activeView.id : null, muted: mutedThreads, fetched: _perConnection(),
            });
            for (const [id, n] of Object.entries(counts)) { unreadCounts[id] = n; updateSidebarBadge(id); }
            if (socket && socket.readyState === WebSocket.OPEN) fetch.forEach(id => loadRoomHistory(id, 100));
        }
        let currentDisappearMs = 0; // R11.1.3: active timer for current thread
        let currentDisappearSince = ''; // when it was turned on (older messages stay)
        let selfWebId = clientDid; // set from localStorage immediately; updated after generateOrLoadIdentity
        // Multi-device: if this device was linked to an account, its messaging
        // identity is the ACCOUNT did (from the stored delegation cert). clientDid
        // stays this device's own key — it signs the auth challenge and is this
        // device's id for DM fanout. accountDid is null on a normal single device.
        let accountDid = null;
        let _delegationCert = null;   // this device's account cert (multi-device DM auth)
        try {
            const _rawCert = localStorage.getItem('proxion_delegation_cert');
            if (_rawCert) {
                const _c = JSON.parse(_rawCert);
                if (_c && _c.account_did) { accountDid = _c.account_did; selfWebId = accountDid; _delegationCert = _c; }
            }
        } catch (_) { /* corrupt cert — treat as unlinked */ }
        // Multi-device: peerAccount -> [{device_id, pub_b64u}], fetched on DM open
        // via get_peer_device_keys. Used to fan a DM out to each of a peer's devices.
        let _peerDeviceKeys = {};
        let selfPubHex = null;
        let turnUrl = null;
        let turnSecret = null;
        let roomInviteUrls = {}; // room_id -> invite_url
        // Notifications: destructured into same-named bindings so all call sites and
        // the DI deps below keep working unchanged. soundEnabled (declared later) is
        // read live via the getter — only invoked at notify-time, so no TDZ.
        const { showToast, playNotificationSound, requestNotifPermission, showOsNotification, reset: resetNotifications } =
            createNotifications({
                getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]),
                getSoundEnabled: () => soundEnabled,
                getDesktopNotifEnabled: () => desktopNotifEnabled,
                navigateToThread: (id) => _navigateToThread(id),
            });
        let notificationScope = JSON.stringify([authContext().epoch, selfWebId, clientDid]);
        _resetNotifications = () => {
            const next = JSON.stringify([authContext().epoch, selfWebId, clientDid]);
            if (next !== notificationScope) resetNotifications();
            notificationScope = next;
        };
        window.addEventListener('pagehide', resetNotifications);
        // Media capture (voice messages + screen share). Created before the voice
        // instance because voice's deps reference media.stopScreenShare and
        // media.state.isSharing; media's getVoiceState is a deferred getter, so the
        // forward reference to `voice` is only resolved at runtime (no TDZ).
        let _dmCommitV = 0;
        // The user's gateway forwards the post-quantum ratchet fields (registered frame).
        let _pqDmFields = false;
        const _dmReceipts = createDmReceiptStore();
        const _gatewayReceives = createGatewayDmReceiver({
            e2e: { ratchetDecrypt, finishDmReceive, pendingDmReceives }, receipts: _dmReceipts,
            getGeneration: () => authContext().epoch,
            getScope: () => JSON.stringify(['gateway', selfWebId || clientDid, clientDid, e2eScopedKey('')]),
            isActive: () => !!clientDid && tabLock.isLeader() && transport.mode !== 'web',
            persistMessage: dmHistorySave, handleEvent: message => handleEvent(message), isSealedPlain,
            transformMessage: (message, current) => _nativeRefs.transform(message, current),
            // Direct-file controls from native contacts go to the transfer, not the chat.
            handleControl: () => _nativeDirect?.controls || null,
            sendCommit: command => {
                if (_dmCommitV !== 1 || !socket || socket.readyState !== WebSocket.OPEN) return false;
                socket.send(JSON.stringify(command)); return true;
            },
            requestReplay: () => {
                if (_dmCommitV === 1 && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ cmd: 'dm_receive_recover', v: 1 }));
            },
            toMessage: event => {
                const p = event.payload || {}, fanout = event.type === 'dm_fanout';
                if (!fanout) {
                    const metadata = { ...event };
                    for (const field of ['content', 'e2e', 'nonce', 'msg_num', 'ratchet_pub', 'pn', 'x25519_pub']) delete metadata[field];
                    return normalizeRelayThreadId({ ...metadata, timestamp: event.timestamp || new Date().toISOString() });
                }
                const selfCopy = fanout && event.from_webid === selfWebId;
                const threadId = fanout ? (selfCopy
                    ? (p.thread_id || peerDidToCertId[p.thread_peer] || p.thread_peer)
                    : (peerDidToCertId[event.from_webid] || event.from_webid)) : event.thread_id;
                return normalizeRelayThreadId({
                    type: 'message', message_id: event.message_id, thread_id: threadId,
                    from_webid: event.from_webid,
                    from_display_name: selfCopy ? (localStorage.getItem('proxion_display_name') || '') : event.from_display_name,
                    timestamp: event.timestamp || new Date().toISOString(),
                    reply_to_id: (fanout ? p.reply_to_id : event.reply_to_id) || null,
                    source: event.source || (fanout ? 'local_dm' : undefined),
                    local: event.local, own: event.own,
                    sender_verified: selfCopy ? undefined : !!event.sender_verified,
                    ...(p.native_ref_v === 1 ? { _native_ref_v: 1, _nativeRefPub: p.recipient_pub, _nativeThreadPeer: p.thread_peer, ...(p.native_action_v !== undefined ? { _nativeActionV: p.native_action_v } : {}) } : {}),
                });
            },
        });
        let _roomMedia = null, _dmMedia = null, _podDmEngine = null, _assetInventory = null, _podCapacity = null;
        let _browserDirectControls = null, _browserDirectFiles = null, _browserDirectPanel = null, _browserRoomDirect = null;
        // Signers whose identity document published an ML-DSA key; sticky, per account.
        const _pqSignerRecord = {
            read() { try { return JSON.parse(localStorage.getItem(e2eScopedKey('proxion_pq_signers_v1')) || '{}') || {}; } catch { return {}; } },
            get(did) { const value = this.read()[did]; return typeof value === 'string' ? value : null; },
            set(did, key) {
                const all = this.read();
                if (all[did] === key) return;
                all[did] = key;
                try { localStorage.setItem(e2eScopedKey('proxion_pq_signers_v1'), JSON.stringify(all)); } catch { /* Memory only. */ }
            },
        };
        // File-transfer route (Settings > Calls): direct, direct then own relay, or own relay only.
        const _fileTransferIce = () => {
            let relay = null;
            try { relay = JSON.parse(localStorage.getItem('proxion_user_relay') || 'null'); } catch { relay = null; }
            return fileTransferIce(loadFileRoute(), relay);
        };
        const _applyFileRoute = () => {
            const ice = _fileTransferIce();
            _browserDirectFiles?.setRoute?.(ice);
            _browserRoomDirect?.controller?.setRoute?.(ice);
            if (_desktopDirect) { _desktopDirect.adapter.service.setRoute(ice); _desktopDirect.rooms?.controller.setRoute(ice); }
            _nativeDirect?.service.setRoute(ice);
            const select = document.getElementById('files-route-select'), missing = document.getElementById('files-route-missing');
            if (select) select.value = loadFileRoute();
            if (missing) missing.hidden = !ice.relayMissing;
        };
        const _browserDmFileMode = browserDmFileMode(document);
        const _browserRoomFileMode = browserRoomFileMode(document);
        const _directFileProtocolEnabled = _browserDmFileMode !== 'legacy';
        let _resetDirectControls = () => {};
        let _refreshDirectFileCapability = () => {};
        function _isPodDmView(view) {
            return !!(view && (view.type === 'local_dm' || view.type === 'dm')
                && isDmPeerWebId(view.peerWebid || view.peerDid || view.id));
        }
        const media = createMedia({
            getSocket: () => socket, getActiveView: () => activeView,
            showToast, getVoiceState: () => voice.state,
            getVoice: () => voice,   // R81: recap senders when screen share changes the profile
            getSessionId: () => _webRoomSessionId(),
            canRecord: () => _conversationSupports('voice-messages'),
            sendRecording: (blob, durationMs, target) => {
                if (_isPodRoomView(target.view)) return _sendBrowserRoomAttachment(blob, { name: 'voice.webm', mime: 'audio/webm', kind: 'voice', durationMs }, target);
                if (_isPodDmView(target.view)) return _sendBrowserDmAttachment(blob, { name: 'voice.webm', mime: 'audio/webm', kind: 'voice', durationMs }, target);
                if (_nativeDirectTarget(target.view)) return _sendNativeDirectAttachment(blob, { name: 'voice.webm', mime: 'audio/webm', kind: 'voice', durationMs }, target);
                if (['dm', 'local_dm'].includes(target.view.type) && secondary.mustSeal(target.view)) {
                    return sendAttachmentFile(new File([blob], 'voice.webm', { type: 'audio/webm' }), { target });
                }
                return null;
            },
        });
        const { pressMic, releaseMic, stopVoiceRecording, sendVoiceMessage, startScreenShare, stopScreenShare } = media;
        // Message rendering (core slice 2). Created before voice/modals because they
        // consume renderMessage. messageMap/allMessages are read via fresh getters
        // (view-switching reassigns them) and mutated in place. renderReactions is a
        // deferred wrapper since createReactions is instantiated further below.
        // openCtxMenu / _sendUpdateLastRead are hoisted function declarations.
        const rendering = createRendering({
            getActiveView: () => activeView, getSocket: () => socket,
            isPodRoom: view => _isPodRoomView(view),
            canVotePoll: () => _conversationSupports('polls'),
            getSelfWebId: () => selfWebId, getSelfPubHex: () => selfPubHex,
            getCurrentDisappearMs: () => currentDisappearMs,
            getCurrentDisappearSince: () => currentDisappearSince,
            getMessageMap: () => messageMap, getAllMessages: () => allMessages,
            getUserPresence: () => userPresence,
            renderReactions: (id) => renderReactions(id),
            openCtxMenu, sendUpdateLastRead: _sendUpdateLastRead,
            getRoomCode: (id) => _roomCodes[id] || "", loadReplyParent: _loadNativeReplyParent,
            e2eScopedKey, isPeerVerified,
            renderWindow: RENDER_WINDOW, scrollBatch: SCROLL_BATCH,
            resolveName: (w) => resolvePeerName(w),
            getMemberNames: () => currentRoomMembers.map(m => m && m.display_name).filter(Boolean),
            // A redrawn bubble gets its send state back (thread switch, reload).
            // The stored "undelivered" flag counts only on our own DMs in the
            // browser build, where this device's cache is the only record of it.
            decorateMessage: (el, m) => sendStatus.applyTo(el, {
                message_id: m.message_id,
                delivery: (m.from_webid === selfWebId && (transport.mode === 'web' || m.outbox_id)) ? m.delivery : undefined,
            }),
        });
        const { renderMessages, renderMessage, _renderThreaded, scrollToBottom } = rendering;
        // R86: which contacts are known to bind their calls. Two sources, unioned:
        //  - certCapableContacts: their signed relationship advertises call binding,
        //    rebuilt from the server contacts list (binds_calls) in renderContacts.
        //  - callCapablePins: first-use trust — once we accept a cert-BOUND (verified)
        //    call from a contact, we pin it, so a later unbindable call is a downgrade.
        // A capable peer's call with no binding proof is refused instead of allowed.
        const certCapableContacts = new Set();     // account did -> capable (from cert marker)
        let callCapablePins = new Set();
        try { callCapablePins = new Set(JSON.parse(localStorage.getItem('proxion_call_capable_peers') || '[]')); } catch (_) {}
        function _noteCallCapablePeer(did) {
            if (!did || callCapablePins.has(did)) return;
            callCapablePins.add(did);
            try { localStorage.setItem('proxion_call_capable_peers', JSON.stringify([...callCapablePins])); } catch (_) {}
        }
        // One resolver for identity questions (see docs/IDENTITY.md). peerDidToCertId is
        // declared later but read lazily, so the getter resolves it at call time.
        const identity = createIdentityResolver({
            getClientDid: () => clientDid,
            getAccountDid: () => accountDid,
            getPeerDidToCertId: () => peerDidToCertId,
            getLocalDmPeers: () => localDmPeers,
            getPeerDeviceKeys: () => _peerDeviceKeys,
            isCallCapablePeer: (did) => certCapableContacts.has(did) || callCapablePins.has(did),
        });
        const voice = createVoice({
            showToast, renderMessage, showOsNotification, sendCmd, playNotificationSound, normalizeRelayThreadId, stopScreenShare,
            getSessionId: () => _outgoingGeneration(),
            getSocket: () => _voiceSocket(), getActiveView: () => activeView, getSelfWebId: () => selfWebId,
            getTurnUrl: () => turnUrl, getTurnSecret: () => turnSecret,
            // R91: a relay the user added in Settings > Calls (no env vars needed).
            getUserRelay: () => {
                try { const r = localStorage.getItem('proxion_user_relay'); return r ? JSON.parse(r) : null; }
                catch { return null; }
            },
            // R91: the free default public relay is on unless the user opted out (privacy).
            getUseDefaultRelay: () => {
                try { return localStorage.getItem('proxion_no_default_relay') !== '1'; }
                catch { return true; }
            },
            getLocalDmPeers: () => localDmPeers, getCurrentRoomMembers: () => currentRoomMembers, getIsSharing: () => media.state.isSharing,
            getScreenStream: () => media.state.screenStream,
            canJoinRoomChannel: () => _conversationSupports('room-voice'),
            useRoomChannel: () => transport.mode === 'web',
            joinRoomChannel: async roomId => {
                if (roomCreatorOf.has(roomId) && !_voicePreparedRooms.has(roomId)) {
                    const result = await _ownerMembership.update(roomId, d => d);
                    if (!result.ok) return { ok: false, reason: 'unavailable' };
                }
                return _browserRoomVoice?.join(roomId);
            },
            onRoomChannelReady: () => _browserRoomVoice?.ready(),
            leaveRoomChannel: () => _browserRoomVoice?.leave(),
            getContactName: (did) => contactByDid(did)?.display_name || '',
            // R79: end-to-end call authentication — our identity key signs the DTLS
            // fingerprint; the peer's known identity verifies it.
            getIdentityPrivKey: () => _identityPrivKey,
            getClientDid: () => clientDid,
            // The gateway's cert for our signing key (clientDid -> our gateway did),
            // shipped with a call's fingerprint signature so a federated contact can
            // bind our browser key to the gateway identity they know us by. Refreshed
            // by the gateway on every register (R85 Track 1).
            getDeviceCert: () => {
                try {
                    const r = localStorage.getItem('proxion_gateway_delegation_cert');
                    return r ? JSON.parse(r) : null;
                } catch { return null; }
            },
            getExpectedPeerDid: async (view, event) => identity.contactForCall(view, event)
                || (await _webIdCallSigner(view, event)),
            getPeerBindsCalls: (did) => identity.peerBindsCalls(did),
            onPeerVerified: (did) => _noteCallCapablePeer(did),
            // Desktop: browser-build contacts call us at our pod's WebID.
            getOwnWebIds: () => (crossMode && crossMode.webId() ? [crossMode.webId()] : []),
            onCallStateChange: (st) => { if (crossMode) crossMode.setCallActive(st !== 'idle'); },
        });
        _resetRoomVoice = () => voice.leaveVoiceChannel();
        // A browser-build (WebID) contact signs a call with the key their pod's
        // signer.json names (webcalls.js createCallSigners); '' for anyone else.
        let _webCallSigners = null;
        function _webIdCallSigner(view, event) {
            const s = transport.mode === 'web' ? _webCallSigners : crossMode;
            if (!s) return '';
            return (s.expectedFor || s.expectedCallSigner)(view, event);
        }
        // Pod / connectivity status banners (no deps). Instantiated before
        // onboarding because setPodBanner is injected into createOnboarding below.
        const { _updateSettingsPodDot, setPodSyncIndicator, setPodBanner, setWebPodConnected, _showNatWarning, resetConnectivityWarnings: statusWarningsReset } =
            createStatusBanners({ getScope: () => _referenceScope() });
        _resetConnectivityStatus = () => statusWarningsReset();
        // Onboarding wizard: destructured into same-named bindings so the
        // setupEventListeners wiring + handleEvent calls keep working unchanged.
        // socket is read live via the getter; showCopyModal is a hoisted
        // function declaration; setPodBanner comes from createStatusBanners above.
        const {
            openSettingsToPod, obPodMode, showOnboarding, obGoto, obStep2,
            finishOnboarding, obSkipPod, obSelectProvider, obPodTestConnection,
            obPodSignIn, copyObInviteUrl, obStep4Create, obStep4Join, obBack,
        } = createOnboarding({
            getSocket: () => socket, setPodBanner, showToast, showCopyModal, showConfirm,
        });
        // DM edits, reactions and files to a keyed peer are sealed with the
        // ratchet like message text (e2e-secondary.js, docs/E2E_ENCRYPTION.md).
        const secondary = createSecondaryCrypto({
            encrypt: ratchetEncrypt, decrypt: ratchetDecrypt, isKeyed: isE2EEnabled,
            isSelf: (id) => !!id && (id === selfWebId || id === clientDid || id === accountDid),
            tokens: createReactionTokens({ storage: localStorage, key: () => e2eScopedKey('proxion_e2e_react_tokens') }),
        });
        const _onSealFailed = () => showToast(t('e2e.secondarySendFailed'), 'error');
        // Edits, deletes, pins and reactions made offline wait in the connection
        // queue (connection.js) instead of going into a closed socket.
        const _sendOrQueue = (p) => socketSendOrQueue(p);
        // Reactions / emoji picker: destructured into same-named bindings.
        // messageReactions stays host-owned (the message loader populates it);
        // it is injected by reference and mutated in place, never reassigned.
        const { handleReactionEvent, renderReactions, togglePicker, addEmoji, removeReaction, votePoll, reset: resetReactions, closePicker: closeReactionPicker } =
            createReactions({
                getSocket: () => socket, getActiveView: () => activeView,
                getSelfWebId: () => selfWebId, getMessageReactions: () => messageReactions,
                // R60A: ":name:" reaction keys resolve via the room's custom emoji
                getRoomEmojiMap: () => (activeView && activeView.type !== 'dm' && activeView.type !== 'local_dm')
                    ? getRoomEmoji(activeView.id) : {},
                // R101: the reacted-to message's timestamp, to build its pod IRI
                // for the schema:LikeAction interop mirror.
                getMessageTs: (mid) => messageMap[mid]?.timestamp || null,
                // R106: a joined room lives on the owner's pod; this returns its
                // { container } so the reaction mirror targets the right pod.
                getRemoteRoom: (id) => _remoteRooms[id],
                resolveName: (w) => resolvePeerName(w),
                sealReaction: (view, mid, emoji, options) => secondary.sealReaction(view, mid, emoji, options),
                wireEmoji: (mid, emoji) => secondary.reactionWireEmoji(mid, emoji),
                onSealFailed: _onSealFailed,
                canReact: () => _conversationSupports('reactions'),
                canVotePoll: () => _conversationSupports('polls'),
                saveVote: (view, id, choice, expected) => _isPodRoomView(view) ? _savePodVote(view, id, choice, expected) : null,
                getPollState: id => messageMap[id],
                onVoteFailed: result => showToast(t(result?.reason === 'poll_changed' ? 'poll.changedRetry' : 'poll.voteFailed')),
                getSessionId: () => JSON.stringify([_webRoomSessionId(), _outgoingScope(), _outgoingGeneration()]),
                getViewRevision: () => _referenceViewRevision,
                saveReaction: (view, mid, emoji, add) => mid?.startsWith('native:') ? _nativeReactions.save(view, mid, emoji, add) : _isPodRoomView(view)
                    ? _changePodRoomMessage(view, mid, { kind: add ? 'react' : 'unreact', content: emoji }) : null,
                getPodReactions: mid => _isPodRoomView(activeView) ? (messageMap[mid]?.reactions ?? null) : null,
                onSaveFailed: () => showToast(t('reaction.saveFailed')),
                onUnavailable: () => showToast(t('error.transportUnsupported')),
                send: _sendOrQueue,
            });
        _resetReactions = resetReactions;
        _closeReactionPicker = closeReactionPicker;
        // Standalone modals (forward / schedule / integrations / search results).
        const {
            openForwardModal, openSchedulePicker, openIntegrationsPanel, renderSearchResults,
            onSearchInput, closeSearch, isSearchOpen,
        } = createModals({
                getSocket: () => socket, getActiveView: () => activeView,
                sendCmd, showToast,
                getMessageContent: (id) => {
                    const m = messageMap[id];
                    return m && !isUndecryptable(m.content) && !isSealedCopy(m) ? (m.content || '') : '';
                },
                openSearchResult: (threadId, msgId, reference) => _openSearchResult(threadId, msgId, reference),
                localSearch: (query, current) => _searchWithLocalDms({ query, results: [], local_scope: true }, current),
                getScope: () => _referenceScope(),
                canForwardInto: id => !_isSealedNativeRoom(id),
                canForward: id => typeof id === 'string' && id.startsWith('stream:') ? !!_forwardSource(id, activeView) : _canForwardMessage(messageMap[id]),
                prepareForward: id => _forwarding.begin(id),
                getMediaForwardTargets: () => Object.entries(localDmPeers)
                    .filter(([id, peer]) => isDmPeerWebId(peer.peer_webid) && !blocks.isBlocked(peer.peer_webid) && !hiddenDms.has(id))
                    .map(([id, peer]) => ({ id, peerWebId: peer.peer_webid, name: peer.display_name || dmFallbackName(peer.peer_webid) })),
                forwardMedia: (id, destination, current) => _forwardPrivateMedia(id, destination, current),
            });
        const scheduledComposer = createScheduledComposer({
            send: (command) => sendCmd('schedule_message', command),
            getScope: () => JSON.stringify([_outgoingScope(), _outgoingGeneration()]),
            getSocket: () => socket,
            getDraft: () => document.getElementById('message-input')?.value || '',
            getThreadId: () => activeView?.id,
            clearDraft: () => { document.getElementById('message-input').value = ''; },
            onPending: (pending) => {
                const button = document.getElementById('schedule-confirm-btn');
                if (pending) setButtonBusy(button, t('schedule.saving'));
                else clearButtonBusy(button);
            },
            onFailure: (reason) => showToast(t(reason === 'unconfirmed' ? 'schedule.unconfirmed' : 'schedule.offline'), 'error'),
            onConfirmed: (command) => {
                if (activeView?.id === command.thread_id) document.getElementById('schedule-picker').style.display = 'none';
            },
        });
        // Pinned messages: destructured into same-named bindings.
        const pinActions = createPins({
            getSocket: () => socket, getActiveView: () => activeView, getMessages: () => allMessages,
            revealMessage: id => rendering.revealMessage(id), send: _sendOrQueue,
            navigateReference: reference => _referenceNavigation.navigate(reference),
            getSessionId: () => _webRoomSessionId(),
            canRead: () => _conversationSupports('pins'),
            canManage: view => _conversationSupports('pins') && (!_isPodRoomView(view) || roomCreatorOf.has(view.id)),
            readPins: view => _isPodRoomView(view) ? _readPodPins(view) : null,
            readExtraPins: view => _nativeEditContext(view) ? _readNativePins(view) : null,
            savePin: (view, id, add, pin) => id?.startsWith('native:') ? _nativeActions.save(view, id, add ? 'pin' : 'unpin') : _isPodRoomView(view) ? _savePodPin(view, id, add, pin) : null,
            resolvePin: (view, pin) => pin.message_id?.startsWith('native:') ? _revealNativePin(view, pin) : _isPodRoomView(view) ? _revealPodPin(view, pin) : null,
            watchPins: (view, callback) => crossRooms?.isPodRoom(view.id) ? crossRooms.watchPins(view.id, callback)
                : watchResource((_remoteRooms[view.id]?.container || chatRootUrl(podStorageRoot(), view.id)) + 'pins.json', callback),
            onUnavailable: () => showToast(t('error.transportUnsupported')),
            onSaveFailed: result => showToast(t(result?.reason === 'pin_limit' ? 'pin.limit' : result?.reason === 'conflict' ? 'pin.conflict' : 'pin.saveFailed')),
            onSaved: add => showToast(t(add ? 'pin.pinned' : 'pin.unpinned')),
        });
        const { pinMsg, showPinPanel, renderPins, unpinMsg, jumpToMsg, closePinPanel } = pinActions;
        // Profile / presence: userPresence and messageMap stay host-owned (the
        // dispatch and renderer also touch them) and are injected by reference.
        const {
            handlePresenceUpdate, updatePresence, showProfileCard, profileCardOpenDM,
            hideProfileCard, showContactProfile, closeContactProfile, reset: resetProfile, state: profileState, updateFriendAction, profileCardAddFriend,
        } = createProfile({
            getSocket: () => socket, showToast,
            getScope: () => JSON.stringify([_outgoingScope(), _outgoingGeneration(), gatewayHttpBase()]),
            getUserPresence: () => userPresence, getMessageMap: () => messageMap,
            isBlocked: (webid) => blocks.isBlocked(webid),
            isSelf: (webid) => !!webid && (webid === selfWebId || webid === clientDid),
            isContact: (webid) => !!peerDidToCertId[webid],
            isSavedContact: (webid) => !!peerDidToCertId[webid] || (transport.mode === 'web' && !!localDmPeers[webid]),
            // createView runs later; this is only called from a click.
            openContactByDid: (did) => openContactByDid(did),
            openDirectMessage: (webid) => _openDirectMessage(webid),
            addFriend: (webid) => _openAddFriend(webid),
            getFriendship: webid => transport.mode === 'web' ? _browserFriends?.stateFor(webid) || { state: 'loading' } : null,
        });
        _resetProfile = resetProfile;
        // R66: optimistic-send failure tracking (mark unconfirmed messages failed + retry).
        // Browser build: the pod session and network state (podhealth.js), set
        // once the pod socket is installed. Null in gateway mode.
        let _podHealth = null;
        const _podStorage = createPodStorage({
            getContext: () => {
                const storageIdentity = _inventoryIdentity();
                return storageIdentity ? { ...storageIdentity, session: _webRoomSessionId() } : null;
            },
            store: (() => { try { return localStorage; } catch { return null; } })(),
            onChange: rows => {
                const banner = document.getElementById('pod-storage-banner');
                if (banner) banner.classList.toggle('visible', !!rows.length);
                const text = document.getElementById('pod-storage-text');
                if (text && rows.length) text.textContent = t(rows[0].own ? 'storage.refusedOwn' : 'storage.refusedOther', { destination: rows[0].destination });
            },
        });
        const _storageRetry = () => { _podStorage.retry(); if (transport.mode === 'web') _webResume(); };
        document.getElementById('pod-storage-retry')?.addEventListener('click', _storageRetry);
        document.getElementById('pod-storage-settings')?.addEventListener('click', () => {
            document.getElementById('settings-btn').click();
            document.querySelector('[data-settings-target="settings-sec-pod"]')?.click();
            _podCapacity?.refresh();
        });
        let _browserFriends = null, _browserFriendsUi = null;
        // Browser build: our own DMs not yet confirmed delivered, by message id,
        // from this session's sends and the cached records a reload restores.
        const _undeliveredDms = new Map();
        const sendStatus = createSendStatus({
            getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]),
            isUncertain: id => _dmOutbox.has(id),
            isOnline: () => (_podHealth ? _podHealth.state() === 'ok'
                : !!socket && socket.readyState === WebSocket.OPEN),
            onRetry: () => { _podStorage.retry(); return _podHealth ? _podHealth.probe() : probeConnection(); },
            // Keep an undelivered DM flagged on its cached record so a reload
            // still shows it, and retries it.
            onState: (id, st) => {
                if (transport.mode !== 'web' || !_undeliveredDms.has(id)) return;
                if (!st) _undeliveredDms.delete(id);
                dmHistorySetDelivery(id, st).catch(() => {});
            },
            resendFor: (id) => {
                if (_dmOutbox.has(id)) return () => _dmOutbox.send(id);
                const rec = _undeliveredDms.get(id);
                return rec ? () => _resendStoredDm(rec) : null;
            },
            // In the browser build the pod write is the delivery itself.
            podNoteText: () => t(transport.mode === 'web' ? 'send.notSent' : 'send.notSavedToPod'),
            beforePodRetry: () => _podStorage.retry(),
            onPodRetry: () => flushPodQueue(),
        });
        _resetSendStatus = () => sendStatus.isUndelivered('');
        const _dmMediaStore = createDmMediaStore();
        const _mediaCleanup = new Map();
        const _outgoingGeneration = () => JSON.stringify([authContext().epoch, crossMode?.generation() || 0]);
        const _outgoingScope = () => JSON.stringify(['outgoing', selfWebId || clientDid, clientDid, e2eScopedKey('')]);
        function _nativeHistoryMessage(message, peer) {
            const ref = nativeMessageRef(message, { threadId: message.thread_id, selfWebId, peerWebId: peer });
            return ref ? { ...message, native_ref: ref } : message;
        }
        const _nativeMedia = createNativeMedia({ secondary, historyEnabled: dmHistoryEnabled,
            e2e: { ratchetDecrypt, finishDmReceive, pendingDmReceives, releaseDmSendHold, finishDmSend },
            receipts: _dmReceipts, getScope: _outgoingScope, getGeneration: _outgoingGeneration,
            isActive: () => !!clientDid && !accountDid && tabLock.isLeader() && transport.mode !== 'web',
            getPeerPub: cachedPeerPub, getOwnPub: myX25519PubB64u, send: command => sendCmd(command.cmd, command),
            persistFile: (message, blob, current) => dmHistoryEnabled() ? dmHistorySaveFile(_nativeHistoryMessage(message, message.from_webid), blob, { current }) : false,
            isPersistedFile: async (message, meta, current) => {
                if (!current()) return false;
                const context = _nativeEditContext({ id: message.thread_id, type: 'dm', peerWebid: message.from_webid });
                if (context && await _isNativeDeleted(message.message_id, context, current)) return current();
                const saved = await dmHistoryGet(message.message_id);
                return current() && saved?.from_webid === message.from_webid && saved.file?.size === meta.size
                    && typeof saved.file.data_b64 === 'string' && !saved.file.unavailable;
            },
            persistMessage: (message, current) => dmHistoryEnabled() ? dmHistorySave(_nativeHistoryMessage(message, message.from_webid), { requireFile: true, current }) : false,
            handleEvent: _presentNativeFile,
            toMessage: event => ({ type: 'message', source: 'local_dm', local: true,
                message_id: 'native:' + event.from_webid + ':' + event.message_id,
                from_webid: event.from_webid, from_display_name: event.from_display_name,
                thread_id: peerDidToCertId[event.from_webid] || event.thread_id,
                timestamp: event.timestamp }),
            persistOwnMessage: async (row, current) => {
                if (!dmHistoryEnabled() || !current()) return false;
                const bytes = new Uint8Array(await row.blob.arrayBuffer());
                if (!current()) return false;
                const message = _nativeHistoryMessage({ type: 'message', source: 'local_dm', local: true, own: true, e2e: false,
                    message_id: 'native:' + selfWebId + ':' + row.id, thread_id: row.view.id,
                    from_webid: selfWebId, timestamp: row.timestamp, content: '📎 ' + row.metadata.name,
                    file: { filename: row.metadata.name, mime_type: row.metadata.mime, size: bytes.length,
                        data_b64: _u8ToB64(bytes), spoiler: row.metadata.spoiler,
                        ...(row.metadata.width ? { width: row.metadata.width, height: row.metadata.height } : {}) },
                    _persistDm: true, _dmHistoryManaged: true }, row.peer);
                const saved = row.blob.size + FILE_TAG_BYTES > 65536
                    ? await dmHistorySaveFile(message, row.blob, { current })
                    : await dmHistorySave(message, { requireFile: true, current });
                if (saved === false || !current()) return false;
                await _presentNativeFile(message); return true;
            },
        });
        function _nativeEditContext(view) {
            if (!view || !['dm', 'local_dm'].includes(view.type)) return null;
            const peer = view.peerWebid || view.peerDid || localDmPeers[view.id]?.peer_webid
                || Object.keys(peerDidToCertId).find(did => peerDidToCertId[did] === view.id);
            if (!String(peer || '').startsWith('did:key:') || !String(selfWebId || '').startsWith('did:key:') || selfWebId === peer) return null;
            return { threadId: view.id, selfWebId, peerWebId: peer };
        }
        async function _loadNativeReplyParent(id, child = null) {
            const view = activeView && { ...activeView }, context = _nativeEditContext(view);
            if (!context || !id?.startsWith('native:')) return null;
            const scope = _outgoingScope(), generation = _outgoingGeneration();
            const current = () => scope === _outgoingScope() && generation === _outgoingGeneration()
                && activeView?.id === view.id && activeView?.type === view.type;
            if (child?.native_reply_ref && nativeMessageIdForRef(child.native_reply_ref,
                { ...context, actorWebId: child.native_reply_actor }) !== id) return null;
            const parent = await dmHistoryGet(id);
            return current() && nativeMessageRef(parent, context) && !await _isNativeDeleted(id, context, current) && current() ? { ...parent, local: true } : null;
        }
        function _jumpReply(id) {
            if (!activeView) return false;
            const parent = messageMap[id];
            return _referenceNavigation.navigate({ thread_id: activeView.id, thread_type: activeView.type, message_id: id,
                timestamp: parent?.pod_ts || parent?.timestamp, reference_target: parent?.iri });
        }
        const _nativeEdits = createNativeEdits({
            e2e: { ratchetEncrypt, ratchetDecrypt, finishDmReceive, pendingDmReceives, releaseDmSendHold, finishDmSend,
                saveDmSendJob, listDmSendJobs, removeDmSendJob },
            receipts: _dmReceipts, getScope: _outgoingScope, getGeneration: _outgoingGeneration,
            isActive: () => !!clientDid && !accountDid && tabLock.isLeader() && transport.mode !== 'web' && dmHistoryEnabled(),
            send: command => sendCmd(command.cmd, command), contextForView: _nativeEditContext,
            contextForPeer: actor => {
                const id = peerDidToCertId[actor] || Object.keys(localDmPeers).find(key => localDmPeers[key]?.peer_webid === actor);
                return id ? { threadId: id, selfWebId, peerWebId: actor, actorWebId: actor } : null;
            },
            getPeerPub: cachedPeerPub, getOwnPub: myX25519PubB64u, getMessage: dmHistoryGet,
            isDeleted: _isNativeDeleted,
            applyEdit: dmHistoryApplyNativeEdit,
            onApplied: async (id, current) => {
                const record = await dmHistoryGet(id);
                if (!current() || !record) return;
                if (messageMap[id]) Object.assign(messageMap[id], { native_ref: record.native_ref, native_edit_seq: record.native_edit_seq,
                    native_edit_action: record.native_edit_action, native_edit_parent: record.native_edit_parent, edits: record.edits });
                handleMessageEdited({ message_id: id, new_content: record.content, edited_at: record.edited_at });
                _syncPreviewAfterChange(id, record.content);
            },
            onError: error => console.warn('[native-edit] recovery pending:', error),
        });
        async function _isNativeDeleted(id, context, current = () => true) {
            const rows = await dmHistoryNativeState(context, { current });
            return !!rows && rows.some(row => row.message_id === id && (row.deletedLocal || row.deletedEveryone));
        }
        function _removeNativeRows(rows, context) {
            if (activeView?.id !== context.threadId || _nativeEditContext(activeView)?.peerWebId !== context.peerWebId) return;
            for (const row of rows) if (row.deletedLocal || row.deletedEveryone) {
                if (messageMap[row.message_id]?.thread_id && messageMap[row.message_id].thread_id !== context.threadId) continue;
                rendering.removeMessage(row.message_id);
                allMessages = allMessages.filter(message => message.message_id !== row.message_id);
                delete messageReactions[row.message_id];
            }
        }
        async function _presentNativeState(context, callerCurrent = () => true) {
            const scope = _outgoingScope(), generation = _outgoingGeneration();
            const current = () => callerCurrent() && scope === _outgoingScope() && generation === _outgoingGeneration();
            const rows = await dmHistoryNativeState(context, { current });
            if (!rows || !current()) return;
            _removeNativeRows(rows, context);
            if (activeView?.id === context.threadId) pinActions.refresh();
        }
        async function _applyNativeAction(body, context, current) {
            if (await dmHistoryApplyNativeAction(body, context, { current }) !== true) return false;
            try { await _presentNativeState(context, current); } catch (_) {}
            return current();
        }
        async function _presentNativeFile(message) {
            const context = _nativeEditContext({ id: message.thread_id, type: 'dm',
                ...(message.from_webid !== selfWebId ? { peerWebid: message.from_webid } : {}) });
            const scope = _outgoingScope(), generation = _outgoingGeneration();
            const current = () => scope === _outgoingScope() && generation === _outgoingGeneration();
            if (!context) return false;
            const rows = await dmHistoryNativeState(context, { current });
            if (!rows || !current()) return false;
            if (rows.some(row => row.message_id === message.message_id && (row.deletedLocal || row.deletedEveryone))) {
                _removeNativeRows(rows, context); return true;
            }
            handleEvent(message); return true;
        }
        async function _readNativePins(view) {
            const context = _nativeEditContext(view), scope = _outgoingScope(), generation = _outgoingGeneration();
            const current = () => scope === _outgoingScope() && generation === _outgoingGeneration()
                && activeView?.id === view.id && activeView?.type === view.type;
            if (!context || !current()) return { ok: false };
            const rows = await dmHistoryNativeState(context, { current });
            if (!rows || !current()) return { ok: false };
            const pins = [];
            for (const row of rows) if (row.pin?.active && !row.deletedLocal && !row.deletedEveryone) {
                const original = await dmHistoryGet(row.message_id, { hydrate: false });
                if (!current()) return { ok: false };
                const valid = nativeMessageRef(original, context);
                pins.push({ message_id: row.message_id, native_pin: true, pinned_by: row.pin.actor,
                    content: valid ? original.file.filename || original.content : t('file.unavailable'),
                    ...(valid ? { message: { from_webid: original.from_webid, from_display_name: original.from_display_name } } : {}) });
            }
            return { ok: true, pins };
        }
        async function _revealNativePin(view, pin) {
            const scope = _outgoingScope(), generation = _outgoingGeneration();
            const current = () => scope === _outgoingScope() && generation === _outgoingGeneration()
                && activeView?.id === view.id && activeView?.type === view.type;
            if (!current()) return null;
            const original = await _loadNativeReplyParent(pin.message_id);
            if (!current()) return null;
            if (!original || original.deleted || original.file?.unavailable || typeof original.file?.data_b64 !== 'string') {
                showToast(t('file.unavailable')); return null;
            }
            messageMap[original.message_id] = original;
            if (!allMessages.some(row => row.message_id === original.message_id)) {
                allMessages.push(original); allMessages.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
            }
            return rendering.revealMessage(original.message_id);
        }
        const _nativeReactionStore = createNativeReactionStore({ getScope: _outgoingScope, enabled: dmHistoryEnabled });
        async function _hydrateNativeReactions(context, callerCurrent = () => true) {
            const scope = _outgoingScope(), generation = _outgoingGeneration();
            const current = () => callerCurrent() && scope === _outgoingScope() && generation === _outgoingGeneration()
                && activeView?.id === context.threadId && _nativeEditContext(activeView)?.peerWebId === context.peerWebId;
            if (!current()) return;
            const rows = await _nativeReactionStore.rows({ ...context, actorWebId: selfWebId }, current);
            if (!rows || !current()) return;
            const grouped = {};
            for (const row of rows) if (row.op === 'add' && nativeMessageRef(messageMap[row.target], context)) {
                ((grouped[row.target] ||= {})[row.emoji] ||= []).push(row.actorWebId);
            }
            for (const msg of allMessages) if (nativeMessageRef(msg, context)) {
                messageReactions[msg.message_id] = grouped[msg.message_id] || {};
                renderReactions(msg.message_id);
            }
        }
        async function _applyNativeReaction(body, context, current) {
            if (await _nativeReactionStore.apply(body, context, current) !== true) return false;
            // A transient render failure does not undo durable control storage.
            try { await _hydrateNativeReactions(context, current); } catch (_) {}
            return current();
        }
        const _nativeRefs = createNativeReferences({
            getScope: _outgoingScope, getGeneration: _outgoingGeneration,
            isActive: () => !!clientDid && tabLock.isLeader() && transport.mode !== 'web' && socket?.readyState === WebSocket.OPEN,
            historyEnabled: dmHistoryEnabled, send: command => sendCmd(command.cmd, command),
            acceptReaction: _applyNativeReaction, acceptAction: _applyNativeAction,
            getPeerPub: cachedPeerPub, getOwnPub: myX25519PubB64u, getMessage: dmHistoryGet, contextForView: _nativeEditContext,
            contextForMessage: message => {
                const actor = message.from_webid, peer = actor === selfWebId ? message._nativeThreadPeer : actor;
                const context = _nativeEditContext({ id: message.thread_id, type: 'dm', peerWebid: peer });
                return context ? { ...context, actorWebId: actor } : null;
            },
        });
        const _dmOutbox = createDmOutbox({
            e2e: { ratchetEncrypt, finishDmSend, releaseDmSendHold, saveDmSendJob, listDmSendJobs, removeDmSendJob, hasPendingDmSend },
            // Pod-delivered DMs carry the full post-quantum fields: every web DM,
            // and a desktop DM to a WebID contact routed through the pod bridge.
            // Gateway-routed DMs take the ratchet step once the user's gateway
            // forwards the fields; native references keep their fixed shape.
            pqHandshake: job => {
                if (transport.mode === 'web' || (job?.route?.cmd === 'local_dm'
                    && isDmPeerWebId(job.route.target_webid) && !!crossMode?.isReady())) return true;
                return _pqDmFields && job?.wireText === undefined ? 'steps' : false;
            },
            getScope: _outgoingScope, getGeneration: _outgoingGeneration, isActive: () => !!clientDid && tabLock.isLeader(),
            nativeReferencesReady: job => job?.nativeControl === 'action' ? _nativeRefs.actionsAvailable() : _nativeRefs.available(),
            send: (frame, job) => {
                const actor = job.podActor || job.media?.actor;
                const bound = transport.mode !== 'web' && isDmPeerWebId(job.peer) && actor;
                return socketSendOrQueue(bound ? { ...frame, expected_pod_webid: actor } : frame);
            },
            canSend: job => transport.mode === 'web' ? !!solidSession.info.isLoggedIn && navigator.onLine !== false
                : job.route.cmd === 'local_dm' && isDmPeerWebId(job.route.target_webid)
                    ? !!crossMode?.isReady() : !!socket && socket.readyState === WebSocket.OPEN,
            planStatus: job => _frozenDmPlanStatus(job),
            onCancelled: id => { _undeliveredDms.delete(id); sendStatus.forget(id); deleteForMeLocal(id); },
            persistMessage: (record, current = () => true) => record.native_action
                ? _applyNativeAction(record.native_action, record.native_action_context, current)
                : record.native_reaction
                ? _applyNativeReaction(record.native_reaction, record.native_reaction_context, current)
                : dmHistorySave(record, { delivery: 'pending', outbox: true, current }),
            clearDelivery: id => dmHistorySetDelivery(id, null),
            onPending: job => {
                if (job.nativeControl) return;
                if (job.media) { _dmMedia?.refresh(); return; }
                _undeliveredDms.set(job.id, { ...job.record, outbox_id: job.id });
                sendStatus.track(job.id, () => _dmOutbox.send(job.id));
                renderMessage({ ...job.record, local: true }, { live: false });
            },
            onConfirmed: (id, job) => {
                if (job?.nativeControl) return;
                _undeliveredDms.delete(id); sendStatus.confirm(id, { known: true });
                if (job?.media) { _dmMedia?.refresh(); if (!job.mediaReleased) _releaseCompletedMedia(job); }
            },
        });
        async function _queueNativeControl(encoded, context, current, kind) {
            const view = activeView && { ...activeView };
            if (!current() || view?.id !== context.threadId) return null;
            const peer = context.peerWebId, actor = context.selfWebId;
            const peers = [{ device_id: encoded.primaryDeviceId, pub_b64u: encoded.peerPub },
                ...identity.devicesForPeer(peer).filter(dev => dev.device_id && dev.pub_b64u && dev.device_id !== encoded.primaryDeviceId)];
            const own = (await _ownDevicesForSend(peer)).filter(dev => dev.device_id && dev.pub_b64u);
            if (!current()) return null;
            const entries = peers.map(dev => ({ peerId: peer + '#' + dev.device_id, account: peer, device: dev.device_id, pub: dev.pub_b64u }));
            for (const dev of own) entries.push({ peerId: actor + '#' + dev.device_id, account: actor, device: dev.device_id, pub: dev.pub_b64u });
            return _dmOutbox.queue({ id: encoded.body.mid, actor, peer, device: clientDid, pub: myX25519PubB64u(),
                nativeControl: kind, wireText: encoded.plaintext, mode: 'fanout', entries,
                route: view.type === 'local_dm' ? { cmd: 'local_dm', target_webid: peer } : { cmd: 'send_dm', cert_id: context.threadId },
                record: { message_id: encoded.body.mid, thread_id: context.threadId, from_webid: actor, content: '',
                    timestamp: new Date().toISOString(), [kind === 'action' ? 'native_action' : 'native_reaction']: encoded.body,
                    [kind === 'action' ? 'native_action_context' : 'native_reaction_context']: context } });
        }
        const _nativeReactions = createNativeReactions({
            store: _nativeReactionStore, references: _nativeRefs, getScope: _outgoingScope, getGeneration: _outgoingGeneration,
            isActive: () => !accountDid && _nativeRefs.available(), contextForView: _nativeEditContext,
            getMessage: dmHistoryGet, listJobs: listDmSendJobs, transmit: id => _dmOutbox.send(id), onApplied: _hydrateNativeReactions,
            queue: (encoded, context, current) => _queueNativeControl(encoded, context, current, 'reaction'),
        });
        const _nativeActions = createNativeActions({ getScope: _outgoingScope, getGeneration: _outgoingGeneration,
            isActive: () => _nativeRefs.actionsAvailable(), contextForView: _nativeEditContext,
            getMessage: dmHistoryGet, listJobs: listDmSendJobs, readState: dmHistoryNativeState, apply: dmHistoryApplyNativeAction,
            references: _nativeRefs, transmit: id => _dmOutbox.send(id), onApplied: _presentNativeState,
            queue: (encoded, context, current) => _queueNativeControl(encoded, context, current, 'action') });
        function _releaseCompletedMedia(job) {
            if (_mediaCleanup.has(job.id)) return;
            const scope = _outgoingScope(), epoch = authContext().epoch, bridgeEpoch = crossMode?.generation() || 0;
            const current = () => scope === _outgoingScope() && epoch === authContext().epoch
                && bridgeEpoch === (crossMode?.generation() || 0) && tabLock.isLeader()
                && job.media.actor === (transport.mode === 'web' ? selfWebId : crossMode?.state().webid);
            const run = (async () => {
                // Removing a journalled draft follows durable acceptance and
                // history completion. A crash in the final release gap is safe.
                const exists = await _dmMediaStore.has(job.media.draftKey);
                if (current() && !exists) await _dmOutbox.releaseMedia(job.id);
            })().catch(error => console.warn('[dm-media] completion cleanup pending:', error));
            _mediaCleanup.set(job.id, run);
            run.finally(() => { if (_mediaCleanup.get(job.id) === run) _mediaCleanup.delete(job.id); });
        }
        const _rosterRequested = new Map();
        function _bridgeActorForSend(peer) {
            if (transport.mode === 'web' || !isDmPeerWebId(peer)) return null;
            let actor = crossMode?.state().webid || _boundBridgeWebId;
            if (!actor) { try { actor = localStorage.getItem('proxion_bridge_actor::' + clientDid); } catch { /* unavailable */ } }
            if (!actor || !isDmPeerWebId(actor)) { const error = Error('Connect the originating pod account'); error.name = 'BridgeActorUnavailable'; throw error; }
            return actor;
        }
        function _frozenDmPlanStatus(job) {
            const bridgeText = !job.media && transport.mode !== 'web' && isDmPeerWebId(job.peer);
            if (bridgeText && !job.podActor) return 'actor_unknown';
            const expectedActor = job.media?.actor || job.podActor;
            if (expectedActor) {
                const actor = transport.mode === 'web' ? selfWebId : crossMode?.state().webid;
                if (!actor) return 'waiting';
                if (actor !== expectedActor) return 'account';
            }
            for (const entry of job.entries) {
                if (entry.primary) {
                    const pub = cachedPeerPub(entry.peerId);
                    if (entry.pub && pub && entry.pub !== pub) return 'changed';
                } else {
                    const roster = _peerDeviceKeys[entry.account];
                    if (socket?.readyState === WebSocket.OPEN && Date.now() - (_rosterRequested.get(entry.account) || 0) > 5000) {
                        _rosterRequested.set(entry.account, Date.now());
                        socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: entry.account }));
                    }
                    if (!roster) return 'waiting';
                    if (!roster.some(device => device.device_id === entry.device && device.pub_b64u === entry.pub)) return 'changed';
                }
            }
            return 'ready';
        }
        const _pendingSendsUi = createDmOutboxUi({ outbox: {
            inspect: async () => [...await _dmOutbox.inspect(), ...await _nativeMedia.inspect(), ...await _nativeEdits.inspect()],
            send: id => id.startsWith('native-edit:') ? _nativeEdits.sender.retry(id.slice(12))
                : id.startsWith('native-in:') ? _nativeMedia.recover()
                : id.startsWith('native:') ? _nativeMedia.sender.retry(id.slice(7)) : _dmOutbox.send(id),
            decline: id => _nativeMedia.decline(id),
            cancel: id => id.startsWith('native:') ? _nativeMedia.cancel(id.slice(7)) : _dmOutbox.cancel(id),
        },
            getScope: () => JSON.stringify([_outgoingScope(), authContext().epoch, crossMode?.generation() || 0]),
            getAccountScope: () => JSON.stringify([_outgoingScope(), authContext().epoch, _boundBridgeWebId || '']),
            isActive: () => tabLock.isLeader() && (!boundWebId() || authContext().authenticated),
            getName: id => resolvePeerName(id) || id,
            subscribe: callback => _nativeMedia.subscribe(callback),
            isVisible: () => document.getElementById('settings-modal')?.style.display === 'flex',
            observeVisibility: callback => {
                const observer = new MutationObserver(callback);
                observer.observe(document.getElementById('settings-modal'), { attributes: true, attributeFilter: ['style', 'hidden'] });
                return () => observer.disconnect();
            },
            reviewHistory: () => { _settingsNav.showSection('settings-sec-privacy'); document.getElementById('settings-dm-history-toggle')?.focus(); },
            getLegacy: () => [..._undeliveredDms.values()].filter(record => !record.outbox_id && record.from_webid === selfWebId),
            reviewLegacy: id => _resendStoredDm(_undeliveredDms.get(id)),
            reviewUnknown: id => { const record = _dmOutbox.record(id); if (record) _resendStoredDm(record, 'outbox.actorReviewConfirm'); },
            reviewMedia: id => { const record = _dmOutbox.record(id); if (record) { _closeSettings(); _navigateToThread(record.thread_id); _dmMedia?.refresh(); } },
        });
        window.addEventListener('pagehide', () => { _pendingSendsUi.reset(); _resetTransientOperations(); });
        for (const event of ['login', 'logout', 'sessionExpired', 'sessionRestore']) {
            solidSession.events?.on(event, () => { _pendingSendsUi.reset(); _resetForwardPanel(); _resetTransientOperations(); });
        }
        function _confirmDmSend(id, evidence) {
            if (!_dmOutbox.has(id)) {
                if (evidence?.kind === 'native-ref') return; // A typed proof must match a restored frozen plan.
                if (evidence?.kind === 'fanout' && !evidence.delivered?.some(row => row.to_webid !== selfWebId && row.to_webid !== clientDid)) return;
                sendStatus.confirm(id); return;
            }
            _dmOutbox.confirm(id, evidence).catch(err => console.warn('[dm-outbox] confirmation pending:', err));
        }
        // R65: user blocking (the gateway enforces; this is the client feature).
        const blocks = createBlocks({
            getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]),
            getSocket: () => socket, showToast,
            onAfterChange: () => { blocks.renderBlockedList(); },
        });
        _resetBlocks = () => { blocks.isBlocked(''); blocks.renderBlockedList(); };
        // A contact seen at a new, unproven gateway address: approve or reject
        // the move on their DM (the gateway keeps the old route until then).
        const gatewayChanges = createGatewayChanges({
            getSocket: () => socket, getScope: () => _referenceScope(), showConfirm, showToast,
            getActivePeer: () => (activeView && (activeView.type === "dm" || activeView.type === "local_dm"))
                ? (activeView.peerWebid || activeView.peerDid || null) : null,
        });
        _resetGatewayReviews = () => gatewayChanges.reset();
        // Solid conversations: cross-app shared chats (SolidOS / POD-CHAT). A
        // distinct plaintext mode, separate from E2E DMs and gateway rooms.
        const solidChat = createSolidChat({ showToast });
        const solidChatUI = createSolidChatUI({
            model: solidChat, showToast, t,
            getMyWebId: () => (solidSession.info.isLoggedIn && solidSession.info.webId) || '',
        });
        // Assigned by setupSolidChatUI; called from onPodLoggedIn to begin watching
        // the Solid inbox for live chat invitations (PLAN_ROUND_76).
        let startSolidInboxWatch = () => {};
        // R77: closed-app push. We point CSS's WebhookChannel2023 at the gateway so an
        // invite raises a notification with no tab open. Set once we know the inbox URL;
        // the gateway's token arrives async as an `inbox_webhook` event.
        let _inboxWebhookUrl = null;
        let _inboxWebhookSubscribed = false;
        let _gatewayInboxGranted = false;   // grant the gateway inbox-read once per session
        setupSolidChatUI(solidChat, solidChatUI);
        function _deriveConvTitle(url) {
            try {
                const parts = new URL(url).pathname.split('/').filter(Boolean);
                return parts[parts.length - 1] || new URL(url).host;
            } catch { return 'Conversation'; }
        }
        function setupSolidChatUI(model, ui) {
            const $ = (id) => document.getElementById(id);
            const panel = $('solidchat-panel');
            const feed = $('solidchat-feed');
            const dialog = $('solidchat-dialog');
            let currentId = null;
            let inboxEnsured = false;   // create/advertise our inbox once, lazily
            let inboxWatchStop = null;  // live inbox watch; started once at pod-login
            let unreadInvites = 0;

            const renderList = () => { const l = $('solidchat-list'); if (l) ui.renderList(l, openConversation); };
            const renderInvites = () => ui.renderInvitations($('solidchat-invites-list'), (conv) => {
                showDialog(false); renderList(); openConversation(conv.id);
            });
            function setInviteBadge(n) {
                const b = $('solidchat-invite-badge');
                if (!b) return;
                if (n > 0) { b.textContent = String(n); b.hidden = false; b.setAttribute('aria-label', t('solidchat.pendingInvites', { count: n })); }
                else { b.textContent = ''; b.hidden = true; b.removeAttribute('aria-label'); }
            }
            // Begin watching the inbox for live invitations. Idempotent: the first
            // call wins, later ones are no-ops (survives reconnect firing onPodLoggedIn).
            startSolidInboxWatch = () => {
                if (inboxWatchStop) return;
                inboxWatchStop = model.watchInbox((fresh) => {
                    if (dialog && dialog.style.display !== 'none') {
                        renderInvites();   // dialog open: refresh in place, no badge
                    } else {
                        unreadInvites += fresh.length;
                        setInviteBadge(unreadInvites);
                        showToast(fresh.length === 1 ? t('solidchat.inviteReceived')
                            : t('solidchat.invitesReceived', { count: fresh.length }));
                    }
                });
            };
            async function openConversation(id) {
                currentId = id;
                const conv = model.getConversation(id);
                const titleEl = $('solidchat-title'); if (titleEl) titleEl.textContent = (conv && conv.title) || 'Conversation';
                if (panel) panel.style.display = 'flex';
                await ui.openConversation(id, feed);
            }
            function closePanel() { currentId = null; ui.close(); if (panel) panel.style.display = 'none'; }
            function showDialog(show) {
                if (dialog) dialog.style.display = show ? 'flex' : 'none';
                if (show) {
                    const h = $('solidchat-host-title'); if (h) h.value = '';
                    const u = $('solidchat-join-url'); if (u) u.value = '';
                    const d = $('solidchat-discover-webid'); if (d) d.value = '';
                    const dl = $('solidchat-discover-list'); if (dl) dl.innerHTML = '';
                    const p = $('solidchat-host-participant'); if (p) p.value = '';
                    if (!inboxEnsured) { inboxEnsured = true; model.ensureInbox(); }   // so others can invite us
                    ui.populateContacts($('solidchat-contacts'));   // fill the WebID datalist from foaf:knows
                    unreadInvites = 0; setInviteBadge(0);           // viewing them clears the unread badge
                    renderInvites();
                }
            }

            $('solidchat-new-btn')?.addEventListener('click', () => showDialog(true));
            $('solidchat-dialog-close')?.addEventListener('click', () => showDialog(false));
            $('solidchat-host-submit')?.addEventListener('click', async () => {
                const title = ($('solidchat-host-title')?.value || '').trim() || 'Conversation';
                const participant = ($('solidchat-host-participant')?.value || '').trim();
                const conv = await ui.host(title, participant ? [participant] : []);
                if (conv) { showDialog(false); renderList(); openConversation(conv.id); }
            });
            $('solidchat-join-submit')?.addEventListener('click', async () => {
                const url = ($('solidchat-join-url')?.value || '').trim();
                const conv = await ui.join(url, _deriveConvTitle(url));
                if (conv) { showDialog(false); renderList(); openConversation(conv.id); }
            });
            $('solidchat-discover-btn')?.addEventListener('click', async () => {
                const webId = ($('solidchat-discover-webid')?.value || '').trim();
                const listEl = $('solidchat-discover-list');
                if (webId && listEl) {
                    await ui.discover(webId, listEl, (conv) => {
                        showDialog(false); renderList(); openConversation(conv.id);
                    });
                }
            });
            $('solidchat-back-btn')?.addEventListener('click', closePanel);
            $('solidchat-form')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                const input = $('solidchat-input');
                const text = input ? input.value : '';
                if (currentId && text.trim()) { if (input) input.value = ''; await ui.send(currentId, text, feed); }
            });
            renderList();
        }
        // Message editing: editingMsgId is cluster-owned (read by the Escape-key
        // handler via edit.state); messageMap stays host-owned, injected by ref.
        const edit = createEdit({
            getSocket: () => socket, getActiveView: () => activeView,
            getClientDid: () => clientDid, getMessageMap: () => messageMap,
            getScope: () => JSON.stringify([_outgoingScope(), _outgoingGeneration(), _referenceViewRevision]),
            sealEdit: (view, mid, text) => secondary.sealEdit(view, mid, text),
            sealRoomEdit: (view, mid, text) => (transport.mode !== 'web' ? _nativeRoomE2e.seal(view.id, mid, text, { edit: true }) : text),
            onSealFailed: _onSealFailed,
            send: _sendOrQueue,
            canEdit: () => _conversationSupports('edit'),
            refreshEditedMessage: id => {
                if (document.getElementById('msg-' + id)?.querySelector('.poll-card') || parsePoll(messageMap[id]?.content)) return rendering.refreshMessage(id);
                return false;
            },
            saveEdit: (view, id, content, revision) => id.startsWith('native:')
                ? _nativeEdits.save(messageMap[id], view, content)
                : _isPodRoomView(view) ? _savePodRoomEdit(view, id, content, revision) : null,
            onEditFailed: result => { if (result?.reason !== 'cancelled') showToast(t(result?.reason === 'conflict' ? 'msg.editConflict' : 'msg.changeFailed')); },
        });
        const { startEdit, commitEdit, cancelEdit, handleMessageEdited } = edit;
        _resetEditing = () => edit.reset();
        // Mute: mutedThreads is a host-owned Set (read by renderer/dispatch),
        // injected by reference and mutated in place.
        const { muteThread, unmuteThread } = createMute({
            getMutedThreads: () => mutedThreads,
            onMutesChanged: () => { podWriteMutes([...mutedThreads]).catch(() => {}); },   // R64
            onPersistenceFailure: () => showToast(t('common.updateFailed')),
        });
        // @-mention autocomplete: owns its own cursor state + input listeners;
        // call mentions.attach(inputEl) once the input exists.
        const mentions = createMentions({ getCurrentRoomMembers: () => currentRoomMembers });
        const { closeMentionDropdown, _selectMention } = mentions;
        // R59G: custom room emoji (map + management modal). showPromptModal is a
        // hoisted function declaration; socket/activeView are read live.
        const roomEmoji = createRoomEmoji({
            getSocket: () => socket,
            getActiveView: () => activeView,
            getScope: () => _referenceScope(),
            canManage: id => transport.mode !== 'web' && !_isPodRoomView({ id, type: 'local_room' }) && (roomCreatorOf.has(id) || roomAdminOf.has(id)),
            showToast,
            showPromptModal: (...a) => showPromptModal(...a),
        });
        // Rooms (command actions). roomCreatorOf (Set) and roomInviteUrls (object)
        // are host-owned shared state, injected by reference. showConfirm and
        // showCopyModal are hoisted function declarations.
        const {
            requestRoomMembers, leaveRoom, deleteRoom, transferOwnership,
            copyRoomInviteFromModal, copyRoomInvite, _copyInviteText, kickMember, submitJoinRoom,
            renewRoomInvite, applyRenewedInvite,
        } = createRooms({
            getSocket: () => socket, getActiveView: () => activeView,
            isPodRoom: view => _isPodRoomView(view),
            getRoomCreatorOf: () => roomCreatorOf, getRoomInviteUrls: () => roomInviteUrls,
            showConfirm, showCopyModal,
        });
        // Own-address bar + invite QR sharing (no host state).
        const { copyMyAddress, renderMyQR, shareInviteLink, updateMyAddressBar, reset: resetAddress } =
            createAddress({ showToast, showCopyModal, getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]) });
        _resetAddress = resetAddress;
        // Typing indicators: owns typingUsers + outgoing throttle; call
        // typing.attach(inputEl) once the message input exists.
        const typing = createTyping({ getSocket: () => socket, getActiveView: () => activeView, resolveName: resolvePeerName, getScope: () => JSON.stringify([_outgoingScope(), _outgoingGeneration()]) });
        _resetTyping = () => typing.reset();
        window.addEventListener('pagehide', () => typing.dispose());
        window.addEventListener('pageshow', () => typing.attach(document.getElementById('message-input')));
        const { handleTyping } = typing;
        // Room members panel (no host state). requestRoomMembers comes from rooms.js.
        const { toggleMembersPanel, renderMembersPanel } = createMembers({
            getActiveView: () => activeView, requestRoomMembers,
        });
        // Friend requests (no host state).
        const { renderPendingInvite, acceptFriendRequest, refreshFriendRequestsBadge,
                renderSentRequest, setSentRequests, markSentDelivered, removeSentRequest,
                hasSentRequest, withdrawFriendRequest, markAcceptancePending } =
            createFriendRequests({ getSocket: () => socket });
        // E2E status UI (header badge + fingerprint bar + verify modal). No host
        // deps; owns _fingerprintBarDid in e2eStatus.state (read by the verify
        // button handler below).
        const e2eStatus = createE2EStatus();
        const { _updateE2EStatus, _updateIdentityFingerprint, _openVerifyModal } = e2eStatus;
        // WebSocket connection lifecycle (first core slice). Reassigns socket via
        // setSocket; _handleEventAsync (dispatch) + generateOrLoadIdentity stay in
        // main.js and are injected. Reconnect state is cluster-owned.
        // One active tab per browser profile (tablock.js): only the leader
        // connects and runs the DM ratchet, or two tabs would fork it.
        const tabLock = createTabLock();
        setE2EActivityCheck(() => tabLock.isLeader());
        let _forwardedRoomInvite = null;
        tabLock.onInvite(code => {
            if (transport.mode !== 'web' || !solidSession.info.isLoggedIn || socket?.readyState !== WebSocket.OPEN || !parseInvite(code)) return false;
            const input = document.getElementById('join-room-input');
            const modal = document.getElementById('join-room-modal');
            if (!input || (modal?.style.display === 'flex' && input.value.trim())) return false;
            document.getElementById('join-room-btn')?.click();
            input.value = code;
            input.focus();
            return true;
        });
        // Desktop DMs with browser-build (WebID) contacts go through the pod
        // (crossmode.js); everything else goes to the gateway as before.
        let crossMode = null, _boundBridgeWebId = null;
        // Desktop opt-in: direct device-to-device files for WebID DMs. Off by
        // default: gateway delivery still reaches a recipient who is offline,
        // while a direct transfer needs both devices online at the same time.
        let _desktopDirect = null;
        // Desktop direct files: WebID contacts (pod-signalled, _desktopDirect) and
        // native did:key contacts on other gateways (gateway-signalled, _nativeDirect).
        let _nativeDirect = null, _nativeDirectAccount = null, _desktopFilePanel = null;
        const _desktopRouted = createRoutedDirectFiles({
            pick: peer => typeof peer === 'string' && peer.startsWith('did:key:') ? _nativeDirect?.service : _desktopDirect?.adapter.service,
            services: () => [_desktopDirect?.adapter.service, _nativeDirect?.service],
        });
        function _nativeDirectPeer(view) {
            const peer = view && ['dm', 'local_dm'].includes(view.type) ? view.peerWebid || localDmPeers[view.id]?.peer_webid : null;
            return typeof peer === 'string' && peer.startsWith('did:key:') ? peer : null;
        }
        function _nativeThreadFor(peer) {
            if (typeof peerDidToCertId[peer] === 'string') return peerDidToCertId[peer];
            for (const [id, row] of Object.entries(localDmPeers)) if (row?.peer_webid === peer && id !== peer) return id;
            return null;
        }
        function _ensureDesktopFilePanel() {
            if (_desktopFilePanel) return _desktopFilePanel;
            _desktopFilePanel = createDirectFilePanel({ service: _desktopRouted,
                // WebID chats and native (did:key) chats share the panel; the routed
                // service sends each contact's calls to the right transport.
                getPeer: () => _isPodDmView(activeView) ? activeView.peerWebid || activeView.peerDid || activeView.id : _nativeDirectPeer(activeView),
                onError: _directFileError,
                confirmRelease: item => new Promise(resolve => showConfirm(t(item.historySaved && !item.stream ? 'directFiles.releaseConfirm' : 'directFiles.releaseOnlyCopy', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                confirmCheckpointDiscard: item => new Promise(resolve => showConfirm(t('directFiles.checkpointDiscardConfirm', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                confirmRecovery: item => new Promise(resolve => showConfirm(t('directFiles.recoveryConfirm', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                confirmRecoveryDiscard: item => new Promise(resolve => showConfirm(t('directFiles.recoveryDiscardConfirm', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                confirmCompact: () => new Promise(resolve => showConfirm(t('directFiles.compactConfirm'), () => resolve(true), () => resolve(false))),
                onCompacted: result => showToast(t(result.archived ? 'directFiles.compacted' : 'directFiles.compactEmpty', { count: result.archived })),
                openHistory: () => { document.getElementById('settings-btn')?.click(); _settingsNav.showSection('settings-sec-privacy'); document.getElementById('settings-dm-history-toggle')?.focus(); },
            });
            return _desktopFilePanel;
        }
        const _desktopFilesChanged = () => {
            const any = !!(_desktopDirect || _nativeDirect);
            _browserDirectFiles = any ? _desktopRouted : null; _browserDirectPanel = any ? _desktopFilePanel : null;
            if (any) window.proxionDirectFiles = _desktopRouted;
            _desktopFilePanel?.changed().catch(() => {});
        };
        const _nativeDirectLink = createNativeDirectLink({
            send: m => { if (!socket || socket.readyState !== WebSocket.OPEN) return false; socket.send(JSON.stringify(m)); return true; },
        });
        // Native gateway rooms, end to end (native-room-keys.js, native-room-e2e.js).
    const _nativeRoomKeys = createNativeRoomKeys({
        getDevice: () => clientDid,
        getSigner: () => (_identityPrivKey && clientDid ? { privKey: _identityPrivKey, signerDid: clientDid } : null),
        getChain: () => {
            try { const cert = JSON.parse(localStorage.getItem('proxion_delegation_cert') || 'null'); return cert ? [cert] : []; }
            catch { return []; }
        },
        myXwingPub: async () => myXwingPubB64u(),
        openWrap: openRoomKeyWrap,
        send: async (roomId, content) => { socketSendOrQueue({ cmd: 'send_room', room_id: roomId, content, message_id: crypto.randomUUID() }); },
    });
    const _nativeRoomE2e = createNativeRoomE2e({
        keys: _nativeRoomKeys,
        getAccount: () => selfWebId || clientDid,
        getDevice: () => clientDid,
        requestMembers: roomId => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ cmd: 'get_room_members', room_id: roomId })); },
        // A key just arrived: re-read the open room so locked messages open.
        onKeysChanged: roomId => { if (activeView?.id === roomId && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ cmd: 'get_local_history', thread_id: roomId, limit: 100 })); },
    });
    // Native accounts: put this device's X-Wing key in the gateway roster, signed
    // by this device (and the account's delegation cert on a linked device), so
    // contacts and room owners can wrap keys to it without trusting the gateway.
    async function _publishDeviceXwing(account) {
        const xwingPub = myXwingPubB64u();
        if (!String(account || '').startsWith('did:key:') || !xwingPub || !_identityPrivKey || !clientDid) return;
        let cert = null;
        if (account !== clientDid) {
            try { cert = JSON.parse(localStorage.getItem('proxion_delegation_cert') || 'null'); } catch { cert = null; }
            if (cert?.account_did !== account || cert?.device_did !== clientDid) return;
        }
        const rec = await signedDeviceXwing({ device: clientDid, xwingPub, privKey: _identityPrivKey });
        if (rec && socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ cmd: 'publish_device_xwing', ...rec, ...(cert ? { device_cert: cert } : {}) }));
        }
    }
    function _syncNativeDirect() {
            if (transport.mode === 'web') return;
            const wanted = !!_nativeDirectAccount && _desktopDirectEnabled() && !accountDid && dmHistoryEnabled() && typeof RTCPeerConnection === 'function';
            if (!wanted) {
                if (_nativeDirect) { const old = _nativeDirect; _nativeDirect = null; try { old.stop(); } catch { /* Stopped. */ } _desktopFilesChanged(); }
                return;
            }
            if (_nativeDirect) return;
            const bridge = createGatewayStreamBridge({
                send: m => { if (!socket || socket.readyState !== WebSocket.OPEN) return false; socket.send(JSON.stringify(m)); return true; },
                isAvailable: () => !!socket && socket.readyState === WebSocket.OPEN,
            });
            const ice = _fileTransferIce();
            _nativeDirect = createNativeDirectFiles({ link: _nativeDirectLink, streamBridge: bridge,
                getAccount: () => _nativeDirectAccount, getClientDid: () => clientDid, getMyPub: () => myX25519PubB64u(),
                getThreadId: _nativeThreadFor, peerForThread: id => { const p = localDmPeers[id]?.peer_webid; return typeof p === 'string' && p.startsWith('did:key:') ? p : null; },
                getLocalSelf: () => selfWebId, peerPub: peer => cachedPeerPub(peer),
                isReady: () => !!socket && socket.readyState === WebSocket.OPEN,
                historyEnabled: () => dmHistoryEnabled(), sendEnabled: () => _desktopDirectEnabled(),
                isPeerAllowed: peer => !blocks.isBlocked(peer),
                e2e: { ratchetEncrypt, finishDmSend, releaseDmSendHold, saveDmSendJob, listDmSendJobs, removeDmSendJob, hasPendingDmSend },
                history: { get: dmHistoryGet, save: dmHistorySave, saveFile: dmHistorySaveFile, snapshot: dmHistoryDirectRestoreSnapshot, current: dmHistoryDirectRestoreCurrent, restoreFile: dmHistoryRestoreDirectFile },
                onChange: () => _desktopFilePanel?.refresh(),
                onOffer: offer => {
                    const thread = _nativeThreadFor(offer.from.webId);
                    if (thread && activeView?.id !== thread && !mutedThreads.has(thread)) {
                        unreadCounts[thread] = (unreadCounts[thread] || 0) + 1; updateSidebarBadge(thread);
                        showToast(t('directFiles.newOffer', { name: localDmPeers[thread]?.display_name || dmFallbackName(offer.from.webId) }));
                    }
                },
                onMessage: message => _handleEventAsync({ ...message, _persistDm: false, _dmHistoryManaged: true }, true),
                rtcConfiguration: ice.rtcConfiguration, allowRelay: ice.allowRelay,
            });
            _nativeDirect.bridge = bridge;
            _ensureDesktopFilePanel();
            _nativeDirect.start().then(() => _desktopFilePanel?.changed()).catch(() => {});
            window.proxionNativeDirectFiles = _nativeDirect;   // for smokes
            _desktopFilesChanged();
        }
        // Desktop files go device to device by default (no copy on a gateway or pod);
        // only an explicit opt-out ('0') uses pod delivery.
        const _desktopDirectEnabled = () => { try { return localStorage.getItem('proxion_desktop_direct_files') !== '0'; } catch { return true; } };
        // With direct on, a send never falls back to storing a copy: say why it cannot start.
        const _desktopDirectUnready = () => !dmHistoryEnabled() ? 'history_disabled'
            : typeof RTCPeerConnection !== 'function' ? 'unsupported' : 'desktop_not_ready';
        function _stopDesktopDirect() {
            if (!_desktopDirect) return;
            const { adapter, panel, rooms, roomPanel } = _desktopDirect;
            _desktopDirect = null;
            try { adapter.stop(); } catch { /* Already stopped. */ }
            try { rooms?.stop(); } catch { /* Already stopped. */ }
            void panel; roomPanel?.destroy();
            _desktopFilesChanged();
        }
        // A room file received inline on desktop becomes the offer message's attachment.
        async function _commitDesktopRoomInline({ offer, blob }) {
            const b64 = _u8ToB64(new Uint8Array(await blob.arrayBuffer()));
            let updated = false;
            for (const [id, msg] of Object.entries(messageMap)) {
                if (!msg || msg.deleted || typeof msg.content !== 'string') continue;
                const parsed = parseRoomDirectOffer(msg.content, { now: Date.now() });
                if (!parsed || parsed.transferId !== offer.transferId) continue;
                msg.file = { ...(msg.file || {}), data_b64: b64, unavailable: false };
                if (offer.file.kind === 'voice') { msg.content_type = 'audio'; msg.audio_b64 = b64; msg.duration_ms = offer.file.durationMs; }
                rendering.refreshMessage(id); updated = true;
            }
            if (_desktopDirect?.rooms) _desktopDirect.rooms.lastCommitted = { transferId: offer.transferId, size: blob.size, b64Length: b64.length, updated };
            return true;
        }
        function _syncDesktopDirect(st = crossMode?.state()) {
            if (transport.mode === 'web') return;
            if (!st?.ready || !_desktopDirectEnabled()) { _stopDesktopDirect(); return; }
            if (_desktopDirect) return;
            const bridge = createGatewayStreamBridge({
                send: m => { if (!socket || socket.readyState !== WebSocket.OPEN) return false; socket.send(JSON.stringify(m)); return true; },
                isAvailable: () => !!socket && socket.readyState === WebSocket.OPEN,
            });
            const ice = _fileTransferIce();
            const adapter = createCrossModeDirectFiles({
                crossMode, streamBridge: bridge,
                getClientDid: () => clientDid, getMyPub: () => myX25519PubB64u(), cachedPeerPub,
                historyEnabled: () => dmHistoryEnabled(), sendEnabled: () => _desktopDirectEnabled(),
                isPeerAllowed: peer => !blocks.isBlocked(peer),
                e2e: { ratchetEncrypt, finishDmSend, releaseDmSendHold, saveDmSendJob, listDmSendJobs, removeDmSendJob, hasPendingDmSend },
                history: { get: dmHistoryGet, save: dmHistorySave, saveFile: dmHistorySaveFile, snapshot: dmHistoryDirectRestoreSnapshot, current: dmHistoryDirectRestoreCurrent, restoreFile: dmHistoryRestoreDirectFile },
                onChange: () => _desktopDirect?.panel?.refresh(),
                onMessage: message => _handleEventAsync({ ...message, _persistDm: false, _dmHistoryManaged: true }, true),
                rtcConfiguration: ice.rtcConfiguration, allowRelay: ice.allowRelay,
            });
            const panel = _ensureDesktopFilePanel();
            // Solid rooms on desktop: offers and downloads device to device too.
            let rooms = null, roomPanel = null;
            if (crossRooms) {
                rooms = createCrossRoomDirectFiles({
                    crossMode, crossRooms, streamBridge: bridge,
                    getSigner: () => (_identityPrivKey && clientDid ? { privKey: _identityPrivKey, signerDid: clientDid } : null),
                    getDisplayName: () => localStorage.getItem('proxion_display_name') || '',
                    isBlocked: w => blocks.isBlocked(w),
                    commitInlineFile: _commitDesktopRoomInline,
                    onChange: () => _desktopDirect?.roomPanel?.refresh(),
                    rtcConfiguration: ice.rtcConfiguration, allowRelay: ice.allowRelay,
                });
                roomPanel = createRoomDirectFilePanel({ service: rooms.controller,
                    getRoomId: () => (activeView?.type === 'local_room' && crossRooms?.isPodRoom(activeView.id) ? activeView.id : null),
                    onDownload: offer => rooms.downloadRoomOffer(offer),
                    onError: _directFileError,
                    confirmRemove: item => new Promise(resolve => showConfirm(t('directFiles.releaseOnlyCopy', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                });
                window.proxionDesktopRoomDirect = rooms;   // for smokes
            }
            _desktopDirect = { adapter, bridge, panel, rooms, roomPanel };
            _desktopFilesChanged();
            adapter.start().then(() => panel.changed()).catch(() => {});
            window.proxionDesktopDirectFiles = adapter;   // for smokes
        }
        let crossRooms = null;   // desktop pod rooms shared with browser-build users (crossrooms.js)
        function socketSendOrQueue(payload, opts) {
            if (crossMode && crossMode.route(payload)) return;
            if (crossRooms && crossRooms.route(payload)) return;
            return _wsSendOrQueue(payload, opts);
        }
        // voice.js writes to the socket directly: its signals for a WebID
        // contact are routed the same way.
        const _voiceSocketProxy = {
            get readyState() { return socket ? socket.readyState : WebSocket.CLOSED; },
            send(str) {
                let m = null;
                try { m = JSON.parse(str); } catch { /* not a command */ }
                if (m && crossMode && crossMode.route(m)) return;
                socket.send(str);
            },
        };
        function _voiceSocket() {
            return crossMode && socket ? _voiceSocketProxy : socket;
        }
        // A pod room's commands never reach the gateway, whichever send path
        // they take (many room actions call socket.send directly).
        function _withPodRooms(s) {
            if (!s || typeof s.send !== 'function' || s._podRooms) return s;
            const raw = s.send.bind(s);
            s.send = (data) => {
                if (crossRooms && typeof data === 'string' && (data.includes('"room_id"') || data.includes('"thread_id"')
                    || data.includes('"join_web_room"') || data.includes('"pod":true'))) {
                    let cmd = null;
                    try { cmd = JSON.parse(data); } catch { /* not a command */ }
                    if (cmd && crossRooms.route(cmd)) return undefined;
                }
                return raw(data);
            };
            s._podRooms = true;
            return s;
        }
        const {
            socketSendOrQueue: _wsSendOrQueue, sendOnce, restorePersisted, probe: probeConnection,
            forceReconnect, connect, flushPending, shutdown: stopConnection,
        } = createConnection({
            getScope: () => _referenceScope(),
            wsUrl: WS_URL,
            getSocket: () => socket, setSocket: (s) => {
                _resetTransientOperations();
                _dmCommitV = 0; _nativeMedia.stop(); socket = _withPodRooms(s);
                s?.addEventListener?.('close', () => { if (socket === s) { _nativeMedia.stop(); _resetTransientOperations(); } });
            },
            getClientDid: () => clientDid,
            generateOrLoadIdentity, handleEventAsync: _handleEventAsync,
            isActive: () => tabLock.isLeader(),
            persist: sendQueueStore,   // unsent writes survive closing the tab
        });
        // Linked devices share the account's name, mutes and settings through
        // the gateway (account-sync.js). Scoped to the account this socket
        // registered as; see the "registered" and "account_sync" events.
        const accountSync = createAccountSync({
            send: (p) => socketSendOrQueue(p),
            storage: localStorage,
            getMutedThreads: () => mutedThreads,
            applyMute: (tid, muted) => { if (muted) muteThread(tid); else unmuteThread(tid); },
            sendMute: (tid, muted) => _sendServerMute(tid, muted),
            onName: (name) => {
                const u = document.getElementById("username");
                if (u) u.innerText = name;
                const f = document.getElementById("settings-display-name");
                if (f && document.activeElement !== f) f.value = name;
            },
            onPrefs: _applySyncedPrefs,
        });
        let _syncedLocaleNoted = '';
        function _applySyncedPrefs(keys) {
            if (keys.includes('proxion_theme')) {
                const pref = readThemePref();
                applyTheme(pref);
                const ts = document.getElementById('settings-theme');
                if (ts) ts.value = pref;
            }
            const rt = document.getElementById('settings-receipts-toggle');
            if (rt) rt.checked = localStorage.getItem('proxion_receipts_enabled') !== '0';
            const pt = document.getElementById('settings-link-previews-toggle');
            const previews = localStorage.getItem('proxion_link_previews_enabled') === '1';
            if (pt) pt.checked = previews;
            if (keys.includes('proxion_link_previews_enabled') && socket?.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({cmd: "set_link_previews_enabled", enabled: previews}));
            }
            if (keys.includes('proxion_locale')) {
                const loc = localStorage.getItem('proxion_locale');
                // Already stored by account sync. Never reload under the user
                // (a call, a half-typed message): it applies on the next start.
                if (loc && loc !== getLocale() && loc !== _syncedLocaleNoted) {
                    _syncedLocaleNoted = loc;
                    showToast(t('settings.languageChangedElsewhere'));
                }
            }
        }
        // Another tab took over: stop the socket, let in-flight ratchet work save
        // its state, hand the unsent commands to the new tab, then reload into
        // the "open in another tab" notice so no timer or watcher keeps running.
        tabLock.onStepDown(async () => {
            _resetTransientOperations();
            _pendingSendsUi.reset();
            _resetReferencePanels();
            _gatewayReceives.stop();
            _nativeMedia.stop();
            _nativeEdits.stop();
            _nativeRefs.stop();
            _dmOutbox.stop();
            const queued = stopConnection();
            await ratchetIdle().catch(() => {});
            await new Promise((r) => setTimeout(r, 0));   // a just-encrypted send queues itself
            return [...queued, ...stopConnection()];
        });
        tabLock.onSteppedDown(() => { window.location.reload(); });
        // Transport seam (R102): the desktop/self-host build talks to a gateway
        // (GatewayTransport, a faithful wrapper of the connection above); the
        // gateway-less browser build (PROXION_MODE=web) talks to the pod directly.
        // Defaults to gateway, so this changes nothing for the desktop app. UI
        // gates realtime-only features on transport.supports(...) (see below).
        const proxionMode = detectMode();
        const transport = createTransport({
            mode: proxionMode,
            connection: { socketSendOrQueue, forceReconnect, connect, flushPending },
        });
        window.proxionTransport = transport;   // consulted by UI gating + smokes
        // Message requests: a verified first DM from a WebID that is not a
        // contact waits, unopened, until accepted (crossmode.js / webdm.js).
        const messageRequests = createMessageRequests({
            getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]), onFailure: () => showToast(t('common.updateFailed')),
            onAccept: (req) => _acceptMessageRequest(req),
            onDecline: (req) => _declineMessageRequest(req),
        });
        _resetMessageRequests = () => messageRequests.reset();
        if (transport.mode !== 'web') {
            crossMode = createCrossMode({
                send: (m) => {
                    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('not connected');
                    socket.send(JSON.stringify(m));
                },
                handleEvent: (ev) => _handleEventAsync(ev, true),
                getClientDid: () => clientDid,
                getSelfId: () => selfWebId,
                getDisplayName: () => localStorage.getItem('proxion_display_name') || '',
                // Signed by this device's identity key. No gateway cert: the
                // signer.json this device publishes names it directly.
                signEnvelope: async (env) => {
                    if (!_identityPrivKey || !clientDid) return null;
                    return env && env.kind === 'fanout'
                        ? signFanout(env, _identityPrivKey, clientDid, { pqSign: pqSignBytes })
                        : signDm(env, _identityPrivKey, clientDid, { pqSign: pqSignBytes });
                },
                verifyDmSig, verifyFanoutSig, verifyDeviceCert,
                e2e: { cachePeerPub, ratchetDecrypt, finishDmReceive, pendingDmReceives, hasSession: hasRatchetSession },
                persistMessage: (m) => dmHistorySave({ ...m, thread_id: m.thread_id }),
                receipts: _dmReceipts,
                isBlocked: (w) => blocks.isBlocked(w),
                isKnownSender: (w) => !!localDmPeers[w],
                onMessageRequest: (req) => messageRequests.add(req),
                onUnverifiedDrop: (info) => {
                    _handleEventAsync({
                        type: 'message',
                        message_id: 'unverified-' + Math.random().toString(36).slice(2),
                        thread_id: info.from_webid, from_webid: info.from_webid,
                        content: t('dm.unverifiedNotOpened'),
                        timestamp: new Date().toISOString(),
                        source: 'local_dm', local: true, sender_verified: false,
                    }, true);
                },
                getContacts: () => Object.keys(localDmPeers || {}),
                getMyPub: () => myX25519PubB64u(),
                fetchAndCachePeerPub,
                onStateChange: (st) => { _showCrossModeState(st); crossRooms?.onState(st); _syncDesktopDirect(st); },
                handleRoomFileControl: signal => _desktopDirect?.rooms?.receivePeerDrop(signal),
                peerXwingPub, openSealedDrop,
                getMyXwingPub: () => myXwingPubB64u(), getPqSignerPub: () => myPqSignerPubB64u(),
                verifyPqSig: (env, key) => verifyEnvelopePqSig(env, key, (pub, bytes, sig) => mldsaVerify(pub, bytes, sig, DM_SIGNATURE_CONTEXT)),
                pqSigners: _pqSignerRecord,
                // Advertises direct-file support in this device's signer document
                // only while the desktop opt-in is on (Settings > Privacy).
                signerCapabilities: () => _desktopDirectEnabled() && dmHistoryEnabled() && typeof RTCPeerConnection === 'function'
                    ? { directFileVersion: 1, directFileResumeVersion: 1, directFileAvailabilityVersion: 1, directFileRecoveryVersion: 1, directFileStreamVersion: 1, directFilePqVersion: 1 } : {},
            });
            window.proxionCrossMode = crossMode;   // for smokes
            crossRooms = _createCrossRooms(crossMode);
            window.proxionCrossRooms = crossRooms;   // for smokes
        }
        window.proxionInboxDiagnostics = () => transport.mode === 'web'
            ? podInboxDiagnostics() : crossMode?.bridge?.io?.podInboxDiagnostics() || [];
        // Pod rooms on desktop: rooms in a browser-build user's pod that we
        // joined, and rooms we host in our own pod for them. Same Long Chat as
        // the browser build, through the gateway's pod bridge.
        function _createCrossRooms(cm) {
            return createCrossRooms({
                bridge: cm.bridge,
                send: (m) => {
                    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('not connected');
                    socket.send(JSON.stringify(m));
                },
                handleEvent: (ev) => _handleEventAsync(ev, true),
                getState: () => cm.state(),
                getSelfId: () => selfWebId,
                getDisplayName: () => localStorage.getItem('proxion_display_name') || '',
                getSigner: () => (_identityPrivKey && clientDid ? { privKey: _identityPrivKey, signerDid: clientDid } : null),
                roomKeyDeps: {
                    peerXwing: async (webId) => { await cm.fetchPeerPub(webId).catch(() => false); return peerXwingPub(webId); },
                    myXwingPub: () => myXwingPubB64u(),
                    openWrap: openRoomKeyWrap,
                },
                signDescriptor: (d) => signRoomDescriptor(d),
                askApprove: (req, desc, current = () => true) => _queueJoinPrompt(async () => {
                    if (!current()) return null;
                    const who = await _joinRequesterLabel(req);
                    if (!current()) return null;
                    return _askJoinOnce(t('join.approvePrompt', { who, room: desc.title || req.room_id }), {
                        title: t('confirm.joinApprove.title'),
                        confirmLabel: t('confirm.joinApprove.verb'),
                        cancelLabel: t('btn.decline'),
                    }, current);
                }),
                onRoom: (rec, info) => _showPodRoom(rec, info),
                onReset: (records) => _clearCrossRoomSession(records),
                onRemoved: (roomId) => _handleEventAsync({ type: 'kicked_from_room', room_id: roomId }, true),
                onMessages: (roomId, msgs, info) => {
                    // Room file offers reach the desktop direct-file controller too.
                    if (_desktopDirect?.rooms) _desktopDirect.rooms.ingestRoomMessages(roomId, msgs).then(() => _desktopDirect?.roomPanel?.refresh()).catch(() => {});
                    return _onRoomPodMessages(roomId, msgs, info);
                },
                onJoinStatus: (rows, retry) => _showRoomApprovalStatus(rows, retry),
                notify: (kind, d) => {
                    if (kind === 'declined') { _clearJoinPendingBanner(d.roomId); showToast(t('join.declined')); }
                    else if (kind === 'approved') showToast(t('join.approved', { who: dmFallbackName(d.webid) }));
                    else if (kind === 'bearer') { _clearJoinPendingBanner(d.roomId); showToast(t('join.bearerPod'), 'error'); }
                    else if (kind === 'create_failed') {
                        clearButtonBusy(document.getElementById('room-create-submit'));
                        const _ce = document.getElementById('room-create-error');
                        if (_ce) _ce.textContent = t('room.podCreateFailed');
                    }
                },
                inviteBase: () => webAppUrl(localStorage),
            });
        }
        function _showPodRoom(rec, info = {}) {
            addRoomToSidebar(rec.roomId, rec.title, rec.closed ? '' : (info.invite || (rec.owned ? crossRooms?.inviteFor(rec.roomId) : '') || ''));
            if (rec.owned) roomCreatorOf.add(rec.roomId);
            _clearJoinPendingBanner(rec.roomId);
            if (info.joined) showToast(t('join.joined', { room: rec.title }));
        }
        function _clearCrossRoomSession(records) {
            for (const rec of records) {
                document.getElementById('nav-' + rec.roomId)?.remove();
                roomCreatorOf.delete(rec.roomId);
                delete roomInviteUrls[rec.roomId];
                delete _local_rooms[rec.roomId];
                delete _webRoomCache[rec.roomId];
                delete roomLastMessages[rec.roomId];
                if (activeView?.id === rec.roomId) {
                    activeView = null;
                    updatePageTitle();
                    _showThreadClosed(t('heading.welcome'));
                }
            }
        }
        // A WebID contact added on desktop: listed with the gateway (so it
        // survives a reload), watched for presence, and its waiting DMs opened.
        function _addCrossModeContact(webid, name) {
            if (!localDmPeers[webid]) localDmPeers[webid] = { display_name: name || null, peer_webid: webid };
            renderDmSidebar();
            if (socket && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ cmd: 'pod_thread', peer_webid: webid, display_name: name || '' }));
            }
            crossMode?.subscribeContact(webid);
            crossMode?.drainOnce().catch(() => {});
        }
        function _acceptMessageRequest(req) {
            if (!socket || socket.readyState !== WebSocket.OPEN) return false;
            try { _addCrossModeContact(req.from_webid, req.from_display_name || null); return true; } catch { return false; }
        }
        function _declineMessageRequest(req) {
            if (blocks.block(req.from_webid) === false) return false;
            crossMode?.drainOnce().catch(() => {});   // the waiting drop is deleted unread
        }
        // Resolve capabilities against this conversation protocol. Pod rooms
        // support signed changes; pod-backed DMs support encrypted media.
        function _canForwardMessage(message) {
            if (!message || isUndecryptable(message.content) || isSealedCopy(message)) return false;
            // Forwarding copies text through the gateway in plain text.
            if (_isSealedNativeRoom(message.thread_id) || _isSealedNativeRoom(activeView?.id)) return false;
            if (String(message.content || '').startsWith(DM_ASSET_PREFIX)) return canForwardExisting(message, {
                view: activeView, podDm: _isPodDmView(activeView), podRoom: _isPodRoomView(activeView),
                own: message.own === true || (!!selfWebId && message.from_webid === selfWebId) || (!!selfPubHex && message.from_pub_hex === selfPubHex),
            });
            return !!_forwardSource(message.message_id, activeView);
        }
        // Large files live only in the transfer panels; their rows forward with a
        // `stream:<transferId>` selection instead of a message id.
        function _forwardStreamSource(id, view) {
            const transferId = id.slice('stream:'.length);
            if (!view || !_directFileProtocolEnabled || transport.mode !== 'web') return null;
            const base = { messageId: id, threadId: view.id, viewType: view.type, peerWebId: view.peerWebid || view.peerDid || '', text: '' };
            if (_isPodDmView(view) && _browserDirectFiles) {
                const item = _browserDirectFiles.list(base.peerWebId || view.id).find(row => row.offer.transferId === transferId);
                return item?.stream && item.sourceAvailable && !item.archived
                    ? { ...base, kind: 'direct-stream', transferId, digest: item.offer.file.rootDigest } : null;
            }
            if (_isPodRoomView(view) && typeof _browserRoomDirect !== 'undefined' && _browserRoomDirect) {
                const item = _browserRoomDirect.controller.list(view.id).find(row => row.offer.transferId === transferId);
                return item?.offer.mode === 'stream' && (item.savedOnDevice || item.role === 'sender' && item.sourceAvailable)
                    ? { ...base, kind: 'room-stream', transferId, digest: item.offer.file.rootDigest } : null;
            }
            return null;
        }
        function _forwardSource(id, view) {
            if (typeof id === 'string' && id.startsWith('stream:')) return _forwardStreamSource(id, view);
            const message = messageMap[id];
            if (!view || !message || message.message_id !== id || message.thread_id !== view.id || message.deleted
                || isSealedCopy(message) || isUndecryptable(message.content)) return null;
            const own = message.own === true || message.from_webid === selfWebId || (!!selfPubHex && message.from_pub_hex === selfPubHex);
            if ((_isPodDmView(view) || _isPodRoomView(view)) && !own && !message.sender_verified) return null;
            const text = String(message.content || '');
            if (text.startsWith(DM_ASSET_PREFIX) || text.startsWith(ROOM_ASSET_PREFIX)) return null;
            const base = { messageId: id, threadId: view.id, viewType: view.type, peerWebId: view.peerWebid || view.peerDid || '', text };
            const dmOutAllowed = typeof _browserDmFileMode !== 'undefined' && _browserDmFileMode === 'direct';
            const roomOutAllowed = typeof _browserRoomFileMode !== 'undefined' && _browserRoomFileMode === 'direct';
            if (message.file?._directHash && /^[a-f0-9]{64}$/.test(message.file._directHash) && _directFileProtocolEnabled && transport.mode === 'web' && _browserDirectFiles)
                return !dmOutAllowed && !roomOutAllowed ? null : { ...base, kind: 'direct-file', digest: message.file._directHash };
            if (message.file?._roomDirectId && /^[a-f0-9]{64}$/.test(message.file._podHash || '') && _isPodRoomView(view)
                && typeof transport !== 'undefined' && transport.mode === 'web' && typeof _browserRoomDirect !== 'undefined' && _browserRoomDirect
                && _browserRoomDirect.hasLocalSource?.(message.file._roomDirectId, id)) {
                return !dmOutAllowed && !roomOutAllowed ? null
                    : { ...base, kind: 'room-direct-file', transferId: message.file._roomDirectId, digest: message.file._podHash };
            }
            if (text.startsWith('[proxion-room-direct-file:v1]') || text.startsWith('[proxion-direct-file:v1]')) return null;
            if (id.startsWith('native:')) {
                const context = _nativeEditContext(view), ref = context && nativeMessageRef(message, context);
                return ref && !message.file?.unavailable && dmHistoryEnabled() && _nativeMedia.available()
                    ? { ...base, kind: 'native-file', ref } : null;
            }
            if (message.file || !text.trim() || new TextEncoder().encode(text).length > 16384) return null;
            return { ...base, kind: 'text' };
        }
        function _forwardTargets(source) {
            const targets = [];
            const dmDirectAllowed = typeof _browserDmFileMode === 'undefined' || _browserDmFileMode === 'direct';
            const roomDirectAllowed = typeof transport !== 'undefined' && transport.mode === 'web'
                && typeof _browserRoomFileMode !== 'undefined' && _browserRoomFileMode === 'direct'
                && typeof _browserRoomDirect !== 'undefined' && !!_browserRoomDirect;
            const isDirectCopy = ['direct-file', 'room-direct-file', 'direct-stream', 'room-stream'].includes(source.kind);
            for (const row of document.querySelectorAll('#room-list li, #dm-list li')) {
                const id = row.id?.startsWith('nav-') ? row.id.slice(4) : null;
                const target = id && _referenceConversation({ thread_id: id });
                if (!target || _isSealedNativeRoom(id)) continue;
                const peer = localDmPeers[id], dm = ['dm', 'local_dm'].includes(target.type);
                if (dm) {
                    const peerWebId = peer?.peer_webid || Object.keys(peerDidToCertId).find(actor => peerDidToCertId[actor] === id);
                    if (!peerWebId || hiddenDms.has(id) || blocks.isBlocked(peerWebId)
                        || source.kind === 'native-file' && !peerWebId.startsWith('did:key:')
                        || isDirectCopy && (!isDmPeerWebId(peerWebId) || !dmDirectAllowed)) continue;
                    const name = peer?.display_name || resolvePeerName(peerWebId) || dmFallbackName(peerWebId);
                    targets.push({ ...target, peerWebId, name, label: t('forward.private', { name, peer: peerWebId }) });
                } else if (source.kind === 'text' || isDirectCopy && roomDirectAllowed && _isPodRoomView(target)) {
                    const name = _threadNames[id] || row.dataset.name || id;
                    targets.push({ ...target, name, label: t('forward.room', { name }) });
                }
            }
            return targets;
        }
        async function _loadForwardSource(source, current) {
            if (!current()) return null;
            if (source.kind === 'text') return { text: source.text };
            if (source.kind === 'direct-file') {
                if (!await _browserDirectFiles?.restoreTransfer(source.peerWebId || source.threadId, source.messageId) || !current()) return null;
                const copy = await _browserDirectFiles?.readSource(source.messageId);
                return copy && current() && copy.current() && copy.file.digest === source.digest ? { blob: copy.blob, metadata: copy.file } : null;
            }
            if (source.kind === 'direct-stream' || source.kind === 'room-stream') {
                // Re-offered from the saved file; the new offer hashes it again.
                let blob = null, file = null;
                if (source.kind === 'direct-stream') {
                    const copy = await _browserDirectFiles?.readSource(source.transferId);
                    if (copy && copy.current()) ({ blob, file } = copy);
                } else {
                    const controller = _browserRoomDirect?.controller;
                    const held = controller?.getOffer?.(source.transferId);
                    blob = held && (await controller.readReceived(source.transferId) || (await controller.readSource(source.transferId, current))?.blob);
                    file = held?.file || null;
                }
                return blob && file && current() && file.rootDigest === source.digest && blob.size === file.size
                    ? { blob, metadata: { name: file.name, mime: file.mime, spoiler: file.spoiler === true } } : null;
            }
            if (source.kind === 'room-direct-file') {
                const copy = await _browserRoomDirect?.readSource(source.transferId, source.messageId, current);
                return copy && current() && copy.current() && copy.digest === source.digest ? { blob: copy.blob, metadata: copy.file } : null;
            }
            const message = await _loadNativeReplyParent(source.messageId);
            const context = _nativeEditContext(activeView), ref = message && context && nativeMessageRef(message, context);
            if (!current() || !message || JSON.stringify(ref) !== JSON.stringify(source.ref) || message.content !== source.text
                || message.file?.unavailable || typeof message.file?.data_b64 !== 'string') return null;
            const file = message.file, bytes = _b64ToU8(file.data_b64);
            if (bytes.length !== file.size || !FILE_MIMES.has(file.mime_type)) return null;
            return { blob: new Blob([bytes], { type: file.mime_type }), metadata: { name: file.filename, mime: file.mime_type,
                spoiler: file.spoiler === true, ...(file.width ? { width: file.width, height: file.height } : {}) } };
        }
        async function _sendForwardCopy({ id, source, payload, target, current, onAdmitted }) {
            if (!current()) return;
            const view = { ...activeView };
            if (view.id !== target.id || view.type !== target.type
                || target.peerWebId && (view.peerWebid || view.peerDid) !== target.peerWebId) return;
            // Any file forwarded to a native contact goes device to device too.
            if (payload?.blob && typeof _nativeDirectTarget === 'function' && _nativeDirectTarget(view)) {
                const result = await _sendNativeDirectAttachment(payload.blob, payload.metadata, { view, current });
                if (result?.ok) onAdmitted();
                return { queued: !!result?.ok };
            }
            if (['direct-file', 'room-direct-file', 'direct-stream', 'room-stream'].includes(source.kind)) {
                if (['dm', 'local_dm'].includes(target.type)) {
                    if (!_directFileProtocolEnabled || (typeof _browserDmFileMode !== 'undefined' && _browserDmFileMode !== 'direct')
                        || !_browserDirectFiles || !isDmPeerWebId(target.peerWebId)) return;
                    const result = await _browserDirectFiles.send(target.peerWebId, payload.blob, payload.metadata, { current, onAdmitted, transferId: id });
                    if (result.transferId) _podUpdateDmIndex(target.peerWebId, true).catch(() => {});
                    if (!result.ok) _directFileError(result.reason);
                    return { queued: !!result.transferId };
                }
                if (typeof _isPodRoomView === 'function' && _isPodRoomView(view)) {
                    if (typeof _browserRoomFileMode === 'undefined' || _browserRoomFileMode !== 'direct'
                        || typeof _browserRoomDirect === 'undefined' || !_browserRoomDirect) return;
                    const result = await _browserRoomDirect.offerFile(view.id, payload.blob, payload.metadata, { current });
                    if (result?.ok) onAdmitted();
                    return { queued: !!result?.ok };
                }
                return;
            }
            if (source.kind === 'native-file') {
                if (!_nativeEditContext(view) || !dmHistoryEnabled() || !_nativeMedia.available()) return;
                const row = await _nativeMedia.sender.enqueue(payload.blob, view, payload.metadata, id);
                onAdmitted();
                await _nativeMedia.sender.retry(row.id);
                return { queued: true };
            }
            if (!['dm', 'local_dm'].includes(target.type)) {
                return _sendComposed(payload.text, { id, reply: null, current, onAdmitted });
            }
            const peer = target.peerWebId, scope = _outgoingScope(), generation = _outgoingGeneration();
            await _requireDmKey(peer, peer);
            const peers = identity.devicesForPeer(peer).filter(device => device.device_id && device.pub_b64u);
            if (!isE2EEnabled(peer) && peers.length < 2) throw Error('Forward destination requires encryption');
            const own = (await _ownDevicesForSend(peer)).filter(device => device.device_id && device.pub_b64u);
            if (!current() || scope !== _outgoingScope() || generation !== _outgoingGeneration()) return;
            const mode = peers.length >= 2 ? 'fanout' : 'single';
            const entries = mode === 'fanout' ? peers.map(device => ({ peerId: peer + '#' + device.device_id,
                account: peer, device: device.device_id, pub: device.pub_b64u }))
                : [{ peerId: peer, account: peer, primary: true, pub: cachedPeerPub(peer) }];
            for (const device of own) entries.push({ peerId: selfWebId + '#' + device.device_id,
                account: selfWebId, device: device.device_id, pub: device.pub_b64u });
            const record = { message_id: id, thread_id: view.id, from_webid: selfWebId,
                from_display_name: localStorage.getItem('proxion_display_name') || '', content: payload.text,
                timestamp: new Date().toISOString() };
            await _dmOutbox.queue({ id, actor: selfWebId, peer, device: clientDid, pub: myX25519PubB64u(),
                podActor: _bridgeActorForSend(peer), mode, entries,
                route: view.type === 'dm' ? { cmd: 'send_dm', cert_id: view.id } : { cmd: 'local_dm', target_webid: peer, thread_id: view.id },
                record });
            onAdmitted();
            sendStatus.track(id, () => _dmOutbox.send(id));
            renderMessage({ ...record, local: true, own: true, outbox_id: id, delivery: 'pending' }, { live: true });
            await _dmOutbox.send(id);
            return { queued: true };
        }
        // An end-to-end encrypted native gateway room (native-room-e2e.js).
        function _isSealedNativeRoom(id) {
            return transport.mode !== 'web' && !!id && _nativeRoomE2e.encrypted(id);
        }
        function _conversationSupports(feature) {
            const view = activeView;
            const podRoom = _isPodRoomView(view);
            const crossModeThread = _isPodDmView(view);
            return supportsConversationFeature(transport, feature, { podRoom, crossMode: crossModeThread,
                sealedRoom: view?.type === 'local_room' && _isSealedNativeRoom(view.id) });
        }
        function _applyCrossModeThreadGating() {
            const view = activeView;
            applyConversationFeatureGating(transport, { podRoom: _isPodRoomView(view),
                crossMode: _isPodDmView(view), sealedRoom: view?.type === 'local_room' && _isSealedNativeRoom(view.id) });
        }
        function _showCrossModeState(st) {
            if (st.ready && st.webid) {
                _boundBridgeWebId = st.webid;
                try { localStorage.setItem('proxion_bridge_actor::' + clientDid, st.webid); } catch { /* private mode */ }
            }
            _pendingSendsUi.contextChanged();
            _assetInventory?.sync(); _podCapacity?.sync(); _podStorage.sync();
            const el = document.getElementById('settings-crossmode-status');
            if (!el) return;
            if (st.ready) el.textContent = st.conflict ? t('crossmode.conflict') : t('crossmode.ready');
            else if (st.reason === 'not_consumer') el.textContent = t('crossmode.notConsumer');
            else if (st.reason === 'identity_failed') el.textContent = t('crossmode.identityFailed');
            else if (st.reason === 'identity_pending') el.textContent = t('crossmode.identityPending');
            else if (st.reason === 'root_mismatch') el.textContent = t('crossmode.rootMismatch');
            else el.textContent = '';
        }
        // Hide realtime-only controls the current transport cannot back (web
        // build: DM and call entry points). No-op in gateway mode.
        applyTransportGating(transport);
        // View switching + sidebar list building (core slice 3). Reassigns the
        // central activeView/messageMap/allMessages/currentRoomMembers via setters;
        // mutate-in-place host maps injected by reference; socket resolved fresh per
        // click. resetDateDivider pokes rendering.state. Instantiated after its
        // module deps (rooms/members/e2e-status/mentions/voice/rendering) exist.
        const {
            renderContacts, openContactThread, openContactByDid, openLocalDmThread, contactByDid,
            addRoomToSidebar, renameRoomInSidebar, populateSidebar, _navigateToThread,
        } = createView({
            getSocket: () => socket,
            setActiveView: (v) => { _resetCallPreview(); _closeImageTools(); _closeReactionPicker(); _resetEditing(); _resetTyping(); closeContactProfile(); _referenceViewRevision++; _stashWebRoom(); closePinPanel(); activeView = v; _applyCrossModeThreadGating(); },
            setMessageMap: (m) => { messageMap = m; },
            setAllMessages: (a) => { allMessages = a; },
            setCurrentRoomMembers: (c) => { currentRoomMembers = c; },
            getAllMessages: () => allMessages,
            getPeerDidToCertId: () => peerDidToCertId, getThreadNames: () => _threadNames,
            getCertCapableContacts: () => certCapableContacts,
            getRoomInviteUrls: () => roomInviteUrls, getRoomCreatorOf: () => roomCreatorOf,
            getUnreadCounts: () => unreadCounts, getMutedThreads: () => mutedThreads,
            updateE2EStatus: _updateE2EStatus,
            updateIdentityFingerprint: _updateIdentityFingerprint, closeMentionDropdown,
            updateSidebarBadge, sendUpdateLastRead: _sendUpdateLastRead, loadRoomHistory,
            closeSidebar, updateDisappearBanner, requestRoomMembers, renderMembersPanel,
            updateVoiceChannels: (id) => voice.updateVoiceChannels(id),
            openSidebarCtx, resetDateDivider: () => { rendering.state._lastRenderedDate = null; rendering.resetUnread(); },
            onViewOpened: () => _onViewOpened(),
            getActiveView: () => activeView,
        });
        function _referenceScope() {
            return JSON.stringify([_outgoingScope(), _outgoingGeneration(), _webRoomSessionId()]);
        }
        function _referenceConversation(ref) {
            const row = document.getElementById('nav-' + ref.thread_id), type = row?.dataset.viewType;
            return row && ['dm', 'local_dm', 'room', 'local_room'].includes(type) ? { id: ref.thread_id, type } : null;
        }
        function _notificationConversation(id) {
            const direct = _referenceConversation({ thread_id: id });
            if (direct) return direct;
            // Native push routes can name the peer DID; the sidebar instead
            // names the existing relationship certificate. Resolve only through
            // this account's current contact mapping, never create a new thread.
            const cert = peerDidToCertId[id] || contactByDid(id)?.certificate_id;
            const target = cert && _referenceConversation({ thread_id: cert });
            return target?.type === 'dm' ? { ...target, peer_reference: id } : null;
        }
        async function _resolveReference(ref, view, current) {
            const id = ref.message_id;
            if (!current() || messageMap[id]?.deleted) return null;
            if (['dm', 'local_dm'].includes(view.type)) {
                if (id.startsWith('native:')) {
                    const original = await _loadNativeReplyParent(id);
                    return current() && original && !original.file?.unavailable && typeof original.file?.data_b64 === 'string' ? original : null;
                }
                const record = await dmHistoryGet(id);
                const cached = record && { ...record, e2e: false };
                if (!current() || messageMap[id]?.deleted) return null;
                const loaded = messageMap[id], message = loaded?.thread_id === view.id && !isSealedCopy(loaded, true) && !isUndecryptable(loaded.content) ? loaded : cached;
                return message?.thread_id === view.id && !message.deleted && !isSealedCopy(message, true) && !isUndecryptable(message.content)
                    && !message.file?.unavailable ? { ...message, local: true } : null;
            }
            const cached = messageMap[id];
            if (_isPodRoomView(view)) {
                if (navigator.onLine === false) return cached?.thread_id === view.id && !cached.deleted ? cached : null;
                const rec = crossRooms?.isPodRoom(view.id) ? crossRooms.list().find(room => room.roomId === view.id) : _podPinRoom(view);
                if (!rec) return null;
                const target = ref.reference_target || cached?.iri
                    || ((ref.timestamp || cached?.pod_ts || cached?.timestamp) ? messageIriAt(rec.container, id, ref.timestamp || cached.pod_ts || cached.timestamp) : null);
                const parsed = target && pinTarget(rec.container, target);
                if (parsed?.message_id !== id) return null;
                const result = crossRooms?.isPodRoom(view.id) ? await crossRooms.readPinMessage(view.id, target)
                    : await podReadPinnedMessageAt(rec.container, target, rec.owner, current);
                if (!current()) return null;
                return result?.ok && result.message?.message_id === id && !result.message.deleted
                    ? { ...result.message, thread_id: view.id, local: true } : null;
            }
            if (cached?.thread_id === view.id && !cached.deleted) return cached;
            if (!socket || socket.readyState !== WebSocket.OPEN) return null;
            socket.send(JSON.stringify({ cmd: 'get_message', message_id: id }));
            // Bound one existing gateway lookup; no history backfill or guessed
            // destination. Every wait remains tied to this view revision.
            for (let attempt = 0; attempt < 20 && current(); attempt++) {
                const message = messageMap[id];
                if (message?.thread_id === view.id) return message.deleted ? null : message;
                await new Promise(resolve => setTimeout(resolve, 200));
            }
            return null;
        }
        const _referenceNavigation = createReferenceNavigation({ getScope: _referenceScope, getView: () => activeView,
            getViewRevision: () => _referenceViewRevision, findConversation: _referenceConversation,
            openConversation: target => {
                document.getElementById('nav-' + target.id)?.click();
                return activeView?.id === target.id && activeView?.type === target.type;
            },
            resolveMessage: _resolveReference,
            revealMessage: (message, view, current) => {
                if (!current() || messageMap[message.message_id]?.deleted) return null;
                if (messageMap[message.message_id]) {
                    Object.assign(messageMap[message.message_id], message);
                    for (const row of allMessages) if (row.message_id === message.message_id) Object.assign(row, message);
                }
                if (!allMessages.some(row => row.message_id === message.message_id)) rendering.mergeOlderHistory([message]);
                return current() ? rendering.revealMessage(message.message_id) : null;
            },
            focusMessage: element => jumpToMessage(element, scrollBehavior()),
            onUnavailable: () => showToast(t('file.unavailable')) });
        _forwarding = createForwarding({ getScope: _referenceScope, getSocket: () => socket,
            getView: () => activeView, getViewRevision: () => _referenceViewRevision, sourceFor: _forwardSource,
            getTargets: _forwardTargets, loadSource: _loadForwardSource,
            openDestination: target => {
                const row = document.getElementById('nav-' + target.id);
                (row?.querySelector('[data-roving-target]') || row)?.click();
                return activeView?.id === target.id && activeView?.type === target.type;
            },
            sendCopy: _sendForwardCopy, onUnavailable: () => showToast(t('forward.failed'), 'error') });
        function _resetForwardPanel() {
            _forwarding?.cancel();
            const modal = document.getElementById('forward-modal'); if (modal) modal.style.display = 'none';
            const list = document.getElementById('forward-thread-list'); if (list) list.innerHTML = '';
        }
        // Invite-link carry-through (A4): capture now (survives reload/first-run),
        // consume on the "registered" event via the deep-link confirm modal.
        const invite = createInvite({
            getSocket: () => socket,
            // A ?from= link names a Proxion address, which is a gateway; the
            // browser build has none to add the contact through, so drop it.
            // An invite from this very gateway cannot add anyone either: it is
            // the inviter's own page, opened by someone with no account here.
            onPendingInvite: (addr) => {
                if (!transport.supports('address')) return;
                if (addressIsOnHost(addr, window.location.host)) return;
                _handleDeepLinkUrl('proxion://invite?from=' + encodeURIComponent(addr));
            },
        });
        {
            const _from = invite.capturePendingInvite();
            // Someone with no account on this gateway opened a contact invite
            // (?from=) for its owner: point them at their own app, as the
            // room-link notice does, before they start an account here.
            if (_from && proxionMode !== 'web' && !localStorage.getItem("proxion_display_name")
                    && addressIsOnHost(_from, window.location.host)) {
                const link = window.location.origin + "/?from=" + encodeURIComponent(_from);
                const notice = document.getElementById("ob-invite-notice");
                const text = document.getElementById("ob-invite-notice-text");
                if (notice && text) {
                    text.textContent = t('onboarding.contactInviteElsewhere', { host: window.location.host });
                    notice.hidden = false;
                    document.getElementById("ob-copy-landing-invite")?.addEventListener("click", () => {
                        navigator.clipboard.writeText(link)
                            .then(() => showToast(t('common.copied')))
                            .catch(() => showCopyModal(link));
                    });
                }
            }
        }
        // WebPush subscription (D4): registered with the gateway on connect so
        // messages arrive with the window closed.
        const push = createPush({ getSocket: () => socket });
        // Multi-device linking UX (delegation). Reads identity live; signs certs
        // with the primary's clientDid key; new device stores the relayed cert.
        const pairing = createPairing({
            getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]),
            getSocket: () => socket,
            getClientDid: () => clientDid,
            getIdentityPrivKey: () => _identityPrivKey,
            getGatewayUrl: () => localStorage.getItem('proxion_gateway_url') || WS_URL,
            showToast,
            refreshDevices: () => {
                if (!socket) return;
                socket.send(JSON.stringify({ cmd: 'list_devices' }));   // Linked-Devices UI
                // Refresh our own device-key cache so a JUST-linked device is
                // included in sender self-sync fanout (E5 slice 2). Without this
                // the primary keeps the stale list it fetched on connect (before
                // the new device existed) and never self-syncs to it.
                socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: selfWebId }));
            },
            getHistoryBundle: () => dmHistoryExportRecent(),
            importHistoryBundle: (records, current) => dmHistoryImport(records, { current }),
        });
        _resetPairing = () => pairing.deny();
        // Gateway ownership: claim banner / link and the Settings owner list.
        const ownerClaim = createOwnerClaim({
            send: (msg) => {
                if (!socket || socket.readyState !== WebSocket.OPEN) return false;
                return socket.send(JSON.stringify(msg)) !== false;
            },
            getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]),
            showToast, showConfirm, showPromptModal, t, escHtml,
            initialCode: _ownerClaimCode,
        });
        _resetOwnerClaim = () => ownerClaim.reset();
        let roomCreatorOf = new Set(); // room_ids this user owns
        // room_ids where the owner made this user an admin (room_roles).
        const roomAdminOf = new Set();
        // Resolves when the gateway confirms pod sign-out (pod_disconnected).
        let _podDisconnectWaiter = null;
        // Resolves when the gateway confirms "Delete identity" erased this account.
        let _accountDeleteWaiter = null;
        const _canAdminRoom = (id) => roomCreatorOf.has(id) || roomAdminOf.has(id);
        // Render-cursor state (date divider, scroll-unread counter, older-history
        // in-flight flag): moved to rendering.js (createRendering state). External
        // view-switchers reset the date-divider cursor by writing rendering.state.
        // _reconnectTimer / _reconnectDelay / _pendingOnConnect: moved to connection.js
        // (createConnection state).
        let userPresence = {};  // webid -> { status: "online"|"away"|"busy"|"offline", updated_at: iso_timestamp }
        let dmLastMessages = {};       // thread_id -> { snippet, timestamp }
        let roomLastMessages = {};     // room_id -> { snippet, senderName, timestamp }
        let localDmPeers = {};         // thread_id -> { display_name, peer_webid }
        let peerDidToCertId = {};      // peer DID -> certificate_id (populated by renderContacts)
        let _threadNames = {};         // thread_id -> display_name (for tray unread menu)
        const _announceThrottle = {};  // thread_id -> last SR-announce time (ms)
        // Invitation ids the gateway last listed as still pending (its full list,
        // sent on connect); null until then and in the browser build.
        let _gatewayPendingInvites = null;
        let hiddenDms = new Set(readSidebarPreference('proxion_hidden_dms'));
        if (sidebarPreferenceFailed) showToast(t('common.updateFailed'), 'error');
        localStorage.removeItem("theme"); // stale key from removed light-mode feature
        const _local_rooms = {};
        // R106: rooms we JOINED (they live on the owner's pod). roomId ->
        // { ownerPodRoot, container (Long Chat URL), title, unwatch }. History and
        // sends for these route to the owner's container via the *At pod helpers.
        const _remoteRooms = {};
        let _joinPending = false;      // a ?join= request is awaiting owner approval (pending banner)
        let webRoomAccess = null;     // checks joined-room access without posting
        let webRoomSync = null;        // web build: delivers new room messages from the pod (webrooms.js)
        let _webRoomEpoch = 0;
        let _browserRoomVoice = null;
        const _voicePreparedRooms = new Set();
        const _showRoomApprovalStatus = createRoomApprovalNotice({
            element: document.getElementById('room-approval-status'), translate: t,
            review: () => _activeJoinReview?.(),
        });
        const _webRoomSessionId = () => `${_webRoomEpoch}\n${solidSession.info.isLoggedIn}\n${selfWebId}\n${podStorageRoot()}`;
        function _invalidateWebRoomSession() {
            _browserRoomVoice?.stop();
            _browserRoomVoice = null;
            _voicePreparedRooms.clear();
            if (transport.mode === 'web') voice.leaveVoiceChannel();
            _webRoomEpoch++;
            _assetInventory?.reset(); _podCapacity?.reset(); _podStorage.sync();
            _resetReferencePanels();
            closePinPanel();
            window.proxionWebJoin?.stop();
            _browserFriends?.stop();
            webRoomAccess?.stop();
            webRoomSync?.stop();
        }
        const _podReadLastFetch = {};
        const POD_READ_DEBOUNCE_MS = 30000;

        // Notification-sound toggle: a speaker, crossed out when off (the bell
        // stays reserved for mute).
        const _SVG_SOUND_ON = icon('speaker-wave', { size: 20 });
        const _SVG_SOUND_OFF = icon('speaker-x-mark', { size: 20 });
        // Desktop-notification toggle icons (a monitor; slashed when disabled).
        const _SVG_DESKTOP = icon('desktop', { size: 20 });
        const _SVG_DESKTOP_SLASH = icon('desktop-slash', { size: 20 });
        let soundEnabled = localStorage.getItem("soundEnabled") === "true";
        const soundBtn = document.getElementById("sound-toggle");
        // aria-pressed carries the on/off state the icon shows, like the
        // desktop-notification toggle next to it.
        const _renderSoundBtn = () => {
            soundBtn.innerHTML = soundEnabled ? _SVG_SOUND_ON : _SVG_SOUND_OFF;
            soundBtn.setAttribute("aria-pressed", String(soundEnabled));
        };
        _renderSoundBtn();
        soundBtn.onclick = () => {
            soundEnabled = !soundEnabled;
            localStorage.setItem("soundEnabled", soundEnabled);
            _renderSoundBtn();
        };

        // Desktop/OS notifications are INDEPENDENT of the sound chime (was
        // conflated: muting the chime also silenced visible/push notifications).
        // Default on so first-run users still see notifications.
        let desktopNotifEnabled = localStorage.getItem("desktopNotifEnabled") !== "false";
        const desktopNotifBtn = document.getElementById("desktop-notif-toggle");
        if (desktopNotifBtn) {
            const _renderDesktopBtn = () => {
                desktopNotifBtn.innerHTML = desktopNotifEnabled ? _SVG_DESKTOP : _SVG_DESKTOP_SLASH;
                desktopNotifBtn.setAttribute("aria-pressed", String(desktopNotifEnabled));
            };
            _renderDesktopBtn();
            desktopNotifBtn.onclick = () => {
                desktopNotifEnabled = !desktopNotifEnabled;
                localStorage.setItem("desktopNotifEnabled", desktopNotifEnabled);
                _renderDesktopBtn();
                if (desktopNotifEnabled) {
                    requestNotifPermission().then((perm) => {
                        if (perm === "granted") push.enablePush().then(updatePushStatus);
                    });
                } else {
                    push.disablePush().then(updatePushStatus);
                }
            };
        }

        // Notification permission is asked for once, in context (the first
        // message the user sends), never on connect. The toggle above is the
        // explicit path and works any time.
        function _askNotifInContext() {
            if (!desktopNotifEnabled || typeof Notification === "undefined"
                || Notification.permission !== "default") return;
            try {
                if (localStorage.getItem("notifAskedInContext")) return;
                localStorage.setItem("notifAskedInContext", "1");
            } catch { /* storage blocked: still ask this once */ }
            requestNotifPermission().then((perm) => {
                if (perm === "granted") push.enablePush().then(updatePushStatus);
            });
        }

        // DM history is stored locally (see dmhistory.js). Honor the user's
        // "save DM history" preference and expose a "clear now" control.
        const _dmHistoryPref = localStorage.getItem("dmHistoryEnabled") !== "false";
        dmHistorySetEnabled(_dmHistoryPref);
        const _dmHistToggle = document.getElementById("settings-dm-history-toggle");
        if (_dmHistToggle) {
            _dmHistToggle.checked = _dmHistoryPref;
            _dmHistToggle.onchange = () => {
                localStorage.setItem("dmHistoryEnabled", _dmHistToggle.checked);
                dmHistorySetEnabled(_dmHistToggle.checked);
                _refreshDirectFileCapability();
            };
        }
        // R61: opt-in DM archive to the pod (default OFF).
        const _dmPodArchiveToggle = document.getElementById("settings-dm-pod-archive-toggle");
        if (_dmPodArchiveToggle) {
            _dmPodArchiveToggle.checked = localStorage.getItem("proxion_dm_pod_archive") === "1";
            _dmPodArchiveToggle.onchange = () => {
                localStorage.setItem("proxion_dm_pod_archive", _dmPodArchiveToggle.checked ? "1" : "0");
            };
        }
        const _clearDmHistBtn = document.getElementById("settings-clear-dm-history-btn");
        const _transcriptBtn = document.getElementById('settings-dm-transcript-btn');
        const historySettings = createHistorySettings({ getScope: _referenceScope,
            clearHistory: dmHistoryClearAll, exportTranscript: dmHistoryExportTranscript,
            getAccount: () => boundWebId() || identity.selfAccountDid(),
            saveTranscript: blob => {
                const url = URL.createObjectURL(blob), link = document.createElement('a');
                try {
                    link.href = url;
                    link.download = `proxion-dm-transcript-${new Date().toISOString().slice(0, 10)}.json`;
                    document.body.appendChild(link);
                    link.click();
                } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000); }
            },
            onExportPending: pending => { if (_transcriptBtn) _transcriptBtn.disabled = pending; },
            showConfirm, showToast });
        if (_clearDmHistBtn) _clearDmHistBtn.onclick = historySettings.requestClear;
        if (_transcriptBtn) _transcriptBtn.onclick = historySettings.requestTranscript;

        // playNotificationSound / requestNotifPermission / showOsNotification:
        // moved to notifications.js (createNotifications).

        // Room members panel (toggleMembersPanel / memberHtml / renderMembersPanel)
        // and requestRoomMembers: moved to members.js + rooms.js.

        // ── DM sidebar with last message preview + recency sort ──
        // A contact is a DM conversation (one with no messages yet included),
        // listed once in the DM list rather than again in a list of its own.
        function _mergeContactsIntoDms(contacts) {
            const dms = (contacts || []).filter(c => c.certificate_id).map(c => ({
                cert_id: c.certificate_id, display_name: c.display_name || null,
                peer_webid: c.peer_did || null, local: false,
            }));
            const merged = mergeDmSnapshot(localDmPeers, dms);
            if (dropSupersededContactRows(localDmPeers, contacts) || merged) renderDmSidebar();
        }

        // Give a DM thread that has no name yet the one its peer chose (sent with
        // a message, or on their profile), and show it where the thread is open.
        function _nameDmPeer(id, name) {
            const peer = localDmPeers[id];
            if (!peer || peer.display_name || !name) return;
            peer.display_name = name;
            renderDmSidebar();
            if (activeView?.id === id) {
                activeView.name = name;
                const hdr = document.getElementById("chat-header-name");
                if (hdr) { hdr.textContent = "@ " + name; hdr.title = hdr.textContent; }
                const inp = document.getElementById("message-input");
                if (inp && !inp.disabled) inp.placeholder = t('composer.placeholderDm', { name });
                updatePageTitle();
            }
        }

        // Web build: name a contact from their WebID profile (foaf:name / vcard:fn).
        function _adoptWebProfileName(webid) {
            if (!isPeerPodRootAllowed(peerPodRootFromWebId(webid), podStorageRoot())) return;
            podResolveWebIdName(webid).then((n) => _nameDmPeer(webid, n)).catch(() => {});
        }

        function renderDmSidebar() {
            const list = document.getElementById("dm-list");
            const entries = Object.entries(localDmPeers);
            entries.sort(([idA], [idB]) => {
                const tA = dmLastMessages[idA]?.timestamp || "";
                const tB = dmLastMessages[idB]?.timestamp || "";
                return tB.localeCompare(tA);
            });
            list.innerHTML = "";
            let dmCount = 0;
            entries.forEach(([id, peer]) => {
                if (hiddenDms.has(id)) return;
                dmCount++;
                const name = peer.display_name || dmFallbackName(peer.peer_webid || id);
                const last = dmLastMessages[id];
                // The first inbound DM stores the sender's self-chosen display name
                // as the sidebar identity. That name can copy a trusted contact's,
                // so when one is shown, surface the stable short id inline too.
                const idTag = peer.display_name && didIdTag(peer.peer_webid || id)
                    ? `<span class="dm-item-id id-suffix">·${escHtml(didIdTag(peer.peer_webid || id))}</span>`
                    : "";
                const li = document.createElement("li");
                li.id = `nav-${id}`;
                li.dataset.viewType = peer.cert ? 'dm' : 'local_dm';
                li.className = "dm-item" + (activeView && activeView.id === id ? " active" : "");
                const body = document.createElement("div");
                body.className = "dm-item-body";
                // The named body takes focus (as in the room rows), not the
                // <li>, which also holds the hide button.
                body.setAttribute("role", "button");
                body.setAttribute("data-roving-target", "");
                body.tabIndex = 0;
                const ts = last ? timeAgo(last.timestamp) : "";
                body.innerHTML = `<div class="dm-item-name"><span class="dm-item-label" title="${escHtml(name)}"><bdi>${escHtml(name)}</bdi>${idTag}</span>${ts ? `<span class="dm-item-ts">${ts}</span>` : ""}</div>
                    ${last ? `<div class="dm-item-preview" title="${escHtml(last.snippet)}"><bdi>${escHtml(last.snippet)}</bdi></div>` : ""}`;
                const closeBtn = document.createElement("button");
                closeBtn.className = "dm-close-btn";
                closeBtn.innerHTML = icon('x-mark', { size: 14 });
                closeBtn.title = t('dm.hideConversation');
                closeBtn.setAttribute("aria-label", t('dm.hideConversation'));
                closeBtn.onclick = (e) => { e.stopPropagation(); hideDm(id); };
                li.appendChild(body);
                li.appendChild(closeBtn);
                // A contact's thread (keyed by the relationship cert_id) opens as the
                // contact conversation, the same view the contacts list opens.
                li.onclick = () => peer.cert
                    ? openContactThread({ certificate_id: id, display_name: peer.display_name, peer_did: peer.peer_webid })
                    : openLocalDmThread(id, name, peer.peer_webid);
                li.addEventListener("contextmenu", e => openSidebarCtx(e, id));
                // Mute icon
                const muteIcon = document.createElement("span");
                muteIcon.className = "mute-icon";
                muteIcon.title = t('ui.muted');
                muteIcon.style.display = mutedThreads.has(id) ? "" : "none";
                muteIcon.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" aria-hidden="true" focusable="false" width="14" height="14"><path stroke-linecap="round" stroke-linejoin="round" d="M9.143 17.082a24.248 24.248 0 0 0 3.844.148m-3.844-.148a23.856 23.856 0 0 1-5.455-1.31 8.964 8.964 0 0 0 2.3-5.542m3.155 6.852a3 3 0 0 0 5.667 1.97m1.965-2.277L21 21m-4.225-4.225a23.81 23.81 0 0 0 3.536-1.003 8.967 8.967 0 0 1-2.312-6.022V9A6 6 0 0 0 9.239 3.477L3 3m6.239.477A5.965 5.965 0 0 0 6 9v.75a8.966 8.966 0 0 1-2.312 6.022"/></svg>';
                li.appendChild(muteIcon);
                list.appendChild(li);
                updateSidebarBadge(id);
            });
            if (!dmCount) appendSidebarEmpty(list, "dm-list");
        }

        // The gateway keeps each account's DM with a peer under an id of its own;
        // when it files a send under a different id than ours, move the sidebar
        // entry and the open view to that id so later sends and history agree.
        function adoptDmThreadId(oldId, newId) {
            if (!oldId || !newId || oldId === newId) return;
            if (localDmPeers[oldId]) {
                if (!localDmPeers[newId]) localDmPeers[newId] = localDmPeers[oldId];
                delete localDmPeers[oldId];
            }
            if (activeView && activeView.id === oldId) activeView.id = newId;
            renderDmSidebar();
        }

        const accountTransfer = createAccountTransfer({
            getScope: () => JSON.stringify([_outgoingScope(), _outgoingGeneration(), gatewayHttpBase()]),
            getSocket: () => socket, getUrl: gatewayUrl,
            getHeaders: () => {
                const token = document.querySelector('meta[name="x-api-token"]')?.content;
                return token ? { Authorization: 'Bearer ' + token } : {};
            },
            saveBlob: blob => {
                const url = URL.createObjectURL(blob);
                try {
                    const a = document.createElement('a');
                    a.download = `proxion-export-${new Date().toISOString().slice(0,10)}.json`;
                    a.href = url; a.click();
                } finally { setTimeout(() => URL.revokeObjectURL(url), 10000); }
            },
            onPending: pending => {
                for (const id of ['export-data-btn', 'import-data-btn']) {
                    const button = document.getElementById(id);
                    if (button) button.disabled = pending;
                }
            },
            onFailure: (purpose, status, error) => showToast(t(purpose === 'export'
                ? 'common.exportFailed' : importErrorKey(status, error)), 'error'),
            onImported: result => showToast(t('import.complete', { count: result.counts?.messages || 0 })),
        });
        _resetAccountTransfers = () => accountTransfer.reset();

        // An existing DM thread with this peer, if the sidebar already has one.
        function dmThreadIdForPeer(peerDid) {
            for (const [id, peer] of Object.entries(localDmPeers)) {
                if (id.startsWith("local-") && peer && peer.peer_webid === peerDid) return id;
            }
            return null;
        }

        // The conversation on screen went away (left, removed, deleted, hidden):
        // say what happened and offer the same first actions as the welcome pane.
        function _showThreadClosed(title) {
            closePinPanel();
            const feed = document.getElementById("message-feed");
            if (!feed) return;
            // The conversation is gone: its name and room controls must not stay
            // in the header (they would act on nothing, or on a room we left).
            const hdr = document.getElementById("chat-header-name");
            if (hdr) { hdr.textContent = t('heading.welcome'); hdr.title = ""; }
            _updateHeaderSubtitle();
            for (const id of ["invite-btn", "members-toggle", "integrations-btn", "leave-room-btn", "delete-room-btn",
                "start-call-btn", "start-video-call-btn"]) {
                const b = document.getElementById(id);
                if (b) b.style.display = "none";
            }
            for (const id of ["room-opt-disappear", "room-opt-bans", "room-opt-mute", "room-opt-block", "room-opt-remove-contact"]) {
                const item = document.getElementById(id);
                if (item) item.hidden = true;
            }
            updateDisappearBanner(0);
            _syncRoomOptionsBtn();
            const _mp = document.getElementById("members-panel");
            if (_mp) { _mp.style.display = "none"; _mp.classList.remove("mobile-open"); }
            feed.innerHTML = "";
            feed.appendChild(feedEmptyState({
                title,
                hint: t('empty.orStartNew'),
                actions: [
                    { label: t('control.createRoom'), variant: 'accent', onClick: () => document.getElementById('create-room-btn')?.click() },
                    { label: t('btn.addContact2'), onClick: () => document.getElementById('add-peer-btn')?.click() },
                ],
            }));
        }

        // _updateE2EStatus / _updateIdentityFingerprint / _openVerifyModal:
        // moved to e2e-status.js (createE2EStatus).

        // openLocalDmThread: moved to view.js (createView).

        function hideDm(threadId) {
            hiddenDms.add(threadId);
            localStorage.setItem("proxion_hidden_dms", JSON.stringify([...hiddenDms]));
            _clearUnread(threadId);
            renderDmSidebar();
            if (activeView && activeView.id === threadId) {
                activeView = null; updatePageTitle();
                _showThreadClosed(t('feed.dmHidden'));
            }
        }

        // ── Leave / delete room ──
        // leaveRoom / deleteRoom / transferOwnership: moved to rooms.js (createRooms).

        // Name + DID readout at the top of settings. Re-rendered after the
        // display-name autosave so it never shows a stale name.
        function _renderSettingsDid() {
            const el = document.getElementById("settings-did");
            if (!el) return;
            const _myDid = clientDid || localStorage.getItem("proxion_identity_did") || "";
            const _myName = localStorage.getItem("proxion_display_name") || "";
            // Name plus the same ten-character tag others see next to you in
            // member, contact and DM rows. The full key is on hover; the
            // Proxion address below is the one thing to share.
            const _myTag = didIdTag(_myDid);
            el.title = _myDid;
            el.innerHTML = _myDid
                ? `<span class="text-primary">${escHtml(_myName || t('settings.noNameSet'))}</span><span class="id-suffix">·${escHtml(_myTag)}</span>`
                : escHtml(t('settings.didGenerating'));
        }

        // Settings modal
        document.getElementById("settings-btn").onclick = () => {
            const _gwInput = document.getElementById("settings-gw-url");
            _gwInput.value = localStorage.getItem("proxion_gateway_url") || "ws://127.0.0.1:7474";
            setFieldError(_gwInput, '');
            // A page served by a gateway always connects back to it (the
            // x-gateway-url meta wins over the saved value), so editing the
            // address there would silently do nothing.
            const _servedByGw = !!document.querySelector('meta[name="x-gateway-url"]');
            _gwInput.readOnly = _servedByGw;
            document.getElementById("settings-gw-apply-btn").hidden = _servedByGw;
            const _gwHint = document.getElementById("settings-gw-hint");
            if (_gwHint) _gwHint.hidden = !_servedByGw;
            document.getElementById("settings-display-name").value =
                localStorage.getItem("proxion_display_name") || "";
            setFieldError(document.getElementById("settings-display-name"), '');
            document.getElementById("settings-status-message").value =
                localStorage.getItem("proxion_status_message") || "";
            _renderSettingsDid();
            document.getElementById("settings-proxion-address").textContent =
                localStorage.getItem("proxion_my_address") || "(not connected)";
            // Fetch live status from gateway (will update the pre-populated state)
            if (socket && socket.readyState === WebSocket.OPEN) {
                // Gateway-only reads: the browser build hides the panels they fill.
                if (transport.supports('address')) socket.send(JSON.stringify({cmd: "get_my_address"}));
                if (transport.supports('federation')) socket.send(JSON.stringify({cmd: "pod_status"}));
                if (transport.supports('sessions')) {
                    socket.send(JSON.stringify({cmd: "list_sessions"}));
                    socket.send(JSON.stringify({cmd: "list_devices"}));
                    ownerClaim.requestOwnerDevices();
                }
                blocks.requestBlocks();   // R65: refresh the blocked-users list
            }
            blocks.renderBlockedList();   // R65
            // R91: populate the call-relay inputs from the saved relay, if any.
            try {
                const _r = JSON.parse(localStorage.getItem("proxion_user_relay") || "null") || {};
                const _u = document.getElementById("calls-relay-url");
                const _un = document.getElementById("calls-relay-user");
                const _pw = document.getElementById("calls-relay-pass");
                if (_u) _u.value = _r.url || "";
                if (_un) _un.value = _r.username || "";
                if (_pw) _pw.value = _r.password || "";
                const _tog = document.getElementById("calls-default-relay-toggle");
                if (_tog) _tog.checked = localStorage.getItem("proxion_no_default_relay") !== "1";
                const _stunTog = document.getElementById("calls-public-stun-toggle");
                if (_stunTog) _stunTog.checked = loadPublicStun();
                const _res = document.getElementById("calls-test-result");
                if (_res) _res.style.display = "none";
            } catch (_) {}
            document.getElementById("settings-modal").style.display = "flex";
            _assetInventory?.reset(); _podCapacity?.reset(); _assetInventory?.sync(); _podCapacity?.sync(); _podStorage.sync();
            _pendingSendsUi.refresh();
            // G1: always open with Advanced collapsed (openSettingsToPod re-expands it).
            document.getElementById("settings-advanced").style.display = "none";
            document.getElementById("settings-advanced-toggle").setAttribute("aria-expanded", "false");
            document.getElementById("settings-advanced-caret").textContent = "▾";
            _settingsNav.reset();
            _syncGwApplyBtn();
            _setProfileSaveStatus("");
            // R33: Fetch connectivity + health for settings federation panel.
            // Gateway-only HTTP endpoints: skip in the web build (the panel is
            // hidden there by applyTransportGating) so we do not fire requests
            // that cannot resolve.
            if (window.proxionTransport?.supports('federation'))
            Promise.all([fetch(gatewayUrl('/connectivity')).then(r=>r.json()), fetch(gatewayUrl('/health')).then(r=>r.json())])
              .then(([c, h]) => {
                const el = document.getElementById('settings-federation-status');
                if (!el) return;
                const tick = ok => ok ? '<span class="text-success">&#x2713;</span>' : '<span class="text-danger">&#x2717;</span>';
                const reachable = c.public_url_set || c.relay_capable || c.relay_fallback_active;
                const tx = (k) => escHtml(t(k));
                const reachHow = reachable
                    ? ` <span class="text-muted">${tx(c.upnp_mapped ? 'settings.fed.viaUpnp'
                       : c.relay_fallback_active && !c.public_url_set ? 'settings.fed.viaRelay'
                       : 'settings.fed.manual')}</span>`
                    : ` <span class="text-warning">${tx('settings.fed.notReachable')} <a href="#" id="fix-conn-link" class="link-inherit">${tx('settings.fed.fixThis')}</a></span>`;
                el.innerHTML = [
                    `${tick(reachable)} ${tx('settings.fed.internet')}${reachHow}`,
                    `${tick(h.turn_configured)} ${tx('settings.fed.turn')} ${h.turn_configured ? tx('settings.fed.configured') : `<span class="text-warning">${tx('settings.fed.notSet')}</span>`}`,
                    `${tick(h.pod_available)} ${tx('settings.fed.pod')} ${tx(h.pod_available ? 'settings.fed.connected' : 'settings.fed.offline')}`,
                ].join('<br>');
                document.getElementById('fix-conn-link')?.addEventListener('click', e => {
                    e.preventDefault();
                    sessionStorage.removeItem('proxion_nat_dismissed');
                    _showNatWarning();
                });
              }).catch(() => {});
            // R16.4.2: restore pod connected/disconnected state from localStorage (live pod_status will update)
            {
                const _podOk = localStorage.getItem('proxion_pod_connected') === '1';
                _updateSettingsPodDot(_podOk ? 'connected' : 'none');
                const _scd = document.getElementById('settings-pod-connected');
                const _sdd = document.getElementById('settings-pod-disconnected');
                if (_scd) _scd.style.display = _podOk ? 'block' : 'none';
                if (_sdd) _sdd.style.display = _podOk ? 'none' : 'block';
                const _swe = document.getElementById('settings-pod-webid');
                if (_swe) _swe.textContent = localStorage.getItem('proxion_pod_webid') || '';
            }
            // R18.1.3 + R18.3.3: show Tauri-only section when running as desktop app
            if (window.__TAURI__?.invoke) {
                const tauriSection = document.getElementById('settings-tauri-section');
                if (tauriSection) tauriSection.style.display = '';
                const updatesBtn = document.getElementById('check-updates-btn');
                if (updatesBtn) updatesBtn.style.display = '';
                // Load autostart state
                window.__TAURI__.invoke('plugin:autostart|is_enabled').then(enabled => {
                    const toggle = document.getElementById('settings-autostart-toggle');
                    if (toggle) toggle.checked = !!enabled;
                }).catch(() => {});
            }
            // About: the version from the gateway's well-known document.
            if (window.proxionTransport?.supports('federation')) {
                fetch(gatewayUrl('/.well-known/proxion'))
                    .then(r => r.json())
                    .then(d => {
                        const el = document.getElementById('settings-app-version');
                        if (el && d.gateway_version) el.textContent = d.gateway_version;
                    })
                    .catch(() => {});
            }
        };
        // Settings apply immediately: toggles on change, display name and status
        // autosave (debounced while typing, flushed on change/blur and on close),
        // and the gateway URL through its own Apply button. Done only closes.
        function _setProfileSaveStatus(text) {
            const el = document.getElementById("settings-profile-status");
            if (el) el.textContent = text;
        }
        let _profileSavedTimer = null;
        function _flashProfileSaved() {
            _setProfileSaveStatus(t('settings.saved'));
            clearTimeout(_profileSavedTimer);
            const scope = _referenceScope();
            _profileSavedTimer = setTimeout(() => { if (scope === _referenceScope()) _setProfileSaveStatus(""); }, 2000);
        }
        function _saveDisplayName() {
            const nameInput = document.getElementById("settings-display-name");
            const displayName = nameInput.value.trim();
            // Say why a cleared name is not saved, rather than dropping it silently.
            setFieldError(nameInput, displayName ? '' : t('settings.nameRequired'));
            if (!displayName) return;
            let previousName;
            try { previousName = localStorage.getItem("proxion_display_name") || ""; }
            catch { showToast(t('common.updateFailed')); return false; }
            if (displayName === previousName) return;
            try { localStorage.setItem("proxion_display_name", displayName); }
            catch { showToast(t('common.updateFailed')); return false; }
            document.getElementById("username").innerText = displayName;
            // Queued while offline, so a linked device's later sync does not undo it.
            socketSendOrQueue({cmd: "set_identity", display_name: displayName});
            podWriteProfile({ displayName }).catch(() => {});
            // R100/A1: also publish the name into the standard WebID card so
            // other Solid apps show a name, not an opaque id.
            podEnsureProfileName(displayName).catch(() => {});
            _renderSettingsDid();
            _flashProfileSaved();
        }
        function _saveStatusMessage() {
            const statusMessage = document.getElementById("settings-status-message").value.trim();
            let previousStatus;
            try { previousStatus = localStorage.getItem("proxion_status_message") || ""; }
            catch { showToast(t('common.updateFailed')); return false; }
            if (statusMessage === previousStatus) return;
            try { localStorage.setItem("proxion_status_message", statusMessage); }
            catch { showToast(t('common.updateFailed')); return false; }
            if (socket && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({cmd: "set_presence", status: "online", status_message: statusMessage}));
            }
            _flashProfileSaved();
        }
        const _nameSaver = createDebouncedSaver(_saveDisplayName, 800, globalThis, { getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]) });
        const _statusSaver = createDebouncedSaver(_saveStatusMessage, 800, globalThis, { getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]) });
        _resetProfileSavers = () => { _nameSaver.cancel(); _statusSaver.cancel(); clearTimeout(_profileSavedTimer); _setProfileSaveStatus(""); };
        for (const [id, saver] of [["settings-display-name", _nameSaver], ["settings-status-message", _statusSaver]]) {
            const el = document.getElementById(id);
            el.addEventListener("input", () => saver.schedule());
            el.addEventListener("change", () => { saver.schedule(); saver.flush(); });
            el.addEventListener("blur", () => saver.flush());
        }
        function _closeSettings() {
            _pendingSendsUi.reset();
            _assetInventory?.reset(); _podCapacity?.reset();
            _nameSaver.flush();
            _statusSaver.flush();
            document.getElementById("settings-modal").style.display = "none";
        }
        const _settingsNav = initSettingsNav(document);
        function _savedGwUrl() {
            return localStorage.getItem("proxion_gateway_url") || "ws://127.0.0.1:7474";
        }
        function _syncGwApplyBtn() {
            const input = document.getElementById("settings-gw-url");
            const v = input.value.trim();
            document.getElementById("settings-gw-apply-btn").disabled = !v || v === _savedGwUrl();
            setFieldError(input, '');
        }
        document.getElementById("settings-gw-url").addEventListener("input", _syncGwApplyBtn);
        document.getElementById("settings-gw-apply-btn").onclick = () => {
            const input = document.getElementById("settings-gw-url");
            const newGwUrl = normalizeGatewayUrl(input.value);
            if (!newGwUrl) {
                setFieldError(input, t('settings.gatewayUrlInvalid'));
                input.focus();
                return;
            }
            if (newGwUrl === _savedGwUrl()) return;
            _closeSettings();
            localStorage.setItem("proxion_gateway_url", newGwUrl);
            if (socket) socket.close();
            location.reload();
        };
        document.getElementById("settings-save-btn").onclick = _closeSettings;

        let _addPeerPurpose = 'contact';
        let _addPeerDialogGeneration = 0;
        document.getElementById("add-peer-btn").onclick = () => {
            _resetContactEntry();
            _addPeerDialogGeneration++;
            _addPeerPurpose = 'contact';
            document.getElementById('add-peer-submit-btn').disabled = false;
            document.getElementById("add-peer-input").value = "";
            document.getElementById("add-peer-error").textContent = "";
            document.getElementById("add-peer-modal").style.display = "flex";
            document.getElementById('add-peer-contact-hint').hidden = transport.mode !== 'web';
            document.getElementById('add-peer-contact-hint').textContent = t('contact.browserAddHint');
            document.getElementById('add-peer-title').textContent = t('heading.addPeer');
            document.getElementById('add-peer-submit-btn').textContent = t('btn.add');
            setTimeout(() => document.getElementById("add-peer-input").focus(), 50);
        };

        // copyMyAddress / renderMyQR / shareInviteLink / updateMyAddressBar:
        // moved to address.js (createAddress).

        // renderPendingInvite / acceptFriendRequest / refreshFriendRequestsBadge:
        // moved to friend-requests.js (createFriendRequests).

        // R16.4.2: update the pod status dot in the settings modal header
        // _updateSettingsPodDot: moved to status-banners.js (createStatusBanners).

        function _syncTrayUnread() {
            if (!window.__TAURI__?.invoke) return;
            const contacts = Object.entries(unreadCounts)
                .filter(([, c]) => c > 0)
                .map(([id, count]) => ({ name: _threadNames[id] || id.slice(0, 12), count, thread_id: id }))
                .sort((a, b) => b.count - a.count);
            window.__TAURI__.invoke('update_tray_unread', { contacts }).catch(() => {});
        }

        // renderContacts: moved to view.js (createView).

        // openContactThread: moved to view.js (createView).

        // ---- Room creation ----
        document.getElementById("join-room-btn").onclick = () => {
            document.getElementById("join-room-input").value = "";
            document.getElementById("join-room-error").textContent = "";
            document.getElementById("join-room-modal").style.display = "flex";
            setTimeout(() => document.getElementById("join-room-input").focus(), 50);
        };

        // Room encryption applies to rooms kept in a pod: always in the browser
        // build, on desktop when "Create it in my pod" is ticked.
        // Every kind of room can be end-to-end encrypted: pod rooms with keys in the
        // room container, native rooms with keys carried in room messages.
        let _pendingNativeRoomHistory = 'from_join';
        function _syncRoomE2eRow() {
            for (const id of ["room-e2e-row", "room-e2e-hint"]) document.getElementById(id).hidden = false;
        }
        document.getElementById("create-room-btn").onclick = () => {
            // Reset modal to form state
            document.getElementById("room-create-form").style.display = "";
            document.getElementById("room-invite-result").style.display = "none";
            document.getElementById("room-name-input").value = "";
            { const _ce = document.getElementById("room-create-error"); if (_ce) _ce.textContent = ""; }
            document.getElementById("room-history-toggle").checked = false;
            // Desktop with a pod: offer a pod room browser-build users can join.
            {
                const _row = document.getElementById("room-pod-row");
                const _st = crossMode ? crossMode.state() : null;
                if (_row) _row.hidden = !(crossRooms && _st && _st.ready && _st.started);
                const _pt = document.getElementById("room-pod-toggle");
                if (_pt) { _pt.checked = false; _pt.onchange = _syncRoomE2eRow; }
            }
            document.getElementById("room-e2e-toggle").checked = true;
            _syncRoomE2eRow();
            document.getElementById("room-create-modal").style.display = "flex";
            setTimeout(() => document.getElementById("room-name-input").focus(), 50);
        };

        // The modal body is a <form>: the Create button and Enter both submit it
        // once, and the busy guard below drops any repeat while it is pending.
        document.getElementById("room-create-form").onsubmit = (e) => {
            e.preventDefault();
            const submitBtn = document.getElementById("room-create-submit");
            if (isButtonBusy(submitBtn)) return;
            const name = document.getElementById("room-name-input").value.trim();
            const errEl = document.getElementById("room-create-error");
            if (!name) {
                if (errEl) errEl.textContent = t('room.enterName');
                document.getElementById("room-name-input").focus();
                return;
            }
            if (errEl) errEl.textContent = "";
            const historyMode = document.getElementById("room-history-toggle").checked ? "all" : "none";
            const roomE2e = { e2e: document.getElementById("room-e2e-toggle").checked, history: historyMode === "all" ? "shared" : "from_join" };
            setButtonBusy(submitBtn, t('room.creating'));
            const _podRow = document.getElementById("room-pod-row");
            if (_podRow && !_podRow.hidden && document.getElementById("room-pod-toggle")?.checked) {
                socketSendOrQueue({cmd: "chat_room_create", name: name, pod: true, ...roomE2e});
                return;
            }
            _pendingNativeRoomHistory = roomE2e.history;
            socketSendOrQueue({cmd: "chat_room_create", name: name, history_mode: historyMode, ...roomE2e});
        };


        // copyRoomInviteFromModal / copyRoomInvite / _copyInviteText:
        // moved to rooms.js (createRooms).
        // NOTE: the invite-modal copy/close listeners live inside
        // setupEventListeners() (attachListener is scoped to that function).

        let _membersRoomId = null;
        function showRoomMembers(roomId) {
            _membersRoomId = roomId;
            // Open the members PANEL. The old room-members-modal was replaced by the
            // sidebar panel and its ids (room-members-modal / room-members-list) no
            // longer exist — so this used to throw on the first line and the sidebar
            // "Members" button did nothing. renderMembersPanel fills #members-list
            // from the get_room_members response.
            const panel = document.getElementById("members-panel");
            if (panel) {
                if (window.innerWidth <= 768) panel.classList.add("mobile-open");
                else panel.style.display = "block";
            }
            const list = document.getElementById("members-list");
            if (list) list.innerHTML = inlineNotice(t('members.loading'), "loading");
            if (socket) socket.send(JSON.stringify({cmd: "get_room_members", room_id: roomId}));
            if (_conversationSupports('room-admin')) roomEmoji.requestList(roomId);
        }
        // kickMember: moved to rooms.js (createRooms).

        function updateRoomPreview(roomId) {
            const li = document.getElementById(`nav-${roomId}`);
            if (!li) return;
            const preview = roomLastMessages[roomId];
            const previewEl = li.querySelector(".room-item-preview");
            if (previewEl) {
                // Name and text are isolated (<bdi>): a right-to-left sender
                // name used to flip the whole line ("hello :2 محمد").
                previewEl.textContent = "";
                if (preview) {
                    const part = (s) => { const b = document.createElement("bdi"); b.textContent = s; return b; };
                    if (preview.senderName) previewEl.append(part(preview.senderName), ": ");
                    previewEl.append(part(preview.snippet));
                }
                previewEl.title = previewEl.textContent;
            }
        }

        // A sidebar preview quotes its thread's latest message, so an edit or a
        // delete of that message has to reach it. On delete, fall back to the
        // message before it when the thread is open, else clear the preview.
        function _syncPreviewAfterChange(messageId, newContent) {
            if (!messageId) return;
            for (const [map, isRoom] of [[roomLastMessages, true], [dmLastMessages, false]]) {
                for (const [tid, last] of Object.entries(map)) {
                    if (last.message_id !== messageId) continue;
                    if (newContent != null) {
                        last.snippet = markdownToPlain(newContent).slice(0, 40);
                    } else {
                        const prev = activeView?.id === tid ? allMessages[allMessages.length - 1] : null;
                        // messageMap holds the edited text; allMessages keeps the original.
                        const prevText = prev && (messageMap[prev.message_id]?.content ?? prev.content);
                        if (prevText) {
                            map[tid] = { ...last, message_id: prev.message_id,
                                snippet: markdownToPlain(prevText).slice(0, 40),
                                senderName: prev.from_display_name || last.senderName };
                        } else {
                            delete map[tid];
                        }
                    }
                    if (isRoom) updateRoomPreview(tid); else renderDmSidebar();
                }
            }
        }

        // addRoomToSidebar: moved to view.js (createView).

        // Persistent "pending owner approval" indicator for a ?join= room
        // request. The one-shot join.requestSent toast disappears in a few
        // seconds, but the gateway-free join handshake (webjoin.js, R106) can
        // leave the joiner waiting on the owner for a while, so this stays
        // visible until the request is approved (the room appears), fails, or
        // the user dismisses it. role=status + aria-live=polite means the text
        // is announced the moment the banner becomes visible.
        // In the browser build the requests still waiting are also kept in a
        // WebID-scoped localStorage list ({ room_id, owner }), so the banner comes
        // back after a reload (see _restoreJoinPending).
        function _pendingJoinsRead() {
            try {
                const v = JSON.parse(localStorage.getItem(joinPendingKey(selfWebId)) || '[]');
                return Array.isArray(v) ? v.filter(p => p && typeof p.room_id === 'string') : [];
            } catch (_) { return []; }
        }
        function _pendingJoinsWrite(list) {
            try {
                if (list.length) localStorage.setItem(joinPendingKey(selfWebId), JSON.stringify(list.slice(-20)));
                else localStorage.removeItem(joinPendingKey(selfWebId));
            } catch (_) { /* ignore */ }
        }
        function _showJoinPendingBanner(entry) {
            // An existing member can receive approval before the original drop
            // acknowledgement. A late acknowledgement must not restore Waiting.
            if (entry?.room_id && (_remoteRooms[entry.room_id] || crossRooms?.isPodRoom(entry.room_id))) {
                _clearJoinPendingBanner(entry.room_id);
                return;
            }
            if (entry && entry.room_id && proxionMode === 'web') {
                _pendingJoinsWrite([..._pendingJoinsRead().filter(p => p.room_id !== entry.room_id), entry]);
            }
            _joinPending = true;
            document.getElementById("join-pending-banner")?.classList.add("visible");
        }
        // With a room id, only that request is settled; the banner stays while
        // another one is still waiting.
        function _clearJoinPendingBanner(roomId) {
            if (proxionMode === 'web') {
                const rest = roomId ? _pendingJoinsRead().filter(p => p.room_id !== roomId) : [];
                _pendingJoinsWrite(rest);
                if (rest.length) return;
            }
            if (!_joinPending) return;
            _joinPending = false;
            document.getElementById("join-pending-banner")?.classList.remove("visible");
        }
        // Web build start: show the banner again for requests still pending. The
        // marker in our own pod decides; one that is gone was settled elsewhere.
        async function _restoreJoinPending() {
            const list = _pendingJoinsRead();
            if (!list.length) return;
            const still = [];
            for (const p of list) {
                if (_remoteRooms[p.room_id]) continue;
                if (!p.owner || (await podHasPendingJoin(p.room_id, p.owner)) !== false) still.push(p);
            }
            _pendingJoinsWrite(still);
            if (still.length) {
                _joinPending = true;
                document.getElementById("join-pending-banner")?.classList.add("visible");
            }
        }
        // Backend errors _handle_join_room (gateway.py) can send back for a join
        // attempt; any of these means the request failed, so the pending
        // indicator should clear rather than linger forever.
        const _JOIN_FAILURE_ERRORS = new Set([
            "banned_from_room", "room_full", "invite_expired_or_exhausted",
            "join_rate_limited", "room_not_found", "invalid_code",
        ]);

        // Auto-join from URL ?join=CODE
        (function checkAutoJoin() {
            const params = new URLSearchParams(window.location.search);
            let code = params.get("join");
            // In the browser build, signing in is an OIDC redirect that strips the
            // ?join= param, so an invitee's join would be lost. Stash the code on the
            // first load and pick it back up after the round-trip.
            // The stash expires after a day (readPendingJoin), so a link
            // opened long ago is not joined when the user finally sets up here.
            if (code) stashPendingJoin(localStorage, code);
            else code = readPendingJoin(localStorage);
            // No account on this origin yet: the link may have been opened by
            // someone whose Proxion lives on another gateway. Say so on the
            // welcome step (with the link to copy into their own app) and hold
            // the join until they choose to set up here.
            // The browser build has no gateway to be "elsewhere" from: signing in
            // to the pod is the account, and a new pod may not have a name yet.
            const _freshHere = () => proxionMode !== 'web' && !localStorage.getItem("proxion_display_name");
            if (code && _freshHere()) {
                const link = window.location.origin + "/?join=" + encodeURIComponent(code);
                const notice = document.getElementById("ob-invite-notice");
                const text = document.getElementById("ob-invite-notice-text");
                if (notice && text) {
                    text.textContent = t('onboarding.inviteElsewhere', { host: window.location.host })
                        + ' ' + t('onboarding.inviteElsewhereNoBrowser');
                    notice.hidden = false;
                    document.getElementById("ob-copy-landing-invite")?.addEventListener("click", () => {
                        navigator.clipboard.writeText(link)
                            .then(() => showToast(t('common.copied')))
                            .catch(() => showCopyModal(link));
                    });
                }
            }
            if (code) {
                // Wait for socket to be open, then join
                const tryJoin = () => {
                    if (_forwardedRoomInvite && !tabLock.isLeader()) { setTimeout(tryJoin, 1000); return; }
                    if (_freshHere()) { setTimeout(tryJoin, 1000); return; }
                    if (socket && socket.readyState === WebSocket.OPEN) {
                        socket.send(JSON.stringify({cmd: "join_room", code: code}));
                        try { localStorage.removeItem(PENDING_JOIN_KEY); } catch (_) { /* ignore */ }
                        // Clean URL without reload. Keep ?mode= so a reload stays
                        // in the same build (it may be what put us in web mode).
                        const _mode = new URLSearchParams(window.location.search).get("mode");
                        history.replaceState(null, "", window.location.pathname
                            + (_mode ? "?mode=" + encodeURIComponent(_mode) : ""));
                    } else {
                        setTimeout(tryJoin, 300);
                    }
                };
                setTimeout(tryJoin, 500);
            }
        })();

        // socketSendOrQueue / forceReconnect / connect: moved to connection.js
        // (createConnection). Reconnect timers + pending-command queue live there.

        // Pre-processes events asynchronously (E2E decrypt) then delegates to handleEvent.
        // fromPod marks an event that arrived over an untrusted pod drop box (call/DM/
        // join/presence inbox) rather than the authenticated gateway socket. The send
        // path (isE2EEnabled) trusts this key cache, so only the semi-trusted gateway
        // may seed it; a pod-drop key is honoured only once its envelope is verified.
        async function _handleEventAsync(event, fromPod = false) {
            // The pod bridge's own replies (gwpod.js) never reach the app dispatch.
            if (!fromPod && _desktopDirect?.bridge.handleEvent(event)) return;
            if (!fromPod && _nativeDirect?.bridge.handleEvent(event)) return;
            if (!fromPod && _nativeDirectLink.handle(event)) return;
            if (!fromPod && crossMode && crossMode.handleEvent(event)) return;
            if (!fromPod && crossRooms && crossRooms.handleEvent(event)) return;
            if (!fromPod) {
                try {
                    if (_nativeRefs.handleEvent(event)) return;
                    if (await _nativeEdits.handleEvent(event)) return;
                    if (await _nativeMedia.handleEvent(event)) return;
                }
                catch (err) { console.warn('[native-media] recovery pending:', err); return; }
            }
            if (!fromPod && transport.mode !== 'web') {
                event = await _nativeRoomE2e.inbound(event);
                if (!event) return;
            }
            // Cache peer's X25519 pub key from a gateway-delivered DM event only.
            if (!fromPod && event.x25519_pub && event.from_webid) {
                cachePeerPub(event.from_webid, event.x25519_pub);
            }
            // Sealed DM edits, reactions and files (e2e-secondary.js). Opened here,
            // before dispatch, like message text; null means drop the event.
            if (event.type === "message_edited" && !event.pod_change) {
                event = await secondary.openEdit(event);
                if (!event) return;
            } else if (event.type === "reaction_added" || event.type === "reaction_removed") {
                event = await secondary.openReaction(event, event.type === "reaction_added" ? "add" : "remove");
                if (!event) return;
            } else if (event.type === "message" && event.file && sealedState(event) !== "legacy") {
                event = await secondary.openFileMessage(event);
                if (!event || (event._sealedFailed && accountDid)) return;
            } else if (event.type === "file_offer") {
                event = await secondary.openFileOffer(event);
            }
            if (!fromPod && isGatewayDmReceive(event, selfWebId, clientDid)) {
                if (event.type === 'dm_fanout' && event.payload.x25519_pub) {
                    cachePeerPub(event.from_webid + '#' + (event.payload.from_device_id || event.from_webid), event.payload.x25519_pub);
                }
                try { return await _gatewayReceives.receive(event); }
                catch (err) { console.warn('[gateway-dm] receive pending:', err); return false; }
            }
            // Decrypt E2E messages before rendering. Gateway events only: the
            // sender there is the gateway-authenticated identity. Pod-drop DMs are
            // verified and decrypted in webdm.js, and nothing else read from a pod
            // may start a ratchet session under a from_webid it merely claims.
            if (!fromPod && event.type === "message" && event.e2e && event.nonce) {
                const peerId = event.from_webid;
                if (peerId && peerId !== selfWebId && peerId !== clientDid) {
                    try {
                        event.content = await ratchetDecrypt(
                            peerId, event.content, event.nonce,
                            event.msg_num ?? 0, event.ratchet_pub ?? null,
                            event.pn ?? 0, { pqSteps: true, ...pqHeaderFromEnvelope(event) });
                        // A sealed edit/reaction/file payload is never message text.
                        if (isSealedPlain(event.content)) throw new E2EDecryptError('sealed payload');
                        event.e2e = false; // mark decrypted
                        event._persistDm = true; // decrypted E2E DM → cache plaintext for history
                    } catch (err) {
                        // On a DELEGATED (secondary) device, a plain-message E2E DM
                        // is single-sent to the account's PRIMARY key (a peer that
                        // isn't multi-device-aware — e.g. cross-gateway, where device
                        // resolution isn't implemented). This device structurally
                        // can't decrypt it, so drop it silently rather than render
                        // "[could not decrypt]" garbage. The primary handles it.
                        // (Our own per-device copies arrive via dm_fanout, not here.)
                        if (accountDid) return;
                        event.content = err instanceof E2EDecryptError
                            ? '[could not decrypt]'
                            : '[decryption error]';
                        event.e2e = false;
                    }
                } else {
                    // The echo of our own E2E message is sealed to the peer and we
                    // can't open it. Keep the plaintext we sent, or the echo would
                    // replace it with ciphertext (reply, forward, edit, preview).
                    // One this tab did not send (another tab, before tablock.js, or
                    // a cleared feed) comes from the local plaintext cache, else
                    // shows as undecryptable: never as raw ciphertext.
                    const known = event.message_id && messageMap[event.message_id];
                    event.content = (known && !known.e2e)
                        ? known.content
                        : (_dmOutbox.record(event.message_id)?.content ?? (await _cachedDmPlaintext(event.thread_id, event.message_id)) ?? UNDECRYPTABLE);
                    event.e2e = false;
                }
            }
            // Multi-device DM fanout: the gateway relays one envelope per device.
            // Only the envelope addressed to THIS device (to_device_id === clientDid)
            // is ours; decrypt it and convert to a normal message for rendering.
            if (event.type === "dm_fanout") {
                if (event.to_device_id !== clientDid) return; // not for this device
                const p = event.payload || {};
                const fromAcct = event.from_webid;
                const senderDev = p.from_device_id || fromAcct;
                const pid = fromAcct + '#' + senderDev;
                // Gateway fanout is semi-trusted key distribution; a pod-drop fanout
                // is only trusted once webdm has verified its envelope signature.
                if (p.x25519_pub && (!fromPod || event.sender_verified)) cachePeerPub(pid, p.x25519_pub);
                let text = p.content;
                if (p.e2e && p.nonce) {
                    try {
                        // A pod-drop copy may start a session only when webdm
                        // verified its envelope; a gateway copy is authenticated
                        // by the gateway session.
                        text = await ratchetDecrypt(pid, p.content, p.nonce,
                            p.msg_num ?? 0, p.ratchet_pub ?? null, p.pn ?? 0,
                            { allowInit: !fromPod || event.allow_session_init === true,
                                // Pod copies carry the post-quantum handshake; gateway copies
                                // carry only the ratchet step.
                                ...(fromPod ? { pqTransport: true } : { pqSteps: true }), ...pqHeaderFromEnvelope(p),
                                ...(fromPod && event._dmReceiveId ? {
                                    receiveId: event._dmReceiveId, current: event._dmCurrent,
                                } : {}) });
                        if (isSealedPlain(text)) text = '[could not decrypt]';
                    } catch (err) {
                        text = err instanceof E2EDecryptError ? '[could not decrypt]' : '[decryption error]';
                    }
                }
                // Self-sync copy (sent from another of our own devices): the thread
                // is keyed by the PEER, carried in the payload — from_webid would
                // resolve to ourselves. Peer messages use our own cert mapping.
                if (fromPod && typeof event._dmCurrent === 'function' && !event._dmCurrent()) return false;
                // V1 file controls use the verified primary browser-DM adapter.
                // Unsupported fanout copies must not become ordinary chat text.
                if (isDirectFileText(text)) return false;
                const isSelfCopy = fromAcct === selfWebId;
                const threadId = isSelfCopy
                    ? (p.thread_id || peerDidToCertId[p.thread_peer] || p.thread_peer)
                    : (peerDidToCertId[fromAcct] || fromAcct);
                if (fromPod && isUndecryptable(text)) return false;
                const message = {
                    type: "message",
                    message_id: event.message_id,
                    from_webid: fromAcct,
                    from_display_name: isSelfCopy ? (localStorage.getItem('proxion_display_name') || '') : undefined,
                    thread_id: threadId,
                    content: text,
                    e2e: false,
                    reply_to_id: p.reply_to_id || null,
                    timestamp: new Date().toISOString(),
                    // R107: a peer fanout copy carries the sender-signature result; a
                    // self-sync copy is our own message, so leave it unmarked.
                    sender_verified: isSelfCopy ? undefined : !!event.sender_verified,
                    // Persist plaintext locally unless decryption failed.
                    _persistDm: text !== '[could not decrypt]' && text !== '[decryption error]',
                };
                try { if (!(fromPod && event._dmReplay)) handleEvent(message); } catch (err) {
                    if (!fromPod) throw err;
                    console.warn('[webdm] fanout UI failed:', err);
                }
                if (fromPod) return { persisted: await dmHistorySave(message) };

                return;
            }
            handleEvent(event);
        }

        // True for a DM thread (positive evidence only: a room is never guessed).
        function _isDmThread(id) {
            if (!id) return false;
            if (activeView && activeView.id === id) return activeView.type === 'local_dm' || activeView.type === 'dm';
            return !!localDmPeers[id] || Object.values(peerDidToCertId).includes(id);
        }

        // Plaintext already in the feed for a message, or null (sync).
        function _knownPlaintext(messageId) {
            const k = messageId && messageMap[messageId];
            return k && k.e2e !== true && typeof k.content === 'string'
                && !isUndecryptable(k.content) && !isSealedCopy(k, _isDmThread(k.thread_id)) ? k.content : null;
        }

        // This device's plaintext for a message: the feed copy, else the local cache.
        async function _localPlaintext(m) {
            const known = _knownPlaintext(m && m.message_id);
            if (known != null) return known;
            const rec = m && m.message_id ? await dmHistoryGet(m.message_id) : null;
            return rec && typeof rec.content === 'string' ? rec.content : null;
        }

        // A gateway history page with every still-sealed DM body replaced by the
        // plaintext this tab has or the undecryptable placeholder; the cached
        // copies then land through mergeDmLocalHistory.
        function _unsealHistory(messages, threadId) {
            const dm = _isDmThread(threadId);
            return (messages || []).map((m) => unsealCopy(m, { isDm: dm, plaintext: _knownPlaintext(m.message_id) }));
        }

        // Gateway search cannot read E2E DMs: drop its sealed hits and add the
        // matches from this device's DM plaintext cache.
        let _pinsRenderSeq = 0;
        async function _searchWithLocalDms(event, callerCurrent = () => true) {
            const scope = _referenceScope(), current = () => callerCurrent() && scope === _referenceScope();
            const query = String((event && event.query) || '');
            let local = [];
            try { local = await dmHistorySearch(query); } catch (_) { local = []; }
            if (!current()) return null;
            const hits = local.map((r) => ({
                message_id: r.message_id, thread_id: r.thread_id,
                thread_name: _threadNames[r.thread_id] || (localDmPeers[r.thread_id] || {}).display_name || '',
                content: r.content, from_webid: r.from_webid,
                from_display_name: r.from_display_name || '', timestamp: r.timestamp,
            }));
            return {
                ...event,
                results: mergeSearchHits(event && event.results, hits, { isDm: (h) => _isDmThread(h.thread_id) }),
                dm_history_off: !dmHistoryEnabled(),
            };
        }

        // Plaintext this device cached for one of its own DM messages, or null.
        async function _cachedDmPlaintext(threadId, messageId) {
            if (!threadId || !messageId) return null;
            try {
                const rec = (await dmHistoryLoad(threadId)).find((m) => m.message_id === messageId);
                return rec ? rec.content : null;
            } catch (_) { return null; }
        }

        function normalizeRelayThreadId(event) {
            // A relayed room message already names its room; never remap it into
            // a DM thread even if its sender is also a contact.
            if (event.source !== "relay" || event.room_id) return event;
            // A relayed DM carries the SENDER's cert_id, which is meaningless to us:
            // each side holds its own cert_id for the same relationship. Map by the
            // sender's DID to OUR cert_id first so the message lands in the thread we
            // actually opened; only fall back to the carried cert_id if we have no
            // relationship mapping yet.
            const mapped = peerDidToCertId[event.from_webid];
            if (mapped) return { ...event, thread_id: mapped };
            if (event.cert_id) return { ...event, thread_id: event.cert_id };
            return event;
        }

        // A send whose live echo died with the socket (a network blip) comes back
        // in the catch-up history after the reconnect: the gateway stored it, so
        // it was delivered. The browser build's history is this device's own
        // cache, which also holds undelivered sends, so it proves nothing there.
        function _confirmFromHistory(msgs) {
            if (transport.mode === 'web' || !Array.isArray(msgs)) return;
            for (const m of msgs) if (m && m.message_id) _confirmDmSend(m.message_id, { kind: 'history', from: m.from_webid });
        }

        function handleEvent(event) {
            // Multi-device pairing events are handled by the pairing module.
            if ((typeof event.type === "string" && event.type.indexOf("pairing_") === 0)
                || (event.type === "error" && event.cmd?.startsWith("pair_"))) {
                pairing.handleEvent(event);
                return;
            }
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
                    if (activeView && id === activeView.id) _refreshSeenBy();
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
                        && msg.from_webid && msg.from_webid === selfWebId) {
                        const _seq = Date.parse(msg.timestamp);
                        if (Number.isFinite(_seq)) {
                            // Address the day file by the client pod-partition timestamp
                            // (where the message was written), not the echo's clock; the
                            // seq value itself stays the order hint. Joined room writes
                            // to the owner's container.
                            const _seqTs = messageMap[msg.message_id]?.pod_ts || msg.timestamp;
                            const _rr = _remoteRooms[id];
                            (_rr ? podSetChatSeqAt(_rr.container, msg.message_id, _seqTs, _seq)
                                 : podSetLongChatSeq(id, msg.message_id, _seqTs, _seq)).catch(() => {});
                        }
                    }

                    // Auto-add an unknown sender to the DM sidebar: a cross-gateway
                    // relay, or a same-gateway DM whose thread the gateway only
                    // lists (local_dms) at the next connect.
                    const _newLocalDm = msg.source === "local_dm" && !msg.own
                        && msg.from_webid && msg.from_webid !== selfWebId;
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
                    if (msg.message_id?.startsWith('native:') && msg.file && activeView?.id === id) mergeDmLocalHistory(id).catch(() => {});

                    // A contact's DM landing in the open, visible thread is read now:
                    // tell the gateway, which sends the read receipt to the sender.
                    if (activeView && activeView.id === id && activeView.type === "dm" && !msg.own
                        && msg.message_id && msg.from_webid && msg.from_webid !== selfWebId
                        && document.visibilityState === "visible"
                        && socket?.readyState === WebSocket.OPEN) {
                        socket.send(JSON.stringify({cmd: "mark_read", thread_id: id, message_id: msg.message_id}));
                    }
                    // Same for a room, batched: one mark_read a second at most.
                    if (activeView && activeView.id === id && (activeView.type === "local_room" || activeView.type === "room")
                        && !msg.own && msg.message_id && msg.from_webid !== selfWebId) {
                        _markRoomSeen(id, msg.message_id);
                    }

                    // Update unread badges + DM last-message preview. Our own message,
                    // sent from another tab or device, is never unread here.
                    const _fromMe = msg.own || (!!selfWebId && msg.from_webid === selfWebId);
                    if (!_fromMe && (!activeView || activeView.id !== id)) {
                        if (!mutedThreads.has(id)) {
                            unreadCounts[id] = (unreadCounts[id] || 0) + 1;
                            updateSidebarBadge(id);
                        }
                        // Check for @mention. Muted threads stay SILENT — the sound
                        // was previously played regardless of mute, so a muted thread
                        // still pinged on mention (the badge + OS notification below
                        // were already suppressed; the sound was the outlier).
                        const selfName = localStorage.getItem("proxion_display_name") || "";
                        const mentionsMe = (msg.mentions && selfWebId && msg.mentions.includes(selfWebId)) ||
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
                            // Screen readers: announce a message in a thread you're
                            // not viewing (the open thread is covered by role="log").
                            // Throttle to one announcement per thread per 10s so a
                            // burst doesn't flood the SR.
                            const _now = Date.now();
                            if (_now - (_announceThrottle[id] || 0) > 10000) {
                                _announceThrottle[id] = _now;
                                const _threadName = _threadNames[id] || sender;
                                announce(t('a11y.newMessageIn', { name: sender, thread: _threadName }));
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
                        if (hiddenDms.has(id)) { hiddenDms.delete(id); localStorage.setItem("proxion_hidden_dms", JSON.stringify([...hiddenDms])); }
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
                        _statusHost(el).appendChild(badge);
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
                                _statusHost(msgEl).appendChild(b);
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
                case "tunnel_ready": {
                    // R97: gateway is now reachable over HTTPS. Point the QR at the
                    // tunnel URL so a phone can scan it and load the app.
                    _tunnelRequestPending = false;
                    renderMyQR(event.url);
                    // The address and invite links now use the tunnel URL; fetch
                    // them so Copy invite / Copy short link hand out reachable links.
                    if (event.address) {
                        window.proxionAddress = event.address;
                        localStorage.setItem("proxion_my_address", event.address);
                        updateMyAddressBar(event.address);
                    }
                    socketSendOrQueue({ cmd: 'get_my_address' });
                    // Room invite links are rebuilt on the tunnel URL too.
                    socketSendOrQueue({ cmd: 'get_rooms' });
                    const line = document.getElementById('tunnel-status-line');
                    if (line) {
                        line.style.display = 'block';
                        line.textContent = t('tunnel.ready', { url: event.url });
                    }
                    break;
                }
                case "tunnel_status": {
                    if (event.state !== 'starting') _tunnelRequestPending = false;
                    const line = document.getElementById('tunnel-status-line');
                    if (line) {
                        line.style.display = 'block';
                        if (event.state === 'absent') line.textContent = t('tunnel.absent');
                        else if (event.state === 'failed') line.textContent = t('tunnel.failed');
                        else if (event.state === 'stopped') line.textContent = '';
                        else line.textContent = t('tunnel.starting');
                    }
                    break;
                }
                case "link_preview":
                    renderLinkPreview(event);
                    break;
                case "identity":
                    // pub_hex is the gateway's signing key (for pod crypto) — not the user's DID
                    selfPubHex = event.pub_hex || null;
                    turnUrl = event.turn_url;
                    turnSecret = event.turn_secret;
                    // selfWebId stays as clientDid (set at startup); no re-registration needed
                    break;
                case "auth_challenge":
                    _respondToAuthChallenge(event.nonce).catch(() => {});
                    break;
                case "auth_failed":
                    console.warn('[Proxion] Auth failed:', event.reason);
                    break;
                case "registered":
                    _dmCommitV = event.dm_commit_v === 1 ? 1 : 0;
                    _pqDmFields = event.pq_dm_fields === 1;
                    _nativeDirectAccount = event.native_direct_v === 1 && typeof event.native_direct_account === 'string' ? event.native_direct_account : null;
                    _syncNativeDirect();
                    // The gateway's own STUN responder, if it runs one (calls and direct files).
                    fetch(gatewayUrl('/turn-credentials')).then(r => r.json()).then(body => setGatewayStun(body?.stun_urls)).catch(() => {});
                    _nativeMedia.start(event.native_media_v, event.native_chunks_v, event.native_decline_v);
                    queueMicrotask(() => { if (document.getElementById('settings-modal')?.style.display === 'flex') _pendingSendsUi.refresh(); });
                    _nativeEdits.start(event.native_edit_v);
                    _nativeRefs.start(event.native_ref_v, event.native_action_v);
                    _dmOutbox.start();
                    _browserDirectControls?.start().catch(() => {});
                    _browserDirectFiles?.start().catch(() => {});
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
                        if (event.gateway_delegation_cert) localStorage.setItem("proxion_gateway_delegation_cert", JSON.stringify(event.gateway_delegation_cert));
                        else if (String(event.webid || '').startsWith('did:key:')) localStorage.removeItem("proxion_gateway_delegation_cert");
                    } catch (_) {}
                    ownerClaim.onRegistered(event);
                    // Auth is complete — now safe to send all init commands that
                    // require an authenticated socket (they were withheld from onopen).
                    (function _postAuthInit() {
                        if (!socket || socket.readyState !== WebSocket.OPEN) return;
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
                        if (activeView?.type === "dm" && document.getElementById("feed-notice")) {
                            socket.send(JSON.stringify({cmd: "read_dm", cert_id: activeView.id}));
                        }
                        const _podWid = localStorage.getItem("proxion_pod_webid");
                        if (_podWid) socket.send(JSON.stringify({cmd: "link_pod", webid: _podWid}));
                        const _statusMsg = localStorage.getItem("proxion_status_message");
                        if (_statusMsg) socket.send(JSON.stringify({cmd: "set_presence", status: "online", status_message: _statusMsg}));
                        const _rcpts = localStorage.getItem("proxion_receipts_enabled") !== "0";
                        socket.send(JSON.stringify({cmd: "set_receipts_enabled", enabled: _rcpts}));
                        const _prvw = localStorage.getItem("proxion_link_previews_enabled") === "1";
                        socket.send(JSON.stringify({cmd: "set_link_previews_enabled", enabled: _prvw}));
                        socket.send(JSON.stringify({cmd: "pod_status"}));
                        if (crossMode) crossMode.onReconnect();   // pod bridge for WebID contacts
                        // Multi-device: learn our own device list so sends can be
                        // fanned to our other linked devices (sender self-sync).
                        socket.send(JSON.stringify({cmd: "get_peer_device_keys", peer_webid: selfWebId}));
                        // Defer discovery commands 150ms so a flapping connection dies first
                        setTimeout(() => {
                            if (!socket || socket.readyState !== WebSocket.OPEN) return;
                            document.getElementById("room-list").innerHTML = "";
                            // The DM list is not cleared here: the gateway's `dms`
                            // snapshot is merged into it when it arrives.
                            socket.send(JSON.stringify({cmd: "get_rooms"}));
                            socket.send(JSON.stringify({cmd: "get_dms"}));
                            socket.send(JSON.stringify({cmd: "get_identity"}));
                            // The address bar, QR share and invite link all read
                            // my_address; without this they stay empty until
                            // Settings is opened.
                            socket.send(JSON.stringify({cmd: "get_my_address"}));
                            socket.send(JSON.stringify({cmd: "list_friend_requests"}));
                            socket.send(JSON.stringify({cmd: "get_relationships"}));
                            blocks.requestBlocks();   // R65: hydrate block state
                            // D4: subscribe to WebPush so messages arrive with the
                            // window closed (idempotent; no-op until permission is
                            // granted, which is asked for in context, not here).
                            if (desktopNotifEnabled) push.enablePush();
                            // A4: if we arrived via an invite link, add the inviter now
                            // that the socket is registered (routes via confirm modal).
                            invite.consumePendingInvite();
                        }, 150);
                    })();
                    break;
                case "config":
                    // Sync pod state from authoritative gateway truth first
                    if (event.pod_connected) {
                        localStorage.setItem("proxion_pod_connected", "1");
                        if (event.pod_webid) localStorage.setItem("proxion_pod_webid", event.pod_webid);
                        if (event.pod_url)   localStorage.setItem("proxion_css_url", event.pod_url);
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
                        localStorage.removeItem("proxion_pod_connected");
                        const bannerDismissed = localStorage.getItem("proxion_pod_banner_dismissed");
                        // Reopen an unfinished wizard where it was left: no name
                        // (step 1), pod not chosen (4), or pod skipped but not
                        // finished (5 or 6). Finished or linked devices skip it.
                        const _reopen = obReopenStep(localStorage);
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
                case "message_edited": {
                    // Read the original send time BEFORE handleMessageEdited runs,
                    // so we know which UTC day file the Long Chat copy lives in.
                    const _editedTs = messageMap[event.message_id]?.pod_ts || messageMap[event.message_id]?.timestamp;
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
                    if (!event.pod_change && !event.room_sealed && event.thread_id && _editedTs && activeView
                        && activeView.type === "local_room" && activeView.id === event.thread_id) {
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
                    if (_isPodRoomView(activeView)) break;
                    const _pinView = activeView && { ...activeView };
                    const _pinSession = _webRoomSessionId();
                    if (!_pinView || event.thread_id !== ((['dm', 'local_dm'].includes(_pinView.type) ? 'dm:' : 'room:') + _pinView.id)) break;
                    // A sealed DM pin shows this device's plaintext copy or a notice.
                    const _seq = ++_pinsRenderSeq;
                    const _dm = String(event.thread_id || '').startsWith('dm:');
                    unsealList(event.pins, { isDm: () => _dm, lookup: _localPlaintext })
                        .then((pins) => { if (_seq === _pinsRenderSeq && _pinSession === _webRoomSessionId() && activeView?.id === _pinView.id && activeView?.type === _pinView.type) renderPins(pins); });
                    break;
                }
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
                case "reaction_added":
                    handleReactionEvent(event, "add");
                    break;
                case "reaction_removed":
                    handleReactionEvent(event, "remove");
                    break;
                case "read_receipt":
                    if (activeView && event.thread_id === activeView.id) _refreshSeenBy();
                    // R10.2.2: upgrade delivery badge to ✓✓
                    (function() {
                        if (!event.message_id) return;
                        const msgEl = document.querySelector(`[data-message-id="${CSS.escape(event.message_id)}"]`);
                        if (msgEl) {
                            let badge = msgEl.querySelector('.relay-pending-badge, .relay-delivered, .relay-read');
                            // A DM delivered straight away never got a queued badge.
                            if (!badge && messageMap[event.message_id]?.from_webid === selfWebId) {
                                badge = document.createElement("span");
                                _statusHost(msgEl).appendChild(badge);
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
                    if (selfWebId) userPresence[selfWebId] = { status: event.status, updated_at: new Date().toISOString() };
                    break;
                case "rooms":
                    // Re-populate CSS rooms normally; also restore local rooms
                    populateSidebar("room-list", event.rooms.filter(r => !r.local), "room");
                    event.rooms.filter(r => r.local).forEach(r => {
                        // Browser build: a room we joined lives on its owner's pod
                        // and is registered (vetted, watched) from its record.
                        if (r.remote) { _restoreJoinedRoom(r.remote); return; }
                        addRoomToSidebar(r.id, r.name, r.invite_url);
                        roomTopics.set(r.id, r.topic || '');
                        if (r.creator_webid && r.creator_webid === selfWebId) {
                            roomCreatorOf.add(r.id);
                        }
                        _trackRoomSync(r.id);
                    });
                    // Desktop pod rooms are not the gateway's: the rebuild above dropped them.
                    for (const rec of crossRooms?.list() || []) _showPodRoom(rec);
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
                        _nativeRoomE2e.created(event.room_id, { history: _pendingNativeRoomHistory })
                            .catch(err => { console.warn('[room-e2e] could not create room keys:', err); showToast(t('room.keyUnavailable'), 'error'); });
                    }
                    _local_rooms[event.room_id] = { memberWebIds: new Set(selfWebId ? [selfWebId] : []) };
                    addRoomToSidebar(event.room_id, event.name, event.invite_url);
                    _trackRoomSync(event.room_id);
                    // B1: write the canonical room descriptor (owner + members +
                    // Long Chat pointer) as room.json, keeping the legacy fields
                    // (name/code/creator_webid) so existing readers still work. This
                    // is the durable record a gateway rehydrates the room from (B2).
                    if (transport.mode !== 'web' && !event.pod_room) {
                        const _desc = buildRoomDescriptor({
                            roomId: event.room_id, title: event.name, owner: selfWebId,
                            members: [{ webid: selfWebId, role: 'owner' }],
                        });
                        const _full = {
                            ..._desc, name: event.name, code: event.code,
                            creator_webid: selfWebId, created_at: _desc.created,
                        };
                        signRoomDescriptor(_full)
                            .then((signed) => podWriteRoomDescriptor(signed))
                            .catch(() => {});
                    }
                    if (transport.mode !== 'web' && !event.pod_room) _podUpdateRoomIndex(event.room_id, true).catch(() => {});
                    if (transport.mode !== 'web' && !event.pod_room && solidSession.info.isLoggedIn && selfWebId) {
                        podSetContainerAcl(`rooms/${event.room_id}/`, selfWebId, []).catch(() => {});
                        podWriteRoomMembers(event.room_id, [{ webid: selfWebId, role: 'admin' }])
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
                        setTimeout(() => {
                            const li = document.getElementById(`nav-${event.room_id}`);
                            if (li) li.click();
                        }, 50);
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
                        const _homeGw = localStorage.getItem("proxion_gateway_http_url") || "";
                        if (_homeGw && socket?.readyState === WebSocket.OPEN) {
                            socket.send(JSON.stringify({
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
                                    const existing = new Set(allMessages.map(m => m.message_id));
                                    const newMsgs = data.messages.filter(m => !existing.has(m.message_id));
                                    if (!newMsgs.length) return;
                                    allMessages = [...newMsgs, ...allMessages];
                                    newMsgs.forEach(m => { messageMap[m.message_id] = m; });
                                    if (activeView && activeView.id === event.room_id) renderMessages();
                                })
                                .catch(() => {});
                        }
                    }
                    break;
                case "room_history":
                    _confirmFromHistory(event.messages);
                    if (activeView && activeView.id === event.room_id) {
                        const _rhFeed = document.getElementById("message-feed");
                        _rhFeed.setAttribute("aria-busy", "true");
                        const _existingIds = new Set(allMessages.map(m => m.message_id));
                        const _newMsgs = (event.messages || []).filter(m => !_existingIds.has(m.message_id));
                        if (_newMsgs.length > 0) {
                            allMessages = [..._newMsgs, ...allMessages];
                            _newMsgs.forEach(m => { messageMap[m.message_id] = m; });
                            renderMessages();
                        }
                        _refreshSeenBy();
                        _rhFeed.removeAttribute("aria-busy");
                    }
                    break;
                case "room_member_joined":
                    if (_local_rooms[event.room_id]) {
                        _local_rooms[event.room_id].memberWebIds = _local_rooms[event.room_id].memberWebIds || new Set(selfWebId ? [selfWebId] : []);
                        if (event.webid) _local_rooms[event.room_id].memberWebIds.add(event.webid);
                        if (solidSession.info.isLoggedIn && selfWebId) {
                            const members = Array.from(_local_rooms[event.room_id].memberWebIds || []);
                            const others = members.filter(w => w !== selfWebId);
                            podSetContainerAcl(`rooms/${event.room_id}/`, selfWebId, others).catch(() => {});
                        }
                    }
                    if (activeView && activeView.id === event.room_id) {
                        const _jn = event.display_name || resolvePeerName(event.webid);
                        _appendSystemMsg(_jn ? t('room.memberJoined', { name: _jn }) : t('room.someoneJoined'));
                    }
                    // Refresh the member list (panel, @-mentions, header count)
                    // so the newcomer can be seen and moderated right away.
                    if (activeView?.id === event.room_id || _membersRoomId === event.room_id) {
                        requestRoomMembers(event.room_id);
                    }
                    break;
                case "room_member_left":
                    _local_rooms[event.room_id]?.memberWebIds?.delete(event.webid);
                    if (activeView?.id === event.room_id || _membersRoomId === event.room_id) {
                        requestRoomMembers(event.room_id);
                    }
                    break;
                case "dms":
                    mergeDmSnapshot(localDmPeers, event.dms);
                    renderDmSidebar();
                    break;
                case "search_results":
                    _searchWithLocalDms(event).then(renderSearchResults);
                    break;
                case "voice_invite":
                    // Group channel: if we're in a voice channel, auto-answer offers
                    // from channel peers instead of showing the 1:1 ringing banner.
                    if (transport.mode !== 'web' && voice.state._inVoiceChannel && event.caller_webid) {
                        voice._addChannelParticipant(event.caller_webid);
                        voice.initWebRTCForPeer(event.caller_webid, event.session_id, false, event.sdp_offer,
                            { session_id: event.session_id, fp_sig: event.fp_sig, fp_signer: event.fp_signer, fp_cert: event.fp_cert })
                            .catch(console.warn);
                    } else {
                        voice.showVoiceBanner(event);
                        const _caller = event.display_name || resolvePeerName(event.caller_webid)
                            || dmFallbackName(event.caller_webid);
                        showOsNotification(t('voice.incomingFrom', { name: _caller }), '');
                    }
                    break;
                case "voice_answer":
                    // Group channel: route the answer to the per-peer connection.
                    if (transport.mode !== 'web' && event.from_webid && voice.state.peerConnections[event.from_webid]) {
                        voice.handleGroupVoiceAnswer(event);
                    } else {
                        voice.handleVoiceAnswer(event);
                    }
                    break;
                case "ice_candidate":
                    // Group channel: route the candidate to the per-peer connection.
                    if (transport.mode !== 'web' && event.from_webid && voice.state.peerConnections[event.from_webid]) {
                        voice.handleGroupIceCandidate(event);
                    } else {
                        voice.handleIceCandidate(event);
                    }
                    break;
                case "voice_hangup":
                    voice.handleVoiceHangup(event);
                    break;
                case "voice_unavailable":
                    voice.handleVoiceUnavailable(event);
                    break;
                case "voice_signal":
                    voice.handleVoiceSignalRelay(event);
                    break;
                case "voice_peer_joined":
                    voice.handleVoicePeerJoined(event);
                    break;
                case "voice_peer_present":
                    voice.handleVoicePeerPresent(event);
                    break;
                case "voice_peer_left":
                    voice.handleVoicePeerLeft(event);
                    break;
                // Cross-gateway voice channel relay deliveries
                case "voice_channel_peer_joined":
                    voice.handleVoicePeerJoined(event);
                    break;
                case "voice_channel_peer_present":
                    voice.handleVoicePeerPresent(event);
                    break;
                case "voice_channel_state":
                    voice.setVoiceChannelState(event.room_id, event.participants);
                    break;
                // R39: chunked file transfer
                case "file_offer":    fileTransfer.handleFileOffer(event); break;
                case "file_accept":   fileTransfer.handleFileAccept(event); break;
                case "file_reject":   fileTransfer.handleFileReject(event); break;
                case "file_chunk":    fileTransfer.handleFileChunk(event); break;
                case "file_complete": fileTransfer.handleFileComplete(event); break;
                case "file_unreachable": fileTransfer.handleFileUnreachable(event); break;
                case "file_chunk_ack":   fileTransfer.handleFileChunkAck(event); break;
                case "file_send_failed": fileTransfer.handleFileSendFailed(event); break;
                case "file_received":    fileTransfer.handleFileReceived(event); break;
                case "peer_discovered":
                    handlePeerDiscovered(event);
                    break;
                case "typing":
                    handleTyping(event);
                    break;
                case "account_deleted":
                    _accountDeleteWaiter?.(true);
                    break;
                case "export_ticket":
                    accountTransfer.handleTicket(event);
                    break;
                case "did_resolved": {
                    const peerDid = event.did;
                    const shortLabel = dmFallbackName(peerDid);
                    const navId = dmThreadIdForPeer(peerDid)
                        || "local-" + peerDid.replace(/[^a-zA-Z0-9]/g, "-");
                    if (!localDmPeers[navId]) {
                        localDmPeers[navId] = { display_name: null, peer_webid: peerDid };
                        renderDmSidebar();
                    }
                    if (solidSession.info.isLoggedIn && selfWebId) {
                        const dmThreadId = event.thread_id || event.dm_room_id || navId;
                        if (dmThreadId) {
                            podSetContainerAcl(`rooms/${dmThreadId}/`, selfWebId, [event.webid || event.did]).catch(() => {});
                        }
                    }
                    openLocalDmThread(navId, shortLabel, peerDid);
                    break;
                }
                case "local_dms": {
                    // Restore local DM threads persisted from previous sessions
                    event.dms.forEach(dm => {
                        localDmPeers[dm.id] = { display_name: dm.name, peer_webid: dm.peer_webid };
                    });
                    renderDmSidebar();
                    _applyThreadCatchUp(event.dms);
                    break;
                }
                case "room_emoji":
                    // R59G: per-room custom emoji list (initial fetch + live updates)
                    roomEmoji.handleRoomEmojiEvent(event);
                    break;
                case "room_rehosted": {
                    // B2: the gateway reconstructed a room we own from our pod
                    // descriptor. Re-establish it in the sidebar if it is not there.
                    if (event.room_id && !document.getElementById('nav-' + event.room_id)) {
                        roomCreatorOf.add(event.room_id);
                        _local_rooms[event.room_id] = { memberWebIds: new Set(selfWebId ? [selfWebId] : []) };
                        addRoomToSidebar(event.room_id, event.name || event.room_id, event.invite_url || '');
                    }
                    break;
                }
                case "room_members": {
                    const roomId = event.room_id, members = event.members;
                    if (typeof roomId !== 'string' || !roomId || !Array.isArray(members)
                        || members.some(member => !member || typeof member.webid !== 'string' || !member.webid
                            || member.display_name != null && typeof member.display_name !== 'string')) break;
                    if (activeView && ['room', 'local_room'].includes(activeView.type) && activeView.id === roomId) {
                        currentRoomMembers = members;
                        renderMembersPanel(members);
                        _updateHeaderSubtitle();
                        // Members arrive after history: refresh the "no messages" hint.
                        const _empty = document.querySelector('#message-feed [data-feed-empty="new-thread"]');
                        if (_empty && allMessages.length === 0) _empty.replaceWith(_newThreadEmptyState());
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
                    if (event.room_id === _membersRoomId) {
                        showRoomMembers(event.room_id);
                    }
                    break;
                case "kicked_from_room": {
                    // Remove room from sidebar and clear view if active
                    const navEl = document.getElementById(`nav-${event.room_id}`);
                    if (navEl) navEl.remove();
                    if (activeView && activeView.id === event.room_id) {
                        activeView = null; updatePageTitle();
                        _showThreadClosed(t('feed.removedFromRoom'));
                    }
                    break;
                }
                case "left_room": {
                    const leftId = event.room_id;
                    roomCreatorOf.delete(leftId);
                    const leftLi = document.getElementById(`nav-${leftId}`);
                    if (leftLi) leftLi.remove();
                    if (activeView && activeView.id === leftId) {
                        activeView = null; updatePageTitle();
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
                    roomCreatorOf.delete(event.room_id);
                    const delLi = document.getElementById(`nav-${event.room_id}`);
                    if (delLi) delLi.remove();
                    if (activeView && activeView.id === event.room_id) {
                        activeView = null; updatePageTitle();
                        _showThreadClosed(t('feed.roomDeletedByOwner', { name: event.room_name || "" }));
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
                    if (activeView && activeView.id === event.room_id) _updateHeaderSubtitle();
                    if (event.by && event.by === selfWebId) showToast(t('roomEdit.saved'));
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
                    if (event.new_owner_did === selfWebId) {
                        roomCreatorOf.add(event.room_id);
                        if (activeView && activeView.id === event.room_id) {
                            document.getElementById("delete-room-btn").style.display = "inline-block";
                        }
                        showToast(t('room.youAreOwner'));
                    } else {
                        roomCreatorOf.delete(event.room_id);
                        if (activeView && activeView.id === event.room_id) {
                            document.getElementById("delete-room-btn").style.display = "none";
                        }
                        showToast(t('room.ownershipTransferred', { name: event.new_owner_name }));
                    }
                    // Owner-only menu items (disappearing, banned members,
                    // integrations) follow the new owner.
                    if (activeView && activeView.id === event.room_id) _syncDisappearOption();
                    break;
                }
                case "ownership_transfer_offer": {
                    showConfirm(
                        t('confirm.ownership.body', { name: event.from_name, room: event.room_name }),
                        () => socket.send(JSON.stringify({cmd: "accept_ownership", room_id: event.room_id})),
                        () => socket.send(JSON.stringify({cmd: "decline_ownership", room_id: event.room_id})),
                        { title: t('confirm.ownership.title'), confirmLabel: t('btn.accept'), cancelLabel: t('btn.decline') }
                    );
                    break;
                }
                case "history": {
                    const tid = event.thread_id;
                    const msgs = _unsealHistory(event.messages, tid);
                    _confirmFromHistory(msgs);
                    const isActive = activeView && activeView.id === tid;
                    const feed = document.getElementById("message-feed");
                    if (isActive) feed.querySelector("#feed-notice")?.remove();
                    // A11y: mark the log busy during a bulk restore so screen
                    // readers don't announce every one of the loaded messages.
                    feed.setAttribute("aria-busy", "true");
                    const isPagination = msgs.length > 0 && isActive && allMessages.length > 0
                        && msgs[msgs.length - 1].timestamp < allMessages[0].timestamp;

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
                    const isActive = activeView && activeView.id === tid;
                    const isPagination = msgs.length > 0 && isActive && allMessages.length > 0
                        && msgs[msgs.length - 1].timestamp < allMessages[0].timestamp;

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
                            const hadMessages = allMessages.length > 0;
                            if (hadMessages) {
                                const firstNew = msgs.find(m => !messageMap[m.message_id]);
                                if (firstNew) rendering.setUnreadBefore(firstNew.message_id);
                            } else {
                                rendering.markUnread(msgs, lastReadTs);
                            }
                            msgs.forEach(m => renderMessage(m));
                            if (!hadMessages) rendering.scrollToUnread();
                            _refreshSeenBy();
                            if (activeView.type === "local_room" || activeView.type === "room") {
                                const lastOther = [...msgs].reverse().find(m => m.message_id && !m.own && m.from_webid !== selfWebId);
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
                case "account_sync":
                    accountSync.apply(event);
                    break;
                case "file_data":
                    // Bytes of a stored room file requested by rendering (get_files).
                    if (event.message_id) {
                        rendering.fillAttachment(event.message_id, event.available ? event.file : null);
                    }
                    break;
                case "message_deleted": {
                    // Original send time, before the local record is dropped: it
                    // says which UTC day file the Long Chat copy lives in.
                    const _deletedTs = messageMap[event.message_id]?.pod_ts || messageMap[event.message_id]?.timestamp;
                    // Drops the element (re-heading a group it led) and leaves a
                    // tombstone in messageMap for replies that quote it.
                    rendering.removeMessage(event.message_id);
                    allMessages = allMessages.filter(m => m.message_id !== event.message_id);
                    _syncPreviewAfterChange(event.message_id, null);
                    dmHistoryDelete(event.message_id);
                    // A bookmark must not outlive the message (local and pod copy).
                    forgetSavedMessage(event.message_id).then(_refreshSavedPanel).catch(() => {});
                    if (!event.pod_change && event.message_id && event.thread_id) {
                        const _isRoom = !!(activeView && activeView.type === 'local_room');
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
                case "my_address":
                    if (event.proxion_address) {
                        window.proxionAddress = event.proxion_address;
                        localStorage.setItem("proxion_my_address", event.proxion_address);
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
                        localStorage.setItem("proxion_gateway_http_url", event.gateway_http_url);
                    }
                    break;
                case "css_connected":
                    if (crossMode) crossMode.requestInfo();
                    localStorage.setItem("proxion_my_address", event.proxion_address || "");
                    localStorage.setItem("proxion_pod_connected", "1");
                    localStorage.removeItem("proxion_pod_setup_skipped");
                    if (event.webid) {
                        socket.send(JSON.stringify({cmd: "link_pod", webid: event.webid}));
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
                        localStorage.removeItem("proxion_pod_connected");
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
                        if (socket?.readyState === WebSocket.OPEN)
                            socket.send(JSON.stringify({ cmd: 'get_relationships' }));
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
                    if (socket?.readyState === WebSocket.OPEN)
                        socket.send(JSON.stringify({ cmd: 'get_relationships' }));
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
                        if (certId && localDmPeers[certId]) {
                            delete localDmPeers[certId];
                            renderDmSidebar();
                        }
                        // Its unread count goes too, or the title and tray keep
                        // counting messages in a row that no longer exists.
                        if (certId) _clearUnread(certId);
                        if (certId && activeView && activeView.id === certId) {
                            activeView = null; updatePageTitle();
                            _showThreadClosed(t('contact.removed'));
                            for (const _id of ["start-call-btn", "start-video-call-btn"]) {
                                const _b = document.getElementById(_id); if (_b) _b.style.display = "none";
                            }
                        }
                        if (socket?.readyState === WebSocket.OPEN)
                            socket.send(JSON.stringify({ cmd: 'get_relationships' }));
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
                    if (socket && socket.readyState === WebSocket.OPEN)
                        socket.send(JSON.stringify({cmd: "get_relationships"}));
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
                        _gatewayPendingInvites = new Set((event.pending || []).map(p => p.invitation_id));
                        document.querySelectorAll("#friend-request-list li.fr-card").forEach(li => {
                            const _iid = li.id.slice(4);
                            if (!_gatewayPendingInvites.has(_iid)) {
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
                case "thread_read":
                    // Read on another tab or device of ours.
                    if (event.thread_id && (unreadCounts[event.thread_id] || unreadMentions.has(event.thread_id)))
                        _clearUnread(event.thread_id);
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
                case "inbox_webhook": {
                    // R77: the gateway handed us a webhook token; point CSS at the
                    // gateway so inbox invites push even with the app closed.
                    if (event.token && _inboxWebhookUrl && !_inboxWebhookSubscribed) {
                        _inboxWebhookSubscribed = true;
                        const sendTo = location.origin + (event.path || '/solid-webhook/') + event.token;
                        subscribeWebhook(_inboxWebhookUrl, sendTo).catch(() => {});
                    }
                    break;
                }
                case "gateway_webid": {
                    // R78 (L2): grant the gateway read on our inbox so it can poll it
                    // and push us even when it is not publicly reachable (behind NAT).
                    if (event.webid && !_gatewayInboxGranted) {
                        _gatewayInboxGranted = true;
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
                    if (crossMode && typeof isAvailable === 'boolean') crossMode.onReconnect();

                    if (isConnected === true) {
                        localStorage.setItem("proxion_pod_connected", "1");
                        if (event.webid)   localStorage.setItem("proxion_pod_webid", event.webid);
                        if (event.pod_url) localStorage.setItem("proxion_css_url", event.pod_url);
                        setPodBanner(false);
                    } else if (isConnected === false && !solidSession.info.isLoggedIn) {
                        localStorage.removeItem("proxion_pod_connected");
                        if (localStorage.getItem("proxion_display_name")) setPodBanner(true);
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
                        if (crossMode && !crossMode.isReady()) crossMode.requestInfo();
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
                case "error": {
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
                    // A refused "Connect a phone": end the status line instead
                    // of leaving the "Opening a secure link" text up behind a toast.
                    if (_tunnelRequestPending && event.message === "gateway_owner_only") {
                        _tunnelRequestPending = false;
                        const _tl = document.getElementById('tunnel-status-line');
                        if (_tl) { _tl.style.display = 'block'; _tl.textContent = t('tunnel.failed'); }
                        break;
                    }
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
                    if (_joinPending && (_JOIN_FAILURE_ERRORS.has(_raw) || _raw.startsWith("No room found with invite code"))) {
                        _clearJoinPendingBanner();
                    }
                    break;
                }
                case "message_fetched": {
                    const m = event.message
                        && unsealCopy(event.message, { isDm: _isDmThread(event.message.thread_id),
                            plaintext: _knownPlaintext(event.message.message_id) });
                    if (!m || m.thread_id !== activeView?.id || messageMap[m.message_id]?.deleted) break;
                    messageMap[m.message_id] = m;
                    // Fill in any placeholders waiting for this message
                    document.querySelectorAll(`.reply-context-loading[data-reply-target="${CSS.escape(m.message_id)}"]`)
                        .forEach(el => {
                            el.classList.remove("reply-context-loading");
                            el.innerHTML = replyQuoteHtml(m);
                        });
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
                                if (socket) socket.send(JSON.stringify({cmd:'revoke_session',session_id:btn.dataset.sessionId}));
                            }, null, { title: t('confirm.revokeSession.title'), confirmLabel: t('confirm.revokeSession.verb'), danger: true });
                        });
                    });
                    break;
                }
                case "session_revoked":
                    showToast(t('session.revoked'), "error");
                    setTimeout(() => { if (socket) socket.close(); }, 1500);
                    break;
                case "peer_device_keys":
                    // Multi-device: cache a peer's per-device E2E keys for DM fanout.
                    _peerDeviceKeys[event.peer_webid] = event.devices || [];
                    _deviceKeyWaiter.resolve(event.peer_webid, event.devices || []);
                    break;
                case "device_xwing_published":
                    if (!event.ok) console.warn('[e2e] gateway did not accept this device\'s X-Wing key');
                    break;
                case "device_roster_changed":
                    // A device just linked/unlinked to our account — refresh our own
                    // device-key cache so sends self-sync to it (E5 slice 2).
                    if (socket) socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: selfWebId }));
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
                case "logout_all_complete":
                    showToast(tn('session.loggedOutOthers', event.revoked_count || 0));
                    break;
                case "pod_auth_error": {
                    if (event.message) console.warn("[Proxion] pod auth error:", event.message);
                    showToast(t('toast.podAuthExpired'), "warning");
                    break;
                }
                case "pod_auth_restored": {
                    showToast(t('pod.credentialsRefreshed'), "success");
                    break;
                }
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
                    if (activeView && (activeView.certId === event.thread_id || activeView.id === event.thread_id) && expBefore) {
                        document.querySelectorAll('#message-feed .message').forEach(el => {
                            const msgId = el.dataset.messageId;
                            const msg = msgId && messageMap[msgId];
                            if (msg && msg.timestamp && isExpired(msg.timestamp, expBefore, expSince)) {
                                el.remove();
                                allMessages = allMessages.filter(m => m.message_id !== msgId);
                                delete messageMap[msgId];
                            }
                        });
                    }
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
                    podWriteWebhook(event.id, {
                        direction: event.direction, bot_name: event.bot_name || "Bot",
                        thread_id: activeView ? activeView.id : "", url: event.url || "",
                        token: event.token || event.secret || "",
                    }).catch(() => {});
                    break;
                case "webhook_deleted":
                    showToast(t('webhook.deleted'));
                    if (event.id) podDeleteWebhook(event.id).catch(() => {});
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
                        btn.addEventListener('click', () => socket && socket.send(JSON.stringify({cmd:'delete_webhook',id:btn.dataset.delWh})));
                    });
                    break;
                }
                case "disappear_timer_updated": {
                    const ms = event.ms || 0;
                    if (activeView && activeView.id === event.room_id) {
                        updateDisappearBanner(ms, event.since);
                        const sel = document.getElementById("disappear-timer-select");
                        if (sel) sel.value = String(ms);
                    }
                    break;
                }
                case "disappear_timer": {
                    if (activeView && event.room_id && event.room_id !== activeView.id) break;
                    const ms2 = event.ms || 0;
                    updateDisappearBanner(ms2, event.since);
                    const sel2 = document.getElementById("disappear-timer-select");
                    if (sel2) sel2.value = String(ms2);
                    break;
                }
                case "member_role_updated": {
                    if (event.room_id && event.webid === selfWebId) {
                        if (event.role === "admin") roomAdminOf.add(event.room_id);
                        else roomAdminOf.delete(event.room_id);
                        if (activeView?.id === event.room_id) _syncDisappearOption();
                    }
                    if (event.room_id && event.webid) {
                        const _rm = currentRoomMembers.find(x => x.webid === event.webid);
                        showToast(t('room.roleUpdated', { webid: _rm?.display_name || event.webid.slice(-12), role: event.role }));
                        if (activeView && activeView.id === event.room_id) {
                            socket && socket.send(JSON.stringify({cmd:"get_room_members", room_id: event.room_id}));
                        }
                    }
                    break;
                }
                case "room_roles": {
                    if (!event.room_id) break;
                    const _wasAdmin = roomAdminOf.has(event.room_id);
                    if ((event.roles || {})[selfWebId] === "admin") roomAdminOf.add(event.room_id);
                    else roomAdminOf.delete(event.room_id);
                    // Re-sync the menu only on a change, since the sync asks for roles again.
                    if (_wasAdmin !== roomAdminOf.has(event.room_id) && activeView?.id === event.room_id) _syncDisappearOption();
                    break;
                }
                case "scheduled_list": {
                    // The gateway lists every pending message of ours; the
                    // picker shows the ones for this conversation.
                    const sp = document.getElementById("scheduled-msgs-list");
                    if (!sp) break;
                    const items = (event.items || []).filter(s => !activeView || s.thread_id === activeView.id);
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
                        btn.addEventListener('click', () => socket && socket.send(JSON.stringify({cmd:'cancel_scheduled',id:btn.dataset.cancelSched})));
                    });
                    break;
                }
                case "message_scheduled":
                case "scheduled_created":
                    scheduledComposer.handleEvent(event);
                    showToast(t('schedule.scheduled'));
                    if (event.id && event.thread_id) {
                        podWriteScheduled(event.id, event.thread_id, event.send_at || '', event.content_preview || '').catch(() => {});
                    }
                    socket?.send(JSON.stringify({ cmd: 'list_scheduled' }));
                    break;
                case "scheduled_cancelled":
                    showToast(t('schedule.cancelled'));
                    if (event.id) podDeleteScheduled(event.id).catch(() => {});
                    socket?.send(JSON.stringify({ cmd: 'list_scheduled' }));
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
                        const btn = d.device_id === selfWebId ? "" :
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
                                socket.send(JSON.stringify({cmd: "revoke_device_and_rekey", device_id: id}));
                                // An error reply (shown as a toast) leaves the row; free the button.
                                setTimeout(() => { if (btn.isConnected) clearButtonBusy(btn); }, 8000);
                            }, null, { title: t('confirm.revokeDevice.title'), confirmLabel: t('confirm.revokeDevice.verb'), danger: true });
                        });
                    });
                    break;
                }
                case "gateway_claimed":
                    try {
                        if (event.gateway_delegation_cert) localStorage.setItem("proxion_gateway_delegation_cert", JSON.stringify(event.gateway_delegation_cert));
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
                    _podDisconnectWaiter?.(true);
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
                    if (socket) {
                        socket.send(JSON.stringify({ cmd: "list_devices" }));
                        socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: selfWebId }));
                    }
                    break;
                case "device_revoked":
                    // Another of our sessions revoked a device: refresh the list and
                    // stop fanning DM copies out to it.
                    if (socket) {
                        socket.send(JSON.stringify({ cmd: "list_devices" }));
                        socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: selfWebId }));
                    }
                    break;
                case "member_banned":
                    _moderationNote(event, event.reason ? 'room.memberBannedReason' : 'room.memberBanned', { reason: event.reason || '' });
                    if (_membersRoomId === event.room_id) showRoomMembers(event.room_id);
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
                            socket.send(JSON.stringify({cmd: "unban_member", room_id: btn.dataset.roomId, webid: btn.dataset.unbanDid}));
                            btn.closest("div").remove();
                        });
                    });
                    break;
                }
                case "message_readers": {
                    // Only the message _refreshSeenBy last asked about (a late
                    // reply for an older message must not put a row back there).
                    if (event.message_id !== _seenByMsgId) break;
                    const msgEl = document.querySelector(`#message-feed [data-message-id="${CSS.escape(event.message_id)}"]`);
                    if (!msgEl) break;
                    const seen = seenByText(event.readers, selfWebId);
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
                case "import_complete":
                    showToast(t('import.completeEvent', { count: event.counts?.messages || 0 }));
                    // Reload relationships and rooms
                    socket.send(JSON.stringify({cmd: 'get_relationships'}));
                    break;
            }
        }

        // handleReactionEvent: moved to reactions.js (createReactions).

        function renderLinkPreview(event) {
            const { message_id, preview } = event;
            const msgEl = document.getElementById(`msg-${message_id}`);
            if (!msgEl) return;
            if (msgEl.querySelector('.link-preview')) return;

            let safeUrl = "";
            try {
                const u = new URL(preview.url);
                if (u.protocol === "https:" || u.protocol === "http:") safeUrl = preview.url;
            } catch (_) {}

            const card = document.createElement("div");
            card.className = "link-preview";
            card.innerHTML = `
                ${preview.image ? `<img src="${escHtml(preview.image)}">` : ''}
                <div class="preview-info">
                    <div class="preview-url">${escHtml(safeUrl ? new URL(safeUrl).hostname : "")}</div>
                    <div class="preview-title">${safeUrl ? `<a href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(preview.title || safeUrl)}</a>` : escHtml(preview.title || "")}</div>
                    ${preview.description ? `<div class="preview-desc">${escHtml(preview.description)}</div>` : ""}
                </div>
            `;
            // Hide an image that fails to load. Not an inline onerror: the
            // gateway CSP (script-src 'self') blocks inline handlers.
            const _img = card.querySelector('img');
            if (_img) _img.onerror = () => { _img.style.display = 'none'; };
            // .message is a flex row (avatar | body), so the card belongs inside
            // the body column, above the reactions, not beside it.
            const body = msgEl.querySelector('.msg-body');
            if (!body) { msgEl.appendChild(card); return; }
            body.insertBefore(card, body.querySelector(':scope > .reactions'));
        }

        // renderReactions: moved to reactions.js (createReactions).

        // showConfirm / showPromptModal: moved to dialogs.js.

        /* Profile Card (B2) — Show user profile popover on avatar click */
        // showProfileCard / profileCardOpenDM / hideProfileCard: moved to profile.js.

        // Close profile card on outside click
        document.addEventListener("click", (e) => {
            const card = document.getElementById("profile-card");
            if (card && !card.contains(e.target) && !e.target.closest("[data-profile-avatar]")) {
                hideProfileCard();
            }
        });

        // handlePresenceUpdate / updatePresence: moved to profile.js (createProfile).

        // togglePicker / addEmoji / removeReaction: moved to reactions.js (createReactions).

        document.addEventListener("click", (e) => {
            const picker = document.getElementById("emoji-picker");
            if (picker && !picker.contains(e.target) && !e.target.classList.contains("react-btn")) {
                picker.style.display = "none";
            }
        });

        function setReply(msgId) {
            const msg = messageMap[msgId];
            if (!msg) return;
            replyingTo = {
                id: msgId,
                // R101.1: the parent's timestamp, so a pod write can build the
                // parent's date-partitioned IRI for sioc:has_reply.
                ts: msg.timestamp || null,
                name: msg.from_display_name || msg.from_webid.slice(0, 8),
                content: replySnippet(msg).slice(0, 60)
            };
            const bar = document.getElementById("reply-bar");
            const text = document.getElementById("reply-text");
            text.innerText = t('msg.replyingTo', { name: replyingTo.name, content: replyingTo.content });
            bar.style.display = "flex";
            document.getElementById("message-input").focus();
        }

        function cancelReply() {
            replyingTo = null;
            document.getElementById("reply-bar").style.display = "none";
        }

        // Web build: what get_local_history answers from (the PodSocket has no
        // gateway store). A DM reads this device's plaintext cache; a room reads
        // the messages it showed when last open, so a reopen inside the pod-read
        // debounce is not blank. Rooms only keep this for the session.
        function _stashWebRoom() {
            if (transport.mode !== 'web' || activeView?.type !== 'local_room' || !allMessages.length) return;
            _webRoomCache[activeView.id] = allMessages.slice(-200).map((m) => ({ ...m }));
        }
        async function _webCachedHistory(threadId, limit) {
            // Only the open thread: an answer for another would count it as unread.
            if (!threadId || !activeView || activeView.id !== threadId) return [];
            if (_isDmThread(threadId)) return (await dmHistoryLoad(threadId, limit || 100)).map((m) => ({ ...m, e2e: false }));
            return (_webRoomCache[threadId] || []).slice(-(limit || 100)).map((m) => ({ ...m }));
        }
        // Web build: the block list, per account, in this browser.
        const _webBlockKey = () => accountDbName('proxion_web_blocks');
        const _webBlockStore = {
            load() {
                try {
                    const v = JSON.parse(localStorage.getItem(_webBlockKey()) || '[]');
                    return Array.isArray(v) ? v.filter((w) => typeof w === 'string') : [];
                } catch (_) { return []; }
            },
            save(list) {
                try { localStorage.setItem(_webBlockKey(), JSON.stringify(list)); } catch (_) { /* private mode */ }
            },
        };

        let _historyTimeout = null;
        function loadLocalHistory(threadId, limit) {
            const feed = document.getElementById("message-feed");
            if (!socket || socket.readyState !== WebSocket.OPEN) {
                // Opening a conversation offline used to leave a blank pane.
                // The reconnect re-requests history, which clears this notice.
                // (The gateway-less web build has no socket by design: its
                // history comes from the pod, so it never shows this.)
                if (window.proxionTransport?.mode === "gateway" && feed && activeView
                    && activeView.id === threadId && !feed.childElementCount) {
                    showFeedNotice(feed, t('feed.offline'));
                }
                return;
            }
            feed.querySelector("#feed-notice")?.remove();
            if (!document.getElementById("history-skeleton")) {
                const skel = document.createElement("div");
                skel.id = "history-skeleton";
                skel.innerHTML = `<div class="skeleton-msg"></div>
                    <div class="skeleton-msg short"></div>
                    <div class="skeleton-msg"></div>`;
                feed.appendChild(skel);
                feed.setAttribute("aria-busy", "true");
                // No history after 10s: swap the skeleton for an error + Retry
                // rather than leaving it pulsing forever.
                clearTimeout(_historyTimeout);
                _historyTimeout = setTimeout(() => {
                    const stale = document.getElementById("history-skeleton");
                    if (!stale) return;
                    stale.remove();
                    feed.setAttribute("aria-busy", "false");
                    showFeedNotice(feed, t('feed.loadFailed'), {
                        retryLabel: t('btn.retry'),
                        // An explicit retry reads the pod now, past the debounce.
                        onRetry: () => {
                            if (!activeView) return;
                            delete _podReadLastFetch[activeView.id];
                            delete _podReadLastFetch['dm:' + activeView.id];
                            loadRoomHistory(activeView.id, limit);
                        },
                    });
                }, 10000);
            }
            socket.send(JSON.stringify({cmd: "get_local_history", thread_id: threadId, limit: limit || 100}));
        }

        // setPodSyncIndicator: moved to status-banners.js (createStatusBanners).

        function loadRoomHistory(threadId, limit) {
            loadLocalHistory(threadId, limit);
            if (!solidSession.info.isLoggedIn) return;
            // A web DM's history is the local cache plus the DM archive, both read
            // by the local_history answer; there is no room log to read for it.
            if (transport.mode === 'web' && _isDmThread(threadId)) return;
            const now = Date.now();
            const last = _podReadLastFetch[threadId] || 0;
            if ((now - last) < POD_READ_DEBOUNCE_MS) return;
            _podReadLastFetch[threadId] = now;
            setPodSyncIndicator(true);
            // A joined room lives on the OWNER's pod (R106): read its Long Chat
            // straight from that container. Our own rooms read from our pod: the
            // px: index (our format) plus the standard Long Chat (what SolidOS /
            // POD-CHAT write into the same container). allSettled so one read
            // failing keeps the other.
            const _remote = _remoteRooms[threadId];
            Promise.allSettled(
                _remote
                    ? [podReadChatRecentAt(_remote.container, 7, threadId, _remote.owner)]
                    : [podReadMessages(threadId), podReadLongChatRecent(threadId)]
            )
                .then((results) => {
                    setPodSyncIndicator(false);
                    // D1: the pod is the durable log, so reconcile pod-authoritative
                    // rather than merely injecting unknown ids. The pod becomes the
                    // base list (its content/edits/deletes win, and foreign messages
                    // from other Solid apps surface); local un-acked sends overlay on
                    // top. If BOTH reads failed we keep the local-first render, so a
                    // pod outage never blanks or reorders the room.
                    let anyOk = false;
                    const podMsgs = [];
                    for (const r of results) {
                        if (r.status === "fulfilled" && Array.isArray(r.value)) {
                            anyOk = true;
                            podMsgs.push(...r.value);
                        }
                    }
                    if (!anyOk) return;
                    // Only reconcile the room actually in view; a slow pod read that
                    // resolves after the user switched rooms must not rewrite the feed.
                    if (!activeView || activeView.id !== threadId) return;
                    allMessages = reconcileRoomHistory(allMessages, podMsgs);
                    Object.keys(messageMap).forEach(k => delete messageMap[k]);
                    for (const m of allMessages) messageMap[m.message_id] = m;
                    renderMessages();
                    _stashWebRoom();
                })
                .catch(() => setPodSyncIndicator(false));
        }

        // R106 room-join callbacks (web mode). Owner approves a request by granting
        // the joiner ACL on the room container; the joiner registers the room, which
        // lives on the owner's pod, and reads/writes it there.

        // How a join request names the requester: their profile name (read from
        // their own WebID, so it cannot be claimed by someone else), else the name
        // they sent, always with the pod host beside it.
        async function _joinRequesterLabel(req) {
            let name = '';
            let deadline;
            try { name = await Promise.race([podResolveWebIdName(req.from_webid),
                new Promise(resolve => { deadline = setTimeout(() => resolve(''), 4000); })]); } catch (_) { /* fall back */ }
            finally { clearTimeout(deadline); }
            if (!name && typeof req.from_display_name === 'string') name = req.from_display_name.slice(0, 64);
            if (name) return nameWithIdTag(name, req.from_webid);
            const tag = didIdTag(req.from_webid);
            const base = dmFallbackName(req.from_webid);
            return tag && tag !== base ? `${base} ·${tag}` : base;
        }

        // The confirm dialog is a single modal, so join prompts are asked one at a
        // time. Resolves 'yes', 'no', or null when the prompt went unanswered (the
        // dialog was taken over by something else, or closed another way), in
        // which case the request stays in the inbox for next time.
        let _joinPromptChain = Promise.resolve();
        let _activeJoinReview = null;
        function _askJoinOnce(message, opts, current = () => true) {
            if (!current()) return Promise.resolve(null);
            if (document.getElementById('confirm-modal')?.style.display === 'flex') return Promise.resolve(null);
            return new Promise((resolve) => {
                let settled = false;
                let iv = null;
                let review = null;
                const done = (v) => { if (settled) return; settled = true; if (iv) clearInterval(iv);
                    if (_activeJoinReview === review) _activeJoinReview = null; resolve(v); };
                showConfirm(message, () => done('yes'), () => done('no'), opts);
                const okBtn = document.getElementById('confirm-ok');
                const ours = okBtn && okBtn.onclick;
                if (!ours) { done(null); return; }
                review = () => { if (okBtn.onclick === ours) okBtn.focus(); };
                _activeJoinReview = review;
                iv = setInterval(() => {
                    const modal = document.getElementById('confirm-modal');
                    if (!current()) {
                        done(null);
                        if (okBtn.onclick === ours && modal?.style.display !== 'none') document.getElementById('confirm-cancel')?.click();
                        return;
                    }
                    if (okBtn.onclick !== ours || !modal || modal.style.display === 'none') done(null);
                }, 500);
            });
        }
        function _queueJoinPrompt(task) {
            const run = _joinPromptChain.then(task, task);
            _joinPromptChain = run.catch(() => {});
            return run;
        }

        // Owner: let `webid` into `roomId`. The descriptor in rooms/ (owner-only)
        // is the member record, so it is updated first and every later approval
        // builds on it; the chat ACL is then rewritten from it, so letting one
        // person in never drops someone approved earlier.
        const _roomVoiceIo = createRoomVoiceIo({
            fetch: (url, options) => solidSession.fetch(url, options),
            getSession: () => ({ id: _webRoomSessionId(), webId: selfWebId, root: podStorageRoot(), ready: !!solidSession.info.isLoggedIn }),
            getSigner: () => ({ privKey: _identityPrivKey, signerDid: clientDid }),
            fetchPeerSigner: podFetchPeerSigner,
        });
        const _ownerMembership = createOwnerMembership({
            read: podReadRoomDescriptorVersion,
            write: podWriteRoomDescriptorVersion,
            getOwnerId: () => selfWebId,
            getSessionId: _webRoomSessionId,
            signDescriptor: (desc) => signRoomDescriptor({
                ...desc, name: desc.title, code: desc.room_id,
                creator_webid: desc.owner, created_at: desc.created,
            }),
            apply: (desc, isCurrent, version) => _applyWebRoomMembers(desc, isCurrent, version),
        });
        async function _applyWebRoomMembers(desc, isCurrent, version) {
            if (!isCurrent()) return false;
            const members = desc.members.filter(m => !m.banned).map(m => m.webid);
            const container = chatRootUrl(podStorageRoot(), desc.room_id);
            if (!(await podGrantChatParticipants(container, desc.owner, members.filter(w => w !== desc.owner), version))) return false;
            if (!isCurrent()) return false;
            // Room keys follow membership: new members get theirs, a removal rotates.
            // A failure here does not hold up the access change; the next sync retries.
            await podRoomKeys.sync(container, members).catch(() => null);
            if (!isCurrent()) return false;
            if (!await _roomVoiceIo.provision(desc, version) || !isCurrent()) return false;
            _voicePreparedRooms.add(desc.room_id);
            return podWriteRoomMembers(desc.room_id, members.map(w => ({ webid: w, role: w === desc.owner ? 'admin' : 'member' })));
        }
        async function _approveWebJoin(webid, roomId, current = () => true) {
            if (!current()) return false;
            const result = await _ownerMembership.update(roomId, (cur) => {
                const existing = (cur.members || []).find(m => m.webid === webid);
                if (existing?.banned) return null;
                return existing ? cur : withMembers(cur, [...(cur.members || []), { webid, role: 'member' }]);
            });
            if (!current() || !result.ok || result.descriptor?.owner !== selfWebId) return false;
            if (result.skipped || !result.descriptor.members.some(m => m.webid === webid && !m.banned)) return null;
            const updated = result.descriptor;
            _local_rooms[roomId] = _local_rooms[roomId] || {};
            _local_rooms[roomId].memberWebIds = new Set(updated.members.filter(m => !m.banned).map(m => m.webid));
            return !!(await window.proxionWebJoin?.sendApproval(webid, roomId, updated.title || ''));
        }

        async function _onWebJoinRequest(req, current = () => true) {
            if (!current()) return false;
            if (!req || !req.room_id || typeof req.from_webid !== 'string' || !/^https?:\/\//.test(req.from_webid)) return true;   // malformed: discard
            const roomId = req.room_id;
            const desc = await podReadRoomDescriptor(roomId);
            if (!current()) return false;
            // Null can mean "not our room" OR "descriptor not readable yet"; keep the
            // request (return false) so a later drain retries instead of dropping it.
            if (!desc) return false;
            if (desc.owner !== selfWebId) return true;
            if (desc.closed) return !!(await window.proxionWebJoin?.sendDecline(req.from_webid, roomId));
            const existing = (desc.members || []).find(m => m.webid === req.from_webid);
            if (existing && existing.banned) return true;
            // Already a member (opened the link again, or a new device): answer
            // without asking the owner a second time.
            if (existing) return _approveWebJoin(req.from_webid, roomId, current);
            return _queueJoinPrompt(async () => {
                if (!current()) return false;
                const who = await _joinRequesterLabel(req);
                if (!current()) return false;
                const answer = await _askJoinOnce(t('join.approvePrompt', { who, room: desc.title || roomId }), {
                    title: t('confirm.joinApprove.title'),
                    confirmLabel: t('confirm.joinApprove.verb'),
                    cancelLabel: t('btn.decline'),
                }, current);
                if (!current()) return false;
                if (answer === null) return false;   // unanswered: keep it for next time
                if (answer === 'no') {
                    return !!(await window.proxionWebJoin?.sendDecline(req.from_webid, roomId));
                }
                const approved = await _approveWebJoin(req.from_webid, roomId, current);
                if (approved === false) return false;
                if (approved !== true) return true;
                showToast(t('join.approved', { who }));
                return true;
            });
        }

        // A joined room's container, vetted: owner_pod_root and long_chat come from
        // attacker-writable places (a public-Append drop, the owner's room.json),
        // so the pod root must pass the SSRF gate and belong to the owner's WebID,
        // and a claimed container is only used when it is same-origin with it.
        function _vetRemoteRoom(roomId, ownerWebId, ownerPodRoot, claimedContainer) {
            if (!roomId || !ownerWebId || !ownerPodRoot) return null;
            if (!isPeerPodRootAllowed(ownerPodRoot, podStorageRoot())) return null;
            if (peerPodRootFromWebId(ownerWebId) !== ownerPodRoot) return null;
            let container = chatRootUrl(ownerPodRoot, roomId);
            if (claimedContainer && claimedContainer !== container && isPeerPodRootAllowed(claimedContainer, podStorageRoot())) {
                try {
                    if (new URL(claimedContainer).origin === new URL(ownerPodRoot).origin) container = claimedContainer;
                } catch (_) { /* malformed long_chat → keep the derived URL */ }
            }
            return container;
        }

        // Add a joined room to the sidebar and start delivering its messages.
        // owner is the room's verified owner: it is passed to the reader so an
        // owner-moderation delete on the owner's pod authenticates.
        function _registerRemoteRoom(roomId, info) {
            const existed = !!_remoteRooms[roomId];
            _remoteRooms[roomId] = { ownerPodRoot: info.ownerPodRoot, container: info.container, title: info.title, owner: info.owner,
                ...(info.membershipId ? { membershipId: info.membershipId } : {}) };
            addRoomToSidebar(roomId, info.title, '');
            _trackRoomSync(roomId);
            webRoomAccess?.track({ roomId, ..._remoteRooms[roomId], ownerPodRoot: info.ownerPodRoot, owned: false });
            return !existed;
        }

        // Watch a room (owned or joined) for new messages from others.
        function _trackRoomSync(roomId) {
            if (!webRoomSync || !roomId) return;
            const rr = _remoteRooms[roomId];
            const root = podStorageRoot();
            if (!rr && !root) return;
            webRoomSync.track({
                roomId,
                container: rr ? rr.container : chatRootUrl(root, roomId),
                owner: rr ? rr.owner : selfWebId,
            });
        }

        // New messages a room watch found. The first read of a room after start
        // is history: only what arrived after the room was last opened counts as
        // unread. Our own messages (from another device) are shown in the open
        // room but never counted.
        function _onRoomPodMessages(roomId, msgs, { initial, changed } = {}) {
            if (changed) { _onRoomPodChanges(roomId, msgs); return; }
            const seenTs = localStorage.getItem("proxion_seen_" + roomId) || '';
            let last = null;
            for (const m of msgs) {
                if (!m || m.deleted || !m.message_id) continue;
                last = m;
                if (messageMap[m.message_id]) {
                    if (m.reactions) {
                        messageMap[m.message_id].reactions = m.reactions;
                        renderReactions(m.message_id);
                    }
                    continue;
                }
                const isOpen = !!(activeView && activeView.id === roomId);
                const own = !!(selfWebId && m.from_webid === selfWebId);
                const msg = { ...m, thread_id: roomId, local: true };
                if (own) {
                    if (isOpen) renderMessage(msg, { live: true });
                    continue;
                }
                if (initial && !isOpen && !(seenTs && String(m.timestamp || '') > seenTs)) continue;
                _handleEventAsync({ ...msg, type: 'message', source: 'room' }, true);
            }
            if (last) {
                roomLastMessages[roomId] = {
                    message_id: last.message_id,
                    snippet: markdownToPlain(parseRoomAttachment(last.content)?.name || last.content || '').slice(0, 40),
                    senderName: (last.from_webid === selfWebId ? localStorage.getItem('proxion_display_name') : last.from_display_name)
                        || dmFallbackName(last.from_webid || ''),
                    timestamp: last.timestamp || new Date().toISOString(),
                };
                updateRoomPreview(roomId);
            }
        }

        // Commit membership to the pod before consuming its approval. Serialize
        // local updates so two accepted rooms cannot overwrite each other.
        const _joinedRooms = createJoinedRoomStore({
            read: podReadJoinedRooms, write: podWriteJoinedRooms,
            readVersion: podReadJoinedRoomsVersion, writeVersion: podWriteJoinedRoomsVersion,
            getWebId: () => selfWebId, storage: localStorage,
            getSessionId: _webRoomSessionId,
        });
        function _listJoinedRooms() { return _joinedRooms.list(); }
        function _updateJoinedRooms(change) { return _joinedRooms.update(change); }

        // Web build: the rooms event lists joined rooms with their record. Vet
        // each one again (the record is ours, but its fields came from a drop).
        function _restoreJoinedRoom(rec) {
            const r = normalizeJoinedRecord(rec);
            if (!r) return;
            const container = _vetRemoteRoom(r.roomId, r.owner, r.ownerPodRoot, r.container);
            if (!container) return;
            _registerRemoteRoom(r.roomId, { ...r, container, title: r.title || r.roomId });
            _clearJoinPendingBanner(r.roomId);
        }

        async function _onWebJoinApproved(appr, current = () => true) {
            if (!current()) return false;
            if (!appr || !appr.room_id || !appr.owner_pod_root) return;
            // owner_pod_root rides in an attacker-writable public-Append join drop, so
            // gate it before any authenticated fetch/watch: refuse a private/loopback
            // host (SSRF), and bind it to the approver — an approver can only vouch for
            // their OWN pod, so the claimed root must match the one derived from their
            // WebID (the approver's WebID is carried as owner_webid).
            if (!isPeerPodRootAllowed(appr.owner_pod_root, podStorageRoot())) return;
            if (!appr.owner_webid || peerPodRootFromWebId(appr.owner_webid) !== appr.owner_pod_root) return;
            // Only honor an approval that matches a join request we actually made
            // (recorded in our own pod at request time). The join inbox is
            // public-Append, so without this an attacker could drop a forged
            // approval and force a room in + make us fetch their pod. Checked BEFORE
            // any fetch of the owner's pod below.
            const pending = await podHasPendingJoin(appr.room_id, appr.owner_webid);
            if (!current()) return false;
            if (pending == null) return false;
            if (!pending) return true;
            const roomId = appr.room_id;
            const desc = await podReadRoomDescriptorAt(appr.owner_pod_root, roomId);
            if (!current()) return false;
            const container = _vetRemoteRoom(roomId, appr.owner_webid, appr.owner_pod_root, desc && desc.long_chat);
            if (!container) return;
            const title = (desc && desc.title) || appr.title || roomId;
            // Remember the room in our own pod, so it is still here after a reload
            // and on our other devices.
            const rec = { roomId, owner: appr.owner_webid, ownerPodRoot: appr.owner_pod_root, container, title, membershipId: crypto.randomUUID() };
            if (!(await _updateJoinedRooms((list) => withJoinedRecord(list, rec)))) return false;
            if (!current()) return false;
            // The request is fulfilled: drop the pending marker so it can't be
            // replayed and doesn't linger in our pod.
            await podDeletePendingJoin(roomId, appr.owner_webid).catch(() => {});
            if (!current()) return false;
            _clearJoinPendingBanner(roomId);
            if (!_registerRemoteRoom(roomId, rec)) return;
            showToast(t('join.joined', { room: title }));
        }

        // Joiner: the owner said no. Only for a request we made (a forged decline
        // could otherwise clear the waiting state for a room we never asked for).
        async function _onWebJoinDeclined(msg, current = () => true) {
            if (!current()) return false;
            if (!msg || !msg.room_id || !msg.owner_webid) return true;
            const pending = await podHasPendingJoin(msg.room_id, msg.owner_webid);
            if (!current()) return false;
            if (pending == null) return false;
            if (!pending) return true;
            podDeletePendingJoin(msg.room_id, msg.owner_webid).catch(() => {});
            _clearJoinPendingBanner(msg.room_id);
            showToast(t('join.declined'));
            return true;
        }

        // Save the descriptor and access rules before exposing the new invite.
        async function _webCreateRoom(roomId, name, { e2e = false, history = 'from_join' } = {}) {
            const desc = buildRoomDescriptor({
                roomId, title: name, owner: selfWebId,
                members: [{ webid: selfWebId, role: 'owner' }],
            });
            const full = { ...desc, name, code: roomId, creator_webid: selfWebId, created_at: desc.created };
            if (!(await podWriteRoomDescriptor(await signRoomDescriptor(full)))) return false;
            if (!(await podSetContainerAcl(`rooms/${roomId}/`, selfWebId, []))) return false;
            // The host chose encryption: without its keys the room is not created.
            if (e2e && !(await podRoomKeys.create(chatRootUrl(podStorageRoot(), roomId), { history })).ok) return false;
            if (!(await podWriteRoomMembers(roomId, [{ webid: selfWebId, role: 'admin' }]))) return false;
            if (!await _roomVoiceIo.provision(desc)) return false;
            _voicePreparedRooms.add(roomId);
            return !!(await podRegisterRoomChat(roomId));
        }

        // Web build room actions behind the PodSocket (leave, delete, members).
        async function _webLeaveRoom(roomId) {
            if (_browserRoomVoice?.state()?.roomId === roomId) voice.leaveVoiceChannel();
            const rr = _remoteRooms[roomId];
            if (!rr) return false;   // an owned room is deleted, not left
            if (!(await _updateJoinedRooms((list) => _remoteRooms[roomId] === rr ? withoutJoinedRecord(list, roomId, rr) : list))) return false;
            if (_remoteRooms[roomId] !== rr) return false;
            webRoomAccess?.untrack(roomId);
            if (webRoomSync) webRoomSync.untrack(roomId);
            delete _remoteRooms[roomId];
            return true;
        }
        async function _webDeleteRoom(roomId) {
            if (!roomCreatorOf.has(roomId) || _remoteRooms[roomId]) return false;
            return _finishWebRoomDeletion(roomId);
        }
        async function _finishWebRoomDeletion(roomId) {
            if (_browserRoomVoice?.state()?.roomId === roomId) voice.leaveVoiceChannel();
            const root = podStorageRoot();
            const result = await _ownerMembership.remove(roomId, () => root === podStorageRoot() && podDeleteOwnedRoom(roomId));
            if (!result.ok) {
                console.warn('[Proxion] Room deletion failed:', roomId, result.reason);
                showToast(t('error.generic'), 'error');
                return false;
            }
            if (webRoomSync) webRoomSync.untrack(roomId);
            delete _local_rooms[roomId];
            return true;
        }
        // Owner: take someone out of a room. The descriptor drops them and the
        // chat ACL is rewritten from it, so their next append is refused.
        async function _webKickMember(roomId, webid) {
            if (!roomCreatorOf.has(roomId) || _remoteRooms[roomId] || webid === selfWebId) return false;
            const result = await _ownerMembership.update(roomId, cur => withMembers(cur, cur.members.filter(m => m.webid !== webid)));
            if (!result.ok || result.descriptor?.owner !== selfWebId) return false;
            const members = result.descriptor.members.filter(m => !m.banned).map(m => m.webid);
            if (_local_rooms[roomId]) _local_rooms[roomId].memberWebIds = new Set(members);
            return !members.includes(webid);
        }
        // Confirmed access removal also removes the durable joined record before
        // closing the room. A failed save stays tracked for a later retry.
        async function _webRemovedFromRoom(roomId) {
            if (_browserRoomVoice?.state()?.roomId === roomId) voice.leaveVoiceChannel();
            const rec = _remoteRooms[roomId], actor = selfWebId;
            if (!rec) return true;
            if (!(await _updateJoinedRooms((list) => _remoteRooms[roomId] === rec ? withoutJoinedRecord(list, roomId, rec) : list))) return false;
            if (selfWebId !== actor || _remoteRooms[roomId] !== rec) return false;
            webRoomAccess?.untrack(roomId);
            if (webRoomSync) webRoomSync.untrack(roomId);
            delete _remoteRooms[roomId];
            _handleEventAsync({ type: 'kicked_from_room', room_id: roomId }, true);
            // Discard failed writes for this revoked membership, so a later
            // rejoin cannot unexpectedly send text queued before removal.
            podQueueList().then(async (entries) => {
                for (const entry of entries) {
                    if (selfWebId !== actor) return;
                    if (entry.room_id === roomId && entry.from_webid === actor) await podQueueRemove(entry.message_id);
                }
            }).catch(() => {});
            return true;
        }
        const _webNameCache = new Map();
        async function _webMemberName(webid) {
            if (webid === selfWebId) return localStorage.getItem('proxion_display_name') || '';
            const known = Object.values(localDmPeers).find(p => p && p.peer_webid === webid && p.display_name);
            if (known) return known.display_name;
            if (!_webNameCache.has(webid)) _webNameCache.set(webid, podResolveWebIdName(webid).catch(() => ''));
            return _webNameCache.get(webid);
        }
        async function _webRoomMembers(roomId) {
            const rr = _remoteRooms[roomId];
            let list = null;
            if (rr) list = await podReadRoomMembersAt(rr.container);
            else {
                // Existing rooms acquire voice resources when their owner opens
                // them. Normal approval/removal reconciliation keeps them current.
                if (!_voicePreparedRooms.has(roomId)) await _ownerMembership.update(roomId, d => d);
                const d = await podReadRoomDescriptor(roomId);
                if (d) list = d.members.filter(m => !m.banned);
            }
            if (!list || !list.length) list = [{ webid: selfWebId, role: 'member' }];
            return Promise.all(list.slice(0, 200).map(async (m) => ({
                webid: m.webid,
                role: m.role,
                display_name: await _webMemberName(m.webid),
                status: m.webid === selfWebId ? 'online' : (userPresence[m.webid]?.status || 'offline'),
            })));
        }

        // Merge locally-cached plaintext DM history over whatever the server/pod
        // returned. E2E DMs are stored server-side as ciphertext the forward
        // ratchet can't re-decrypt, so on reopen they render as ciphertext /
        // "[could not decrypt]"; this replaces those with the plaintext this device
        // cached when it sent/decrypted them. No-op for rooms (dmHistoryLoad → []).
        // Persisted reactions that arrive with a history page (rooms and DMs).
        function _applyHistoryReactions(reactions) {
            if (!Array.isArray(reactions) || !reactions.length) return;
            reactions.forEach(r => {
                // A sealed DM reaction is stored as a token; show the
                // emoji this device learned for it, or nothing.
                const emoji = secondary.translateReaction(r.emoji);
                if (emoji == null) return;
                if (!messageReactions[r.message_id]) messageReactions[r.message_id] = {};
                if (!messageReactions[r.message_id][emoji]) messageReactions[r.message_id][emoji] = [];
                if (!messageReactions[r.message_id][emoji].includes(r.sender_webid)) {
                    messageReactions[r.message_id][emoji].push(r.sender_webid);
                }
            });
            const seen = new Set();
            reactions.forEach(r => {
                if (!seen.has(r.message_id)) { seen.add(r.message_id); renderReactions(r.message_id); }
            });
        }

        async function mergeDmLocalHistory(threadId) {
            if (!threadId || !activeView || activeView.id !== threadId) return;
            const scope = _outgoingScope(), generation = _outgoingGeneration(), view = { ...activeView };
            const current = () => scope === _outgoingScope() && generation === _outgoingGeneration()
                && activeView?.id === threadId && activeView?.type === view.type;
            let local;
            try { local = await dmHistoryLoad(threadId); } catch (_) { return; }
            if (!local || !current()) return;
            // An offline intent is durable before transmission/history writes.
            // Reopening its thread must still show that exact pending record.
            const pendingIds = new Set(local.map(row => row.message_id));
            for (const record of _dmOutbox.pendingRecords(threadId)) if (!pendingIds.has(record.message_id)) local.push(record);
            const context = _nativeEditContext(view);
            if (context) for (const row of local) if (row.native_reply_ref) {
                const resolved = await dmHistoryResolveNativeReply(row.message_id, { ...context, actorWebId: row.native_reply_actor }, { current });
                if (!current()) return;
                if (resolved) Object.assign(row, resolved);
            }
            const nativeState = context ? await dmHistoryNativeState(context, { current }) : [];
            if (!nativeState || !current()) return;
            const deleted = new Set(nativeState.filter(row => row.deletedLocal || row.deletedEveryone).map(row => row.message_id));
            if (context) _removeNativeRows(nativeState, context);
            let changed = false;
            for (const lm of local) {
                if (deleted.has(lm.message_id)) continue;
                const existing = messageMap[lm.message_id];
                if (!existing) {
                    const msg = { ...lm, local: true };
                    messageMap[lm.message_id] = msg;
                    allMessages.push(msg);
                    changed = true;
                } else if (applyLocalRecord(existing, lm)) {
                    changed = true;
                }
            }
            if (changed) {
                allMessages.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
                renderMessages();
            }
            if (context && current()) await _hydrateNativeReactions(context, current);
            // R61: also restore DM history archived to the pod (from any of your
            // devices). Reading your own archive is fine regardless of the write
            // toggle; dedup by message_id against what's already shown.
            mergeDmPodHistory(threadId).catch(() => {});
        }

        // Merge pod-archived DM plaintext into the feed (cross-device restore).
        async function mergeDmPodHistory(threadId) {
            if (!threadId || !solidSession.info.isLoggedIn) return;
            if (!activeView || activeView.id !== threadId) return;
            const now = Date.now();
            const last = _podReadLastFetch['dm:' + threadId] || 0;
            if ((now - last) < POD_READ_DEBOUNCE_MS) return;
            _podReadLastFetch['dm:' + threadId] = now;
            let podMsgs;
            try { podMsgs = await podReadDmMessages(threadId); } catch (_) { return; }
            if (!podMsgs || !podMsgs.length) return;
            if (!activeView || activeView.id !== threadId) return;
            let changed = false;
            for (const pm of podMsgs) {
                if (!messageMap[pm.message_id]) {
                    const msg = { ...pm, local: true };
                    messageMap[pm.message_id] = msg;
                    allMessages.push(msg);
                    changed = true;
                }
            }
            if (changed) {
                allMessages.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
                renderMessages();
            }
        }
        function _podPinRoom(view) {
            const rec = _remoteRooms[view.id];
            if (rec) return rec;
            return roomCreatorOf.has(view.id) && podStorageRoot()
                ? { container: chatRootUrl(podStorageRoot(), view.id), owner: selfWebId } : null;
        }
        async function _readPodPins(view) {
            if (crossRooms?.isPodRoom(view.id)) return crossRooms.readPins(view.id);
            const rec = _podPinRoom(view), session = _webRoomSessionId();
            if (!rec) return { ok: false };
            return podReadPinsAt(rec.container, rec.owner, () => session === _webRoomSessionId());
        }
        async function _savePodPin(view, id, add, pin) {
            const session = _webRoomSessionId(), current = () => session === _webRoomSessionId();
            const timestamp = pin?.message?.timestamp || messageMap[id]?.pod_ts || messageMap[id]?.timestamp;
            if (crossRooms?.isPodRoom(view.id)) return crossRooms.setPin(view.id, id, timestamp, add, pin?.pin_id);
            const rec = _podPinRoom(view);
            if (!rec || rec.owner !== selfWebId || !roomCreatorOf.has(view.id)) return { ok: false, reason: 'forbidden' };
            const descriptor = await podReadRoomDescriptor(view.id);
            if (!current() || !descriptor || descriptor.closed || descriptor.owner !== selfWebId) return { ok: false, reason: 'room_closed' };
            return podSetPinAt(rec.container, id, timestamp, add, rec.owner, pin?.pin_id, current);
        }
        async function _revealPodPin(view, pin) {
            const session = _webRoomSessionId();
            const rec = _podPinRoom(view);
            const result = crossRooms?.isPodRoom(view.id) ? await crossRooms.readPinMessage(view.id, pin.target)
                : rec ? await podReadPinnedMessageAt(rec.container, pin.target, rec.owner, () => session === _webRoomSessionId()) : null;
            if (session !== _webRoomSessionId() || activeView?.id !== view.id || activeView?.type !== view.type) return null;
            if (!result?.ok || !result.message) { showToast(t('pin.loadFailed')); return null; }
            const message = { ...result.message, thread_id: view.id, local: true };
            if (messageMap[message.message_id]) _onRoomPodChanges(view.id, [message]);
            else rendering.mergeOlderHistory([message]);
            return rendering.revealMessage(message.message_id);
        }

        function _isPodRoomView(view) {
            return !!view && view.type === 'local_room' && (transport.mode === 'web'
                || !!_remoteRooms[view.id] || !!crossRooms?.isPodRoom(view.id));
        }

        function _onRoomPodChanges(roomId, messages) {
            for (const incoming of messages) {
                const message = { ...incoming, thread_id: roomId };
                const id = message.message_id;
                const cached = _webRoomCache[roomId];
                if (cached) _webRoomCache[roomId] = message.deleted ? cached.filter(m => m.message_id !== id)
                    : cached.map(m => m.message_id === id ? { ...m, ...message } : m);
                if (activeView?.id === roomId && activeView.type === 'local_room') {
                    const previous = messageMap[id];
                    const edited = previous && (previous.content !== message.content || (previous.revision_id || '') !== (message.revision_id || ''));
                    if (message.deleted && edit.state.editingMsgId === id) cancelEdit(id);
                    if (messageMap[id]) Object.assign(messageMap[id], message);
                    for (const cachedMessage of allMessages) if (cachedMessage.message_id === id) Object.assign(cachedMessage, message);
                    renderReactions(id);
                    if (message.deleted || edited) pinActions.messageChanged(roomId, id);
                    if (message.deleted || edited) _handleEventAsync(message.deleted
                        ? { type: 'message_deleted', message_id: id, thread_id: roomId, pod_change: true }
                        : { type: 'message_edited', message_id: id, thread_id: roomId, new_content: message.content,
                            edited_at: message.edited_at, revision_id: message.revision_id, pod_change: true }, true);
                } else {
                    if (message.deleted) forgetSavedMessage(id).then(_refreshSavedPanel).catch(() => {});
                    if (roomLastMessages[roomId]?.message_id !== id) continue;
                    if (message.deleted) delete roomLastMessages[roomId];
                    else roomLastMessages[roomId].snippet = markdownToPlain(message.content || '').slice(0, 40);
                    updateRoomPreview(roomId);
                }
            }
        }

        async function _savePodVote(view, id, choice, expected = null) {
            const session = _webRoomSessionId(), message = { ...messageMap[id] };
            const revision = expected || await roomPollRevision(message);
            if (session !== _webRoomSessionId()) return { ok: false, reason: 'account_changed' };
            if (!revision) return { ok: false, reason: 'invalid_poll' };
            const result = await _changePodRoomMessage(view, id, { kind: 'vote', content: choice, expectedPollRevision: revision }, message);
            return { ...result, pollRevision: revision };
        }
        async function _savePodRoomEdit(view, id, content, revision) {
            const session = _webRoomSessionId(), message = { ...messageMap[id] };
            const change = { kind: 'edit', content, expectedRevision: revision };
            const result = await _changePodRoomMessage(view, id, change, message);
            if (result.reason !== 'poll_has_votes') return result;
            const current = () => session === _webRoomSessionId() && activeView?.id === view.id && activeView?.type === view.type;
            if (!current()) return { ok: false, reason: 'cancelled' };
            const approved = await new Promise(resolve => showConfirm(t('poll.editResetConfirm'), () => resolve(true), () => resolve(false), {
                title: t('poll.editResetTitle'), confirmLabel: t('btn.save'), danger: true,
            }));
            if (!approved || !current()) return { ok: false, reason: 'cancelled' };
            return _changePodRoomMessage(view, id, { ...change, allowPollReset: true }, message);
        }

        async function _changePodRoomMessage(view, id, change, snapshot = messageMap[id]) {
            const session = _webRoomSessionId();
            const message = snapshot;
            const timestamp = message?.pod_ts || message?.timestamp;
            const current = () => session === _webRoomSessionId();
            let result;
            try {
                if (crossRooms?.isPodRoom(view.id)) result = await crossRooms.changeMessage(view.id, id, timestamp, change);
                else {
                    const remote = _remoteRooms[view.id];
                    const container = remote?.container || chatRootUrl(podStorageRoot(), view.id);
                    const owner = remote?.owner || selfWebId;
                    result = await podChangeMessageAt(container, id, timestamp, change, owner, current);
                }
            } catch { result = { ok: false, reason: 'unavailable' }; }
            if (!current()) return { ok: false, reason: 'account_changed' };
            if (result.ok || (result.reason === 'poll_changed' && result.message)) _onRoomPodChanges(view.id, [{ ...result.message, message_id: id }]);
            else if (result.reason !== 'poll_has_votes') console.warn('[rooms] Message change failed:', result.reason, result.status || 0);
            return result;
        }

        function _deleteConfirmed(view, msgId) {
            if (msgId?.startsWith('native:')) {
                _nativeActions.save(view, msgId, 'delete').then(result => { if (!result.ok) showToast(t('msg.changeFailed')); }); return;
            }
            if (_isPodRoomView(view)) {
                const revision = messageMap[msgId]?.revision_id || '';
                _changePodRoomMessage(view, msgId, { kind: 'delete', expectedRevision: revision })
                    .then(result => { if (!result.ok) showToast(t('msg.changeFailed')); });
            } else socketSendOrQueue({ cmd: 'delete_local_message', message_id: msgId, thread_id: view.id });
        }

        function deleteMsg(msgId) {
            if (!activeView) return;
            const view = { ...activeView };
            showConfirm(t('confirm.deleteMessage'), () => {
                _deleteConfirmed(view, msgId);
            }, null, { title: t('confirm.deleteMessage.title'), confirmLabel: t('confirm.deleteMessage.verb'), danger: true });
        }

        // "Delete for me": remove this message from THIS device only — DOM +
        // in-memory maps + the local plaintext cache. No server command, so the
        // peer keeps their copy. (Deleting from dmhistory means it also won't
        // re-appear via the history merge on the next open.)
        function deleteForMeLocal(msgId) {
            if (!msgId) return;
            if (msgId.startsWith('native:')) {
                const context = _nativeEditContext(activeView), scope = _outgoingScope(), generation = _outgoingGeneration();
                const current = () => scope === _outgoingScope() && generation === _outgoingGeneration();
                if (!context) { showToast(t('msg.changeFailed')); return; }
                return dmHistoryDeleteNativeLocal(msgId, context, { current }).then(async ok => {
                    if (!current()) return;
                    if (ok) await _presentNativeState(context, current); else showToast(t('msg.changeFailed'));
                });
            }
            rendering.removeMessage(msgId);
            allMessages = allMessages.filter(m => m.message_id !== msgId);
            dmHistoryDelete(msgId);
        }

        function toggleSidebar() {
            document.getElementById("sidebar").classList.toggle("active");
            document.getElementById("overlay").classList.toggle("active");
        }
        // Opening a thread on a phone reveals the chat. Close, never toggle: a
        // thread opened from outside the sidebar (a notification, search, an
        // accepted request) would otherwise slide the sidebar open over it.
        function closeSidebar() {
            document.getElementById("sidebar").classList.remove("active");
            document.getElementById("overlay").classList.remove("active");
        }

        document.getElementById("overlay").onclick = toggleSidebar;

        function updateSidebarBadge(id) {
            const li = document.getElementById(`nav-${id}`);
            if (li) {
                const count = unreadCounts[id] || 0;
                const mentioned = count > 0 && unreadMentions.has(id);
                let badge = li.querySelector(".unread-badge");
                if (count > 0) {
                    if (!badge) {
                        badge = document.createElement("span");
                        badge.className = "unread-badge";
                        li.appendChild(badge);
                    }
                    badge.classList.toggle("mention", mentioned);
                    const countText = count > 99 ? "99+" : String(count);
                    // Rebuild the badge contents. A mention carries an sr-only cue
                    // first so a screen reader distinguishes it from a plain unread.
                    badge.textContent = "";
                    if (mentioned) {
                        const sr = document.createElement("span");
                        sr.className = "sr-only";
                        sr.textContent = t('sidebar.mentionsYou') + ", ";
                        badge.appendChild(sr);
                    }
                    // The count alone ("3") read as part of the row; screen
                    // readers get it as the row's description instead.
                    const countEl = document.createElement("span");
                    countEl.setAttribute("aria-hidden", "true");
                    countEl.textContent = countText;
                    badge.appendChild(countEl);
                    const srCount = document.createElement("span");
                    srCount.className = "sr-only";
                    srCount.textContent = tn('sidebar.unreadCount', count);
                    badge.appendChild(srCount);
                    badge.id = `unread-${id}`;
                    li.querySelector("[data-roving-target]")?.setAttribute("aria-describedby", badge.id);
                    li.classList.add("has-unread");
                } else {
                    if (badge) badge.remove();
                    li.querySelector("[data-roving-target]")?.removeAttribute("aria-describedby");
                    unreadMentions.delete(id); // thread read → clear its mention flag
                    li.classList.remove("has-unread");
                }
            }
            updatePageTitle();
            _syncTrayUnread();
        }

        // A thread read elsewhere, removed or hidden: no unread count or mention
        // flag left for it in the badge, title or tray.
        function _clearUnread(id) {
            delete unreadCounts[id];
            unreadMentions.delete(id);
            updateSidebarBadge(id);
        }

        // Title names the open conversation; the favicon gets an unread dot
        // only while the tab is in the background.
        let _faviconBadge = null;
        function updatePageTitle() {
            const total = Object.values(unreadCounts).reduce((a, b) => a + b, 0);
            document.title = buildPageTitle(total, activeView);
            document.querySelector("main")?.classList.toggle("no-view", !activeView);
            if (!_faviconBadge) {
                _faviconBadge = createFaviconBadge();
                document.addEventListener('visibilitychange', updatePageTitle);
            }
            _faviconBadge.update(total > 0 && document.hidden);
        }

        // Derive a consistent hue-based background color from a webid string
        // (webidColor + renderMarkdown moved to util.js)

        // scrollToBottom: moved to rendering.js (createRendering).

        function maybeShowEmptyState() {
            const feed = document.getElementById("message-feed");
            if (allMessages.length === 0 && !feed.querySelector(".empty-state, .system-msg")) {
                feed.appendChild(_newThreadEmptyState());
            }
        }

        // "No messages yet": a room's owner alone in it is told to invite
        // people (with the invite action) rather than to say hello to nobody.
        function _newThreadEmptyState() {
            const isRoom = activeView && (activeView.type === "room" || activeView.type === "local_room");
            const alone = isRoom && roomCreatorOf.has(activeView.id) && currentRoomMembers.length <= 1;
            const canInvite = alone && !!roomInviteUrls[activeView.id];
            const el = feedEmptyState({
                title: t('feed.noMessages'),
                hint: alone ? t('feed.invitePeople') : t('feed.beFirst'),
                actions: canInvite ? [{ label: t('feed.inviteAction'), variant: 'accent', onClick: () => copyRoomInvite() }] : [],
            });
            el.setAttribute("data-feed-empty", "new-thread");
            return el;
        }

        // _dateLabelForTimestamp: moved to rendering.js (createRendering).

        // handleTyping / updateTypingDisplay + typing interval: moved to typing.js
        // (createTyping). Outgoing throttled "typing" send is in typing.attach().

        // populateSidebar: moved to view.js (createView).





        // renderMessages / renderMessage / _insertReplyInFeed / _buildThreadedMessages /
        // _renderThreaded / _renderMessageEl: moved to rendering.js (createRendering).

        // Virtual scroll + persistent history (load older on scroll-to-top) +
        // _loadingOlderHistory state: moved to rendering.js (createRendering); wired here.
        rendering.attach();


        // Display name for a peer webid, from the same sources the UI already
        // shows: room members, rendered message headers, DM peers. Returns "" when
        // unknown so callers can fall back to shortWebId().
        function resolvePeerName(webid) {
            if (!webid) return "";
            const m = currentRoomMembers.find(x => x && x.webid === webid);
            if (m && m.display_name) return m.display_name;
            try {
                const sel = `[data-profile-avatar][data-webid="${CSS.escape(webid)}"]`;
                const n = document.querySelector(sel)?.dataset.name;
                // The renderer falls back to the raw id prefix when it has no name.
                if (n && n !== webid.slice(0, 12)) return n;
            } catch { /* CSS.escape unavailable */ }
            for (const p of Object.values(localDmPeers)) {
                if (p && p.peer_webid === webid && p.display_name && !p.display_name.endsWith("…")) return p.display_name;
            }
            if (activeView && (activeView.type === "dm" || activeView.type === "local_dm")
                && webid !== selfWebId && activeView.name) return activeView.name;
            return "";
        }

        // Delivery / read / revoked badges: an icon for sighted users plus a
        // visually hidden status word for screen readers (the glyphs used to be
        // read out literally).
        function _setStatusBadge(el, name, label) {
            el.innerHTML = icon(name, { size: 12 }) + `<span class="sr-only">${escHtml(label)}</span>`;
        }
        // Relay status sits at the end of the message text, where the sent tick
        // is, not as a loose item at the far edge of the message row.
        function _statusHost(msgEl) {
            return msgEl.querySelector('.msg-content, .audio-message') || msgEl;
        }

        // Rooms send their read position with the newest message seen (the
        // gateway turns it into read receipts for its sender). Batched to one
        // mark_read a second; held while the window is hidden.
        let _roomSeenTimer = null;
        let _roomSeenPending = null;
        function _markRoomSeen(threadId, messageId) {
            _roomSeenPending = { threadId, messageId };
            if (_roomSeenTimer) return;
            _roomSeenTimer = setTimeout(_flushRoomSeen, 1000);
        }
        function _flushRoomSeen() {
            _roomSeenTimer = null;
            const p = _roomSeenPending;
            if (!p || activeView?.id !== p.threadId) { _roomSeenPending = null; return; }
            if (document.visibilityState !== "visible") return;   // sent on the next visibilitychange
            _roomSeenPending = null;
            if (socket?.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ cmd: "mark_read", thread_id: p.threadId, message_id: p.messageId }));
            }
        }
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible" && _roomSeenPending && !_roomSeenTimer) _flushRoomSeen();
        });

        // "Seen by" under your latest sent message in a room. The gateway
        // counts everyone who has read that message or a later one.
        let _seenByTimer = null;
        let _seenByMsgId = "";
        function _refreshSeenBy() {
            clearTimeout(_seenByTimer);
            _seenByTimer = setTimeout(() => {
                const feed = document.getElementById("message-feed");
                if (!feed) return;
                const inRoom = activeView?.type === "local_room" || activeView?.type === "room";
                const receipts = inRoom
                    ? feed.querySelectorAll(".message:not(.msg-pending):not(.msg-failed) .read-receipt[data-msg-id]") : [];
                _seenByMsgId = receipts.length ? receipts[receipts.length - 1].dataset.msgId : "";
                feed.querySelectorAll(".seen-by-row").forEach(el => {
                    if (el.dataset.msgId !== _seenByMsgId) el.remove();
                });
                if (_seenByMsgId && socket && socket.readyState === WebSocket.OPEN) {
                    socket.send(JSON.stringify({ cmd: "get_message_readers", message_id: _seenByMsgId }));
                }
            }, 300);
        }

        // -- Round 60: Read receipt helpers --
        function updateReadReceipt(msgId, readers) {
            const el = document.querySelector(`.read-receipt[data-msg-id="${msgId}"]`);
            if (!el) return;
            const others = (readers || []).filter(w => w !== selfWebId);
            if (!others.length) return;
            _setStatusBadge(el, 'check-double', t('receipt.read'));
            el.classList.add('read');
            el.title = t('receipt.readBy', { names: others.slice(0, 5).map(w => resolvePeerName(w) || shortWebId(w)).join(', ') });
        }

        // -- Round 65: Disappear banner --
        function updateDisappearBanner(ms, since = '') {
            currentDisappearMs = ms || 0;
            currentDisappearSince = (ms && since) || '';
            const banner = document.getElementById('disappear-banner');
            const label = document.getElementById('disappear-label');
            if (!banner || !label) return;
            if (!ms) { banner.classList.remove('active'); return; }
            const labels = {30000:t('disappear.30s'),300000:t('disappear.5m'),3600000:t('disappear.1h'),86400000:t('disappear.1d'),604800000:t('disappear.1w')};
            label.textContent = labels[ms] || (ms/1000 + 's');
            banner.classList.add('active');
        }

        // R11.1.3: 60s sweep — remove messages that have passed their expiry time from the DOM
        setInterval(() => {
            const now = Date.now();
            document.querySelectorAll('.message[data-expires-at]').forEach(el => {
                const exp = parseInt(el.dataset.expiresAt, 10);
                if (exp && now >= exp) {
                    const msgId = el.dataset.messageId;
                    el.remove();
                    if (msgId) {
                        allMessages = allMessages.filter(m => m.message_id !== msgId);
                        delete messageMap[msgId];
                    }
                } else if (exp) {
                    const countdownEl = el.querySelector('.msg-expire-label');
                    if (countdownEl) countdownEl.textContent = _expireLabel(exp - now);
                }
            });
        }, 60000);

        // -- Round 62: Voice recording --
        // startVoiceRecording / stopVoiceRecording / sendVoiceMessage /
        // startScreenShare / stopScreenShare: moved to media.js (createMedia).

        // -- Round 68: Forward modal --
        // openForwardModal / openSchedulePicker / openIntegrationsPanel /
        // renderSearchResults: moved to modals.js (createModals).

        // Search box: results open in a panel over the feed (modals.js).
        document.getElementById("search-input").addEventListener("input", (e) => onSearchInput(e.target.value));

        // A search result can live in another conversation: open that thread
        // first, then scroll to the message once its history has rendered.
        function _openSearchResult(threadId, msgId, reference = {}) {
            return _referenceNavigation.navigate({ thread_id: threadId, message_id: msgId,
                timestamp: reference.timestamp, reference_target: reference.iri });
        }

        // Outgoing throttled "typing" + staleness sweep interval: wired by typing.js.
        typing.attach(document.getElementById("message-input"));










        // Shared ICE server resolution (STUN + TURN), used by 1:1 and group calls

        // Group voice: one RTCPeerConnection per remote peer, keyed by webid.

        // ── Voice channel participant panel ──








        // Dispatch cross-gateway voice signals relayed via HTTP relay

        // Group call: an existing member was already in the channel when we joined.
        // They will initiate the WebRTC offer toward us; we just register them in the UI.

        // Group call: a new peer joined after us — we initiate the offer toward them.

        // Group call: a peer left

        // peer_discovered response handler — used by the Add Contact modal
        const peerDiscovery = createPeerDiscovery({ getSocket: () => socket, getContext: _referenceScope });
        // A start_tunnel sent from the QR panel that has had no answer yet.
        let _tunnelRequestPending = false;
        const handlePeerDiscovered = peerDiscovery.receive;



        // Group voice: apply an answer to the specific peer connection.

        // Group voice: add an ICE candidate to the specific peer connection.

        document.getElementById("start-call-btn").onclick = async () => {
            if (!activeView || (activeView.type !== "dm" && activeView.type !== "local_dm")) return;
            await voice.initWebRTC(activeView.id, null, true);
        };

        const callPreview = createCallPreview({
            getContext: () => JSON.stringify([_referenceScope(), _referenceViewRevision]), showToast,
        });
        const { open: openCallPreview, close: closeCallPreview } = callPreview;
        _resetCallPreview = closeCallPreview;
        document.getElementById("start-video-call-btn")?.addEventListener("click", () => {
            if (!activeView || (activeView.type !== "dm" && activeView.type !== "local_dm")) return;
            const target = activeView.id;
            openCallPreview(() => voice.initWebRTC(target, null, true, null, true));
        });
        document.getElementById("camera-btn")?.addEventListener("click", () => {
            voice.toggleCamera();
        });
        // R80 C2: group video controls in the voice-channel panel.
        document.getElementById("voice-channel-camera-btn")?.addEventListener("click", async (e) => {
            const btn = e.currentTarget;  // null again once the await below returns
            const on = await voice.toggleCamera();
            btn.setAttribute("aria-pressed", on ? "true" : "false");
            btn.classList.toggle("vw-active", !!on);
        });
        document.getElementById("voice-channel-screenshare-btn")?.addEventListener("click", () => {
            media.state.isSharing ? stopScreenShare() : startScreenShare();
        });
        document.getElementById('voice-channel-play-btn')?.addEventListener('click', () => voice.resumeChannelAudio());
        // R81 Q2: fullscreen the video area (Escape exits, native). 1:1 targets the
        // call widget's video area; the channel targets its video grid.
        function _toggleFullscreen(el) {
            if (!el) return;
            try {
                if (document.fullscreenElement) document.exitFullscreen();
                else el.requestFullscreen?.();
            } catch (_) { /* unsupported */ }
        }
        document.getElementById("vw-fullscreen-btn")?.addEventListener("click", () =>
            _toggleFullscreen(document.getElementById("vw-video-area")));
        document.getElementById("vc-fullscreen-btn")?.addEventListener("click", () =>
            _toggleFullscreen(document.getElementById("voice-channel-videos")));
        // R81 P3: video quality selectors (1:1 widget + channel), kept in sync.
        for (const qid of ["vw-quality", "vc-quality"]) {
            const sel = document.getElementById(qid);
            if (!sel) continue;
            sel.value = voice.getQualityProfile();
            sel.addEventListener("change", () => {
                voice.setQualityProfile(sel.value);
                const other = document.getElementById(qid === "vw-quality" ? "vc-quality" : "vw-quality");
                if (other) other.value = sel.value;
            });
        }

        document.getElementById("voice-answer").onclick = async () => {
            if (!voice.state.currentCall) return;
            voice.stopRingTone();
            const certId = voice.state.currentCall.cert_id || (activeView ? activeView.id : "");
            await voice.initWebRTC(certId, voice.state.currentCall.session_id, false, voice.state.currentCall.sdp_offer);
            document.getElementById("voice-banner").style.display = "none";
        };

        document.getElementById("voice-decline").onclick = () => voice.declineCall();


        document.getElementById("end-call").onclick = () => {
            voice._doHangup();
        };

        document.getElementById("mute-btn").onclick = () => {
            if (!voice.state.localStream) return;
            voice.state.isMuted = !voice.state.isMuted;
            voice.state.localStream.getAudioTracks().forEach(track => { track.enabled = !voice.state.isMuted; });
            const _mb = document.getElementById("mute-btn");
            _mb.classList.toggle("vw-muted", voice.state.isMuted);
            // Expose mute state to assistive tech + colour-blind users (was colour-only).
            _mb.setAttribute("aria-pressed", voice.state.isMuted ? "true" : "false");
        };

        // --------------- Edit message ---------------
        // startEdit / commitEdit / cancelEdit / handleMessageEdited:
        // moved to edit.js (createEdit).

        // --------------- Pin message ---------------
        // pinMsg / showPinPanel / renderPins / unpinMsg / jumpToMsg:
        // moved to pins.js (createPins).

        // --------------- Onboarding ---------------
        // setPodBanner / _showNatWarning: moved to status-banners.js (createStatusBanners).
        // showContactProfile / _renderContactProfile: moved to profile.js (createProfile).

        // Onboarding wizard (openSettingsToPod, showOnboarding, obGoto, obStep2/3,
        // obSelectProvider, obPodTestConnection, obStep4Create/Join, ...):
        // moved to onboarding.js (createOnboarding).

        // --------------- Keyboard shortcuts ---------------
        function handleShortcut(e) {
            if (e.ctrlKey && e.key === "k") {
                e.preventDefault();
                document.getElementById("search-input").focus();
            } else if (e.ctrlKey && e.key === "/") {
                e.preventDefault();
                const modal = document.getElementById("shortcut-modal");
                modal.style.display = modal.style.display === "flex" ? "none" : "flex";
            } else if (e.key === "Escape") {
                // Keyboard a11y: Escape closes the TOPMOST open dialog through its
                // own cancel control (so cancel callbacks run), never a required
                // gate. Only when no dialog closed does it fall through to the
                // composer-level dismissals below.
                if (closeTopmostDialog()) return;
                if (closeSearch({ focusInput: true })) return;
                document.getElementById("pin-panel").style.display = "none";
                document.getElementById("saved-panel").style.display = "none";
                const _cp = document.getElementById("contact-profile-panel");
                if (_cp) _cp.style.display = "none";
                hideProfileCard();
                cancelReply();
                _closeRoomOptionsMenu();
                const _sp = document.getElementById("schedule-picker");
                if (_sp) _sp.style.display = "none";
                stopVoiceRecording(false);
                if (edit.state.editingMsgId) {
                    const eid = edit.state.editingMsgId;
                    const msgEl = document.getElementById(`msg-${eid}`);
                    const inp = msgEl && msgEl.querySelector(".edit-input");
                    if (inp) cancelEdit(eid, messageMap[eid]?.content || "");
                }
            } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
                e.preventDefault();
                const allItems = Array.from(document.querySelectorAll("nav li"));
                const active = allItems.findIndex(li => li.classList.contains("active"));
                const next = e.key === "ArrowDown"
                    ? Math.min(active + 1, allItems.length - 1)
                    : Math.max(active - 1, 0);
                if (allItems[next]) allItems[next].click();
            }
        }
        document.addEventListener("keydown", handleShortcut);

        // Send voice_hangup when tab/window closes mid-call
        window.addEventListener("beforeunload", () => {
            if (voice.state.currentCallSessionId && socket && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({cmd: "voice_hangup", session_id: voice.state.currentCallSessionId, target_webid: voice.state._callPeerWebid || undefined}));
            } else if (voice.state._callState === CallState.RINGING) {
                voice.declineCall();   // closing the tab while it rings: don't leave the caller ringing out
            }
        });

        // Auto-resize textarea: grows with its content up to about 40% of the
        // viewport on desktop (120px on phones), then scrolls. CSS
        // field-sizing: content does this where supported (style.css); the
        // script is the fallback, so it only runs without it.
        if (!supportsFieldSizing()) {
            document.getElementById("message-input").addEventListener("input", function() {
                this.style.height = "auto";
                const cap = window.innerWidth > 768 ? Math.max(120, Math.round(window.innerHeight * 0.4)) : 120;
                this.style.height = Math.min(this.scrollHeight, cap) + "px";
            });
        }

        // Phone: the full placeholder ("… (Shift+Enter for newline)") wraps to two
        // lines in the narrow composer; the hint is desktop-keyboard advice anyway.
        if (window.innerWidth <= 768 || isCoarsePointer()) {
            document.getElementById("message-input").placeholder = t('ui.typeMessage');
        }
        // Touch keyboards label their Enter key from enterkeyhint. On touch,
        // Enter breaks the line (see composerEnterAction), so say so.
        if (isCoarsePointer()) document.getElementById("message-input").setAttribute("enterkeyhint", "enter");

        // Per-conversation placeholder ("Message #general" / "Message Alice")
        // and the header subtitle. Called by view.js whenever a thread opens.
        function _onViewOpened() {
            _roomMedia?.refresh();
            _dmMedia?.refresh();
            _browserDirectPanel?.changed().catch(() => {});
            _browserRoomDirect?.onViewChange();
            _desktopDirect?.roomPanel?.changed();
            const inp = document.getElementById("message-input");
            // The draft kept across signing in again goes back into its thread.
            if (_pendingDraft && inp && activeView?.id === _pendingDraft.thread) {
                if (!inp.value) inp.value = _pendingDraft.text;
                _pendingDraft = null;
            }
            if (inp && activeView && !inp.disabled) {
                const isRoom = activeView.type === "room" || activeView.type === "local_room";
                inp.placeholder = isRoom
                    ? t('composer.placeholderRoom', { name: activeView.name || "" })
                    : t('composer.placeholderDm', { name: activeView.name || "" });
            }
            // The name ellipsizes in a narrow header, so keep the full text in a tooltip.
            const hdr = document.getElementById("chat-header-name");
            if (hdr) hdr.title = hdr.textContent || "";
            _updateHeaderSubtitle();
            gatewayChanges.renderBar((activeView?.type === "dm" || activeView?.type === "local_dm")
                ? (activeView.peerWebid || activeView.peerDid || null) : null);
            _closeRoomOptionsMenu();
            _syncDisappearOption();
            _syncScheduleBtn();
            if (isSearchOpen()) closeSearch();
            // A view switch is a page change the browser does not announce.
            updatePageTitle();
            const _label = viewLabel(activeView);
            if (_label) announce(t('a11y.openedView', { name: _label }));
        }

        // Scheduled messages go out from the gateway unencrypted, so the
        // schedule button is off in end-to-end encrypted DMs (dmkey.js).
        function _scheduleAllowed() {
            return canScheduleInView(activeView, {
                supported: _conversationSupports('schedule'),
                hasKey: (id) => isE2EEnabled(id),
                multiDevice: (id) => identity.devicesForPeer(id).length >= 2,
            });
        }
        function _scheduleUnavailableText() {
            return t(_conversationSupports('schedule') ? 'schedule.e2eUnavailable' : 'schedule.unavailable');
        }
        function _syncScheduleBtn() {
            const btn = document.getElementById("schedule-btn");
            if (!btn) return;
            const ok = _conversationSupports('schedule') && (!activeView || _scheduleAllowed());
            const label = ok ? t('ui.scheduleMessage') : _scheduleUnavailableText();
            if (ok) btn.removeAttribute("aria-disabled"); else btn.setAttribute("aria-disabled", "true");
            btn.title = label;
            btn.setAttribute("aria-label", label);
            if (!ok) { const p = document.getElementById("schedule-picker"); if (p) p.style.display = "none"; }
        }

        // Disappearing messages: a room's owner or either side of a DM may set
        // it. The current value drives the banner, so load it on every open.
        // Mute for any conversation; Block and Remove contact in a DM. Labels
        // follow the current state, so this also runs when the menu opens.
        function _dmViewPeer() {
            if (activeView?.type !== "dm" && activeView?.type !== "local_dm") return null;
            return activeView.peerWebid || activeView.peerDid || localDmPeers[activeView.id]?.peer_webid || null;
        }
        function _syncConversationOptions() {
            const muteItem = document.getElementById("room-opt-mute");
            if (muteItem) {
                muteItem.hidden = !activeView?.id;
                const key = activeView?.id && mutedThreads.has(activeView.id) ? "sctx.unmute" : "sctx.mute";
                muteItem.dataset.i18n = key;
                muteItem.textContent = t(key);
            }
            const peer = _dmViewPeer();
            const blockItem = document.getElementById("room-opt-block");
            if (blockItem) { blockItem.hidden = !peer; _setBlockLabel(blockItem, peer); }
            const removeItem = document.getElementById("room-opt-remove-contact");
            if (removeItem) removeItem.hidden = !(peer && peerDidToCertId[peer]);
        }
        function _syncDisappearOption() {
            _syncConversationOptions();
            const item = document.getElementById("room-opt-disappear");
            const type = activeView?.type;
            // The browser build has no backing for these yet (transport.js
            // 'room-admin'; set_disappear_timer is a gateway command), so it
            // does not offer them.
            const adminOk = _conversationSupports("room-admin");
            const canSet = adminOk && _conversationSupports('disappear') && (type === "local_dm" || type === "dm" ||
                ((type === "local_room" || type === "room") && roomCreatorOf.has(activeView.id)));
            if (item) item.hidden = !canSet;
            // Unbanning lives in the Banned members dialog, opened from here.
            // Banned members and Name and topic are open to admins too, as on the gateway.
            const bansItem = document.getElementById("room-opt-bans");
            if (bansItem) bansItem.hidden = !(adminOk && type === "local_room" && _canAdminRoom(activeView.id));
            const editItem = document.getElementById("room-opt-edit");
            if (editItem) editItem.hidden = !(adminOk && type === "local_room" && _canAdminRoom(activeView.id));
            if (type === "local_room" && socket && socket.readyState === WebSocket.OPEN && !roomCreatorOf.has(activeView.id)) {
                socket.send(JSON.stringify({ cmd: "get_room_roles", room_id: activeView.id }));
            }
            // Voice channel: the Join voice button and who is already in it.
            voice.updateVoiceChannels(activeView?.id);
            if (type === "local_room" && socket && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ cmd: "get_voice_channel_state", room_id: activeView.id }));
            }
            // Webhooks post into and fire from rooms hosted on this gateway, and
            // only the owner may add them.
            const intBtn = document.getElementById("integrations-btn");
            if (intBtn) intBtn.style.display =
                (adminOk && type === "local_room" && roomCreatorOf.has(activeView.id)) ? "inline-block" : "none";
            updateDisappearBanner(0);
            if (activeView?.id && socket && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ cmd: "get_disappear_timer", room_id: activeView.id }));
            }
            _syncRoomOptionsBtn();
        }

        // Muted line under the conversation name: member count for rooms,
        // presence for DMs (nothing when unknown).
        // A contact renamed themselves (their gateway relays the new name with
        // presence): follow it in the DM list, the contacts list and the header.
        function _applyPeerRename(peerDid, name) {
            if (!peerDid || !name) return;
            const certId = peerDidToCertId[peerDid];
            if (certId && _threadNames[certId] === name) return;
            let changed = false;
            for (const [id, peer] of Object.entries(localDmPeers)) {
                if (id === certId || peer.peer_webid === peerDid) {
                    if (peer.display_name !== name) { peer.display_name = name; changed = true; }
                }
            }
            if (changed) renderDmSidebar();
            if (certId) _threadNames[certId] = name;
            if (activeView && (activeView.peerDid === peerDid || activeView.peerWebid === peerDid
                               || (certId && activeView.id === certId))) {
                activeView.name = name;
                const hdr = document.getElementById("chat-header-name");
                if (hdr) { hdr.textContent = name; hdr.title = name; }
                updatePageTitle();
            }
            if (certId && socket?.readyState === WebSocket.OPEN)
                socket.send(JSON.stringify({ cmd: 'get_relationships' }));
        }

        function _updateHeaderSubtitle() {
            const el = document.getElementById("chat-header-subtitle");
            if (!el) return;
            let text = "";
            if (activeView) {
                const isRoom = activeView.type === "room" || activeView.type === "local_room";
                if (isRoom) {
                    const parts = [];
                    if (currentRoomMembers.length) parts.push(tn('header.members', currentRoomMembers.length));
                    const topic = roomTopics.get(activeView.id);
                    if (topic) parts.push(topic);
                    text = parts.join(' · ');
                } else {
                    const peer = activeView.peerWebid || activeView.peerDid;
                    const st = peer && userPresence[peer] && userPresence[peer].status;
                    if (st === "online") text = t('header.presence.online');
                    else if (st === "away") text = t('header.presence.away');
                    else if (st === "busy") text = t('header.presence.busy');
                }
            }
            el.textContent = text;
            el.title = text;
            el.hidden = !text;
        }

        // Room options overflow menu ("⋯"): holds Leave room and Delete room.
        // The view code still shows/hides those two buttons by id; the "⋯"
        // button follows them, visible whenever either item is. On phones the
        // header also hands its invite, pins and saved buttons to this menu
        // (CSS hides them in the header), so those items mirror the header
        // buttons there and stay hidden on wider screens.
        const _phoneQuery = window.matchMedia("(max-width: 768px)");
        function _syncRoomOptionsBtn() {
            const btn = document.getElementById("room-options-btn");
            if (!btn) return;
            const viewOpen = !document.querySelector("main")?.classList.contains("no-view");
            for (const item of document.querySelectorAll("#room-options-menu [data-proxy-for]")) {
                const target = document.getElementById(item.dataset.proxyFor);
                item.hidden = !(_phoneQuery.matches && viewOpen && target && target.style.display !== "none");
            }
            const any = ["leave-room-btn", "delete-room-btn"].some(id => {
                const b = document.getElementById(id);
                return b && b.style.display && b.style.display !== "none";
            }) || !!document.querySelector("#room-options-menu [data-proxy-for]:not([hidden]), #room-opt-disappear:not([hidden]), #room-opt-bans:not([hidden]), #room-opt-edit:not([hidden]), #room-opt-mute:not([hidden])");
            btn.style.display = any ? "" : "none";
            if (!any) _closeRoomOptionsMenu();
        }
        // Keyboard (arrows, Home/End, Escape/Tab back to the button) and roles
        // come from menu.js, like the other popup menus.
        function _closeRoomOptionsMenu(restoreFocus) {
            const menu = document.getElementById("room-options-menu");
            if (menu) closeMenu(menu, restoreFocus === undefined ? {} : { restoreFocus });
        }
        function _openRoomOptionsMenu() {
            const menu = document.getElementById("room-options-menu");
            const btn = document.getElementById("room-options-btn");
            if (!menu || !btn) return;
            _syncConversationOptions();
            const r = btn.getBoundingClientRect();
            openMenu(menu, { x: r.left, y: r.bottom + 4, opener: btn,
                onClose: () => btn.setAttribute("aria-expanded", "false") });
            btn.setAttribute("aria-expanded", "true");
            // End-align under the button (start-align in RTL), kept on screen.
            // Measure from the left edge: placed under the button the fixed menu
            // shrinks to the space left of the viewport edge, and the narrower
            // width put its right edge flush against the screen on phones.
            menu.style.left = "0px";
            const w = menu.offsetWidth || 160;
            const left = document.documentElement.dir === "rtl" ? r.left : r.right - w;
            menu.style.left = Math.max(8, Math.min(left, window.innerWidth - w - 8)) + "px";
        }
        {
            const _roBtn = document.getElementById("room-options-btn");
            const _roMenu = document.getElementById("room-options-menu");
            if (_roBtn && _roMenu) {
                _roBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (isMenuOpen(_roMenu)) _closeRoomOptionsMenu(); else _openRoomOptionsMenu();
                });
                // Picking an item closes the menu (the item's own handler runs too).
                _roMenu.addEventListener("click", (e) => {
                    if (e.target.closest("button")) _closeRoomOptionsMenu(false);
                });
                document.addEventListener("click", (e) => {
                    if (isMenuOpen(_roMenu) && !_roMenu.contains(e.target) && !_roBtn.contains(e.target)) _closeRoomOptionsMenu();
                });
                const _obs = new MutationObserver(_syncRoomOptionsBtn);
                ["leave-room-btn", "delete-room-btn", "invite-btn", "dm-e2e-verify-btn"].forEach(id => {
                    const b = document.getElementById(id);
                    if (b) _obs.observe(b, { attributes: true, attributeFilter: ["style"] });
                });
                const _main = document.querySelector("main");
                if (_main) _obs.observe(_main, { attributes: true, attributeFilter: ["class"] });
                _phoneQuery.addEventListener("change", _syncRoomOptionsBtn);
                _roMenu.addEventListener("click", (e) => {
                    const item = e.target.closest("[data-proxy-for]");
                    if (item) document.getElementById(item.dataset.proxyFor)?.click();
                });
                _syncRoomOptionsBtn();
            }
        }

        // ArrowUp in an empty composer edits your last message in this view.
        function _editLastOwnMessage() {
            const els = [...document.querySelectorAll("#message-feed .message[data-message-id]")].reverse();
            for (const el of els) {
                const m = messageMap[el.dataset.messageId];
                if (!m || m.deleted || m.content_type === "audio") continue;
                const own = m.own === true || (selfWebId && m.from_webid === selfWebId)
                    || (selfPubHex && m.from_pub_hex === selfPubHex);
                if (own && el.querySelector(".msg-text")) { startEdit(m.message_id); return true; }
            }
            return false;
        }

        // Send on Enter (not Shift+Enter); on touch, Enter is a newline and the
        // Send button sends.
        document.getElementById("message-input").addEventListener("keydown", function(e) {
            if (isAcPopupOpen()) return;   // the open suggestion popup owns Enter/arrows
            if (e.key === "ArrowUp" && !this.value && !e.shiftKey && !e.altKey
                    && !e.ctrlKey && !e.metaKey && !e.isComposing) {
                if (_editLastOwnMessage()) e.preventDefault();
                return;
            }
            if (composerEnterAction(e, isCoarsePointer()) === "send") {
                e.preventDefault();
                document.getElementById("message-form").dispatchEvent(new Event("submit", { cancelable: true }));
            }
        });

        // Multi-device DM fanout: encrypt a separate copy of `plaintext` to each of
        // the peer account's devices — and to our OWN other devices (sender
        // self-sync), so a conversation continued on one device appears on all.
        // Returns true if it handled the send, false → normal single send.
        async function _tryDmFanout(peerAccount, plaintext, clientMsgId, replyToId, threadId) {
            // Which devices to seal to (R89): the peer's devices, and our OWN other
            // devices (sender self-sync, this device excluded), resolved in identity.js
            // so the exclusion rule lives in one place.
            const peerDevs = identity.devicesForPeer(peerAccount);
            const ownDevs = identity.ownOtherDevices();
            const myPub = myX25519PubB64u();
            const fanout = [];
            const addEntry = async (account, dev) => {
                if (!dev.device_id || !dev.pub_b64u) return;
                const pid = account + '#' + dev.device_id;
                cachePeerPub(pid, dev.pub_b64u);
                let entry;
                try {
                    const enc = await ratchetEncrypt(pid, plaintext);
                    entry = { content: enc.ciphertext, e2e: true, nonce: enc.nonce,
                              msg_num: enc.msgNum, pn: enc.pn, ratchet_pub: enc.ratchetPub,
                              ...(enc.pqCt ? { pq_ct: enc.pqCt, pq_ref: enc.pqRef } : {}) };
                } catch (err) {
                    // This device has a published key (required above), so it is
                    // E2E-capable: never write plaintext to the untrusted pod. Skip
                    // it rather than downgrade confidentiality.
                    console.warn('[dm] ratchetEncrypt failed for', pid, '- skipping (no plaintext fallback)');
                    return;
                }
                entry.from_device_id = clientDid;
                // Self-sync copies need the thread: from_webid alone can't locate it
                // (for our own devices the thread is keyed by the PEER, not by us).
                entry.thread_id = threadId;
                entry.thread_peer = peerAccount;
                if (myPub) entry.x25519_pub = myPub;
                if (replyToId) entry.reply_to_id = replyToId;
                fanout.push({ to_webid: account, to_device_id: dev.device_id, payload: entry });
            };
            // Multi-device PEER: the single-send path can't reach every peer device,
            // so fan out to the peer's devices AND ours in one go, and we're done.
            if (peerDevs.length >= 2) {
                for (const d of peerDevs) await addEntry(peerAccount, d);
                for (const d of ownDevs) await addEntry(selfWebId, d);
                if (!fanout.length) return false;
                const _fp = { cmd: 'send_dm_fanout', message_id: clientMsgId, fanout };
                socketSendOrQueue(_fp);
                return _fp;   // R66: return the exact payload so a failed send can be retried verbatim
            }
            // Single-device peer: keep the normal send (send_dm/local_dm handles the
            // peer + DM history + pod write-through — caller sends it when we return
            // false), but STILL mirror a copy to our own other devices so what we
            // just sent shows up there too.
            if (ownDevs.length) {
                for (const d of ownDevs) await addEntry(selfWebId, d);
                if (fanout.length) socketSendOrQueue({ cmd: 'send_dm_fanout', message_id: clientMsgId, fanout });
            }
            return false;
        }

        // A legacy history row has no saved ciphertext. Review it manually in
        // the composer; pressing Send creates a fresh id and a new frozen plan.
        async function _resendStoredDm(rec, prompt = 'outbox.legacyConfirm') {
            if (rec?.outbox_id) return _dmOutbox.send(rec.outbox_id);
            if (!rec || typeof rec.content !== 'string') return;
            const scope = _outgoingScope(), epoch = authContext().epoch, session = _outgoingGeneration();
            showConfirm(t(prompt), () => {
                if (scope !== _outgoingScope() || epoch !== authContext().epoch || session !== _outgoingGeneration()) return;
                const input = document.getElementById('message-input');
                if (!input || input.value || activeView?.id !== rec.thread_id) { showToast(t('outbox.openOriginal')); return; }
                input.value = rec.content; input.dispatchEvent(new Event('input')); input.focus();
            });
        }

        // Browser build, after a reload: our DMs the last session never saw
        // delivered are tracked again and, with the pod reachable, resent.
        async function _restoreUndeliveredDms() {
            for (const rec of await dmHistoryUndelivered()) {
                if (rec.outbox_id) continue; // restored by the encrypted outbox, never re-encrypted
                // A cached bubble can already have a visual sendStatus entry with
                // no retry closure. Only a restored durable record proves retry
                // registration happened; do not let render order suppress it.
                if (rec.from_webid !== selfWebId || _undeliveredDms.has(rec.message_id)) continue;
                _undeliveredDms.set(rec.message_id, rec);
                sendStatus.track(rec.message_id, () => _resendStoredDm(rec), { automatic: false });
            }
        }

        // Browser build: the pod or the session works again. Send what waited.
        function _webResume() {
            _dmOutbox.restore({ force: true }).catch(() => {});
            flushPodQueue();
            sendStatus.retryUndelivered();
            if (solidSession.info.isLoggedIn) window.proxionWebJoin?.resume().catch(() => {});
            if (solidSession.info.isLoggedIn) _browserFriends?.resume().catch(() => {});
            for (const roomId of new Set([...Object.keys(_remoteRooms), ...roomCreatorOf])) _trackRoomSync(roomId);
            for (const [roomId, room] of Object.entries(_remoteRooms)) webRoomAccess?.track({ roomId, ...room, owned: false });
            webRoomAccess?.checkAll().catch(() => {});
        }

        // Browser build: one banner for a lost network, an unreachable pod and a
        // lapsed session, in the slot the gateway connection banner uses.
        function _showWebHealth(state) {
            const banner = document.getElementById('conn-banner');
            const text = document.getElementById('conn-banner-text');
            const btn = document.getElementById('conn-retry-btn');
            const dot = document.querySelector('.dot');
            if (!banner) return;
            if (state === 'ok') {
                banner.style.display = 'none';
                if (dot) dot.className = 'dot online';
                return;
            }
            const msg = state === 'expired' ? t('session.expired')
                : state === 'offline' ? t('conn.webOffline') : t('conn.podUnreachable');
            if (text) text.textContent = msg;
            if (btn) {
                btn.textContent = state === 'expired' ? t('session.signInAgain') : t('conn.retryNow');
                btn.onclick = state === 'expired' ? _signInAgain : () => _podHealth && _podHealth.probe();
            }
            banner.style.display = 'flex';
            if (dot) dot.className = 'dot offline';
            announce(msg, state === 'expired');
        }

        // Sign in again after the session lapsed. The page leaves for the
        // identity provider, so the composer text is kept for the way back;
        // queued room writes and undelivered DMs are already stored.
        const _REAUTH_DRAFT_KEY = 'proxion_reauth_draft';
        let _pendingDraft = null;
        function _signInAgain() {
            try {
                const input = document.getElementById('message-input');
                if (input && input.value && activeView) {
                    sessionStorage.setItem(_REAUTH_DRAFT_KEY, JSON.stringify({ thread: activeView.id, text: input.value }));
                }
            } catch (_) { /* private mode */ }
            const issuer = reauthIssuer(selfWebId);
            if (issuer) Promise.resolve(solidLogin(issuer)).catch(() => showToast(t('web.signin.failed'), 'error'));
        }
        function _restoreReauthDraft() {
            let saved = null;
            try {
                saved = JSON.parse(sessionStorage.getItem(_REAUTH_DRAFT_KEY) || 'null');
                sessionStorage.removeItem(_REAUTH_DRAFT_KEY);
            } catch (_) { return; }
            if (!saved || typeof saved.thread !== 'string' || typeof saved.text !== 'string') return;
            _pendingDraft = saved;   // filled in by _onViewOpened when the thread opens
            // Reopen the thread once the sidebar lists it.
            let tries = 0;
            const open = () => {
                if (!_pendingDraft || activeView?.id === saved.thread) return;
                if (document.getElementById('nav-' + saved.thread)) { _navigateToThread(saved.thread); return; }
                if (++tries < 60) setTimeout(open, 500);
            };
            open();
        }

        // In-flight guard: the DM path awaits fanout/encryption/key discovery, so
        // a second Enter during those awaits used to re-send the same text under
        // a new clientMsgId. Snapshot and clear the composer before the first
        // await, and put the text back if the send throws.
        let _sendInFlight = false;
        document.getElementById("message-form").onsubmit = async (e) => {
            e.preventDefault();
            if (_sendInFlight) return;
            const input = document.getElementById("message-input");
            const content = input.value.trim();
            if (!socket || !activeView || !content) return;
            const draft = input.value, composeScope = _outgoingScope();
            _sendInFlight = true;
            // First send is the moment replies start to matter: ask then, inside
            // the user's gesture, not on load.
            _askNotifInContext();
            input.value = "";
            input.style.height = "auto";
            // Reader already saw the bottom: the "New messages" line has done its job.
            rendering.clearUnreadDivider();
            // Your own message should be visible: jump to the bottom before it renders.
            rendering.scrollToBottom();
            try {
                await _sendComposed(content);
            } catch (err) {
                if (composeScope !== _outgoingScope()) return;
                if (!input.value) input.value = draft;
                if (err instanceof DmKeyMissingError) _explainMissingKey(err);
                else if (err.name === 'BridgeActorUnavailable') showToast(t('outbox.actorNeeded'), 'error');
                else {
                    console.warn('[send] failed:', err);
                    if (activeView?.type === 'dm' || activeView?.type === 'local_dm') showToast(t('outbox.saveFailed'), 'error');
                }
            } finally {
                _sendInFlight = false;
            }
        };

        // A DM is never sent in plaintext by default (dmkey.js). With no key for
        // the peer the text stays in the composer and the user is told why; a peer
        // that cannot do E2E at all (a bot or AI agent) can be opted in to
        // unencrypted messages explicitly, and the thread header then says so.
        function _explainMissingKey(err) {
            const name = (activeView && activeView.name) || err.peerId || '';
            showConfirm(t('dm.keyMissing.body', { name }), () => {
                setPlaintextOptIn(err.peerId, true);
                _updateE2EStatus(err.peerId);
                document.getElementById("message-form").dispatchEvent(new Event("submit", { cancelable: true }));
            }, null, {
                title: t('dm.keyMissing.title'),
                confirmLabel: t('dm.keyMissing.sendPlain'),
                cancelLabel: t('dm.keyMissing.wait'),
                danger: true,
            });
        }

        // Try to learn a DM peer's X25519 key before sending. Gateway-free: read
        // it from the peer's pod. Gateway: the account key is the roster entry
        // whose device_id is the account itself; ask once if no roster is cached.
        const _deviceKeyWaiter = createDeviceKeyWaiter();
        async function _ownDevicesForSend(peerId) {
            if (transport.mode !== 'web' && isDmPeerWebId(peerId)) return [];
            if (transport.mode !== 'web' && _peerDeviceKeys[selfWebId] === undefined) {
                if (socket?.readyState !== WebSocket.OPEN) throw Error('Own device information unavailable');
                const ready = _deviceKeyWaiter.wait(selfWebId);
                socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: selfWebId }));
                if (!await ready) throw Error('Own device information unavailable');
            }
            return identity.ownOtherDevices();
        }
        async function _obtainPeerKey(peerId) {
            if (transport.mode === 'web') {
                if (isDmPeerWebId(peerId)) await fetchAndCachePeerPub(peerId, peerPodRootFromWebId(peerId));
                return;
            }
            if (crossMode && isDmPeerWebId(peerId)) { await crossMode.fetchPeerPub(peerId).catch(() => false); return; }
            let devices = _peerDeviceKeys[peerId];
            if (devices === undefined && socket && socket.readyState === WebSocket.OPEN) {
                const reply = _deviceKeyWaiter.wait(peerId);
                socket.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: peerId }));
                devices = await reply;
            }
            const pub = primaryKeyFromDevices(peerId, devices);
            if (pub) cachePeerPub(peerId, pub);
        }

        // Throws DmKeyMissingError when the DM can't be encrypted and the user
        // has not opted this peer in to unencrypted messages. A multi-device peer
        // is reached through per-device fan-out, which needs no account key.
        async function _requireDmKey(peerId, optInId) {
            const mode = await resolveDmSendMode(peerId, {
                hasKey: (id) => isE2EEnabled(id),
                obtainKey: _obtainPeerKey,
                optedIn: () => isPlaintextOptedIn(optInId),
            });
            if (mode === 'refuse' && !(peerId && identity.devicesForPeer(peerId).length >= 2)) {
                throw new DmKeyMissingError(optInId);
            }
        }

        async function _sendComposed(content, request = {}) {
            if (content) {
                if (request.current && !request.current()) return;
                const _sendView = { ...activeView }, _sendActor = selfWebId, _sendDevice = clientDid;
                const _sendScope = _outgoingScope(), _sendGeneration = _outgoingGeneration(), _sendReply = (request.reply === undefined ? replyingTo : request.reply) ? { ...(request.reply === undefined ? replyingTo : request.reply) } : null;
                let payload, _nativeReply = null;
                let _e2ePlainTarget = null; // peer to ratchet-encrypt for, ONLY if the plain path actually sends
                const clientMsgId = request.id || ((typeof crypto !== 'undefined' && crypto.randomUUID)
                    ? crypto.randomUUID()
                    : Math.random().toString(36).slice(2));
                // One client timestamp for this send: it is the pod day-file partition
                // key the room message is written under, so the optimistic render
                // carries it as pod_ts and later edit/delete/seq address the SAME day
                // file (the server echo's clock can fall on a different UTC day).
                const _clientTs = new Date().toISOString();
                if (_sendView.type === "local_dm") {
                    const peerWebid = _sendView.peerWebid || _sendView.id;
                    let sendContent = content;
                    // Learn the peer's key now if we don't have it, so the FIRST
                    // message encrypts too; with no key and no opt-in, don't send.
                    await _requireDmKey(peerWebid, peerWebid || _sendView.id);
                    payload = {
                        cmd: "local_dm",
                        target_webid: peerWebid,
                        content: sendContent,
                        thread_id: _sendView.id,
                        message_id: clientMsgId,
                    };
                    // Track new DM threads in pod index so they survive restarts
                    _podUpdateDmIndex(_sendView.id, true).catch(() => {});
                    // E2E encryption is DEFERRED until after the fanout decision
                    // (below): running ratchetEncrypt for a payload that fanout then
                    // discards still persists a fresh sender session on the PLAIN
                    // peer id — a poisoned root that later mangles the peer's real
                    // plain-path messages ("[could not decrypt]" on both sides).
                    if (isE2EEnabled(peerWebid)) _e2ePlainTarget = peerWebid;
                    // Always announce our X25519 pub key so peer can learn it
                    const myPub = myX25519PubB64u();
                    if (myPub) payload.x25519_pub = myPub;
                } else {
                    const cmd = _sendView.type === "dm" ? "send_dm" : "send_room";
                    // Rooms are not E2E by design (POD_DATA_MODEL.md); only DMs need a key.
                    if (_sendView.type === "dm") await _requireDmKey(_sendView.peerWebid, _sendView.peerWebid || _sendView.id);
                    payload = { cmd: cmd, content: content, message_id: clientMsgId };
                    if (_sendView.type === "dm") {
                        payload.cert_id = _sendView.id;
                        const peerWebid = _sendView.peerWebid;
                        // Deferred for the same reason as local_dm above.
                        if (peerWebid && isE2EEnabled(peerWebid)) _e2ePlainTarget = peerWebid;
                        const myPub = myX25519PubB64u();
                        if (myPub) payload.x25519_pub = myPub;
                    } else {
                        payload.room_id = _sendView.id;
                        // An encrypted native room: sealed here, or not sent at all.
                        if (transport.mode !== 'web' && _nativeRoomE2e.encrypted(_sendView.id)) {
                            try { payload.content = await _nativeRoomE2e.seal(_sendView.id, clientMsgId, content); }
                            catch { showToast(t('room.keyUnavailable'), 'error'); return; }
                        }
                    }
                }

                if (_sendScope !== _outgoingScope() || _sendGeneration !== _outgoingGeneration() || request.current && !request.current()) throw Error('Send context changed');
                if (_sendReply) {
                    if (_sendReply.id.startsWith('native:') && ['dm', 'local_dm'].includes(_sendView.type)) {
                        const original = await dmHistoryGet(_sendReply.id);
                        _nativeReply = await _nativeRefs.prepareReply(original, _sendView, { messageId: clientMsgId, text: content },
                            () => _sendScope === _outgoingScope() && _sendGeneration === _outgoingGeneration());
                        content = _nativeReply.body.text;
                    }
                    payload.reply_to_id = _sendReply.id;
                    if (!_nativeReply && replyingTo?.id === _sendReply.id) cancelReply();
                }
                // Multi-device: if the DM peer has >1 linked device, fan the message
                // out to each device (separate ratchet per peer-device) instead of a
                // single send. Single-device peers are unaffected (normal path).
                const _dmPeer = (_sendView.type === "dm" || _sendView.type === "local_dm")
                    ? (_sendView.peerWebid || _sendView.peerDid || _sendView.id) : null;
                let _resendPayload = null, _durableDm = false;
                if (_dmPeer && (_nativeReply || _e2ePlainTarget || identity.devicesForPeer(_dmPeer).length >= 2)) {
                    let peerDevs = identity.devicesForPeer(_dmPeer).filter(dev => dev.device_id && dev.pub_b64u);
                    if (_nativeReply) peerDevs = [{ device_id: _nativeReply.primaryDeviceId, pub_b64u: _nativeReply.peerPub },
                        ...peerDevs.filter(dev => dev.device_id !== _nativeReply.primaryDeviceId)];
                    const ownDevs = (await _ownDevicesForSend(_dmPeer)).filter(dev => dev.device_id && dev.pub_b64u);
                    if (_sendScope !== _outgoingScope() || _sendGeneration !== _outgoingGeneration() || request.current && !request.current()) throw Error('Send context changed');
                    const mode = _nativeReply || peerDevs.length >= 2 ? 'fanout' : 'single';
                    const entries = mode === 'fanout' ? peerDevs.map(dev => ({
                        peerId: _dmPeer + '#' + dev.device_id, account: _dmPeer, device: dev.device_id, pub: dev.pub_b64u,
                    })) : [{ peerId: _e2ePlainTarget, account: _dmPeer, primary: true, pub: cachedPeerPub(_e2ePlainTarget) }];
                    for (const dev of ownDevs) entries.push({ peerId: _sendActor + '#' + dev.device_id,
                        account: _sendActor, device: dev.device_id, pub: dev.pub_b64u });
                    await _dmOutbox.queue({ id: clientMsgId, peer: _dmPeer, actor: _sendActor, device: _sendDevice,
                        pub: myX25519PubB64u(), podActor: _bridgeActorForSend(_dmPeer), mode, entries, route: payload,
                        ...(_nativeReply ? { wireText: _nativeReply.plaintext } : {}),
                        record: { message_id: clientMsgId, thread_id: _sendView.id, from_webid: _sendActor,
                            from_display_name: localStorage.getItem('proxion_display_name') || '',
                            content, timestamp: _clientTs, reply_to_id: payload.reply_to_id || null,
                            ...(_nativeReply ? { native_reply_ref: _nativeReply.body.ref, native_reply_actor: _sendActor, native_reply_unavailable: false } : {}) } });
                    if (_nativeReply && replyingTo?.id === _sendReply?.id) cancelReply();
                    _durableDm = true;
                    _resendPayload = () => _dmOutbox.send(clientMsgId);
                } else {
                    // Unencrypted opt-in DMs and rooms keep their existing path.
                    if (_dmPeer) await _tryDmFanout(_dmPeer, content, clientMsgId, payload.reply_to_id, _sendView.id);
                    socketSendOrQueue(payload);
                    _resendPayload = payload;
                }

                request.onAdmitted?.();
                // Optimistic render: show the message instantly instead of waiting for
                // the server echo. The echo carries the same message_id, so renderMessage
                // dedups (allMessages + DOM both key on message_id). Plaintext `content`
                // is used even for E2E sends (payload.content is ciphertext) — the echo
                // dedups regardless, and it's marked .msg-pending until the echo confirms.
                renderMessage({
                    message_id: clientMsgId,
                    thread_id: _sendView.id,
                    from_webid: selfWebId,
                    from_display_name: localStorage.getItem('proxion_display_name') || '',
                    content: content,
                    timestamp: _clientTs,
                    // Stable pod day-file key for a room message, preserved across the
                    // server echo so edit/delete/seq patch the file it was written to.
                    pod_ts: _sendView.type === 'local_room' ? _clientTs : undefined,
                    reply_to_id: payload.reply_to_id || null,
                    ...(_nativeReply ? { native_reply_ref: _nativeReply.body.ref, native_reply_actor: _sendActor, native_reply_unavailable: false } : {}),
                    local: true,
                }, { live: true });
                document.getElementById('msg-' + clientMsgId)?.classList.add('msg-pending');
                // R66: track the optimistic send; if unconfirmed, mark it failed + offer retry.
                if (_resendPayload) sendStatus.track(clientMsgId, typeof _resendPayload === 'function' ? _resendPayload : () => socketSendOrQueue(_resendPayload));

                // Cache the sent DM's plaintext locally so it survives reopen — for
                // E2E DMs the server only stores ciphertext we can't re-decrypt.
                if (!_durableDm && (_sendView.type === 'dm' || _sendView.type === 'local_dm')) {
                    const _dmRecord = {
                        message_id: clientMsgId, thread_id: _sendView.id, from_webid: selfWebId,
                        from_display_name: localStorage.getItem('proxion_display_name') || '',
                        content: content, timestamp: new Date().toISOString(),
                        reply_to_id: payload.reply_to_id || null,
                    };
                    // Browser build: flagged undelivered until the drop is
                    // confirmed, so a thread switch or reload cannot make it look sent.
                    const _webDm = transport.mode === 'web' && !!_resendPayload;
                    if (_webDm) _undeliveredDms.set(clientMsgId, _dmRecord);
                    dmHistorySave(_dmRecord, _webDm ? { delivery: 'pending' } : {});
                    // R61: opt-in archive of the sent DM's plaintext to the pod
                    podArchiveDmMessage(_sendView.id, _dmRecord).catch(() => {});
                }

                if (_durableDm) await _dmOutbox.send(clientMsgId);

                // A pod session that lapsed (boundWebId stays set until sign-out)
                // still goes through here: the write fails and is queued, so the
                // message goes out after signing in again instead of vanishing.
                // An encrypted native room is never mirrored here in plain text; its
                // gateway already keeps the sealed copy.
                if (_sendView?.type === 'local_room' && !(transport.mode !== 'web' && _nativeRoomE2e.encrypted(_sendView.id))
                    && (solidSession.info.isLoggedIn || boundWebId())) {
                    const _roomId = _sendView.id;
                    const _podMsg = {
                        content: content,
                        from_webid: selfWebId,
                        from_display_name: localStorage.getItem('proxion_display_name') || '',
                        timestamp: _clientTs,   // same key the optimistic render carries as pod_ts
                        reply_to_id: _sendReply?.id || null,
                        reply_to_timestamp: _sendReply?.ts || null,   // R101.1
                        // Which owner's room keys seal this message (room-e2e-keys.js).
                        room_owner: _remoteRooms[_roomId]?.owner || null,
                    };
                    const _remoteRoom = _remoteRooms[_roomId];
                    if (_remoteRoom) {
                        // R106: a joined room lives on the owner's pod. We have ACL,
                        // so write the message straight into their Long Chat container.
                        // A failed write is queued like an owned room's, with the
                        // container, so it is not lost on a reload.
                        sendStatus.trackPodWrite(clientMsgId, async () => {
                            const _res = await podWriteChatMessageAtResult(_remoteRoom.container, clientMsgId, _podMsg);
                            const ok = _res.ok;
                            if (ok) podQueueRemove(clientMsgId);
                            else if (_res.status === 403 && !_res.policy) {
                                // A lapsed session can also deny a write. Keep it
                                // queued unless independent access checks confirm removal.
                                const access = await webRoomAccess?.check(_roomId, { denied: true });
                                if (access === 'removed') podQueueRemove(clientMsgId);
                                else {
                                    await _retainPodWrite({ message_id: clientMsgId, room_id: _roomId, from_webid: _podMsg.from_webid,
                                        msg: _podMsg, container: _remoteRoom.container });
                                    _schedulePodQueueRetry();
                                }
                            } else {
                                await _retainPodWrite({ message_id: clientMsgId, room_id: _roomId, from_webid: _podMsg.from_webid,
                                    msg: _podMsg, container: _remoteRoom.container });
                                _schedulePodQueueRetry();
                            }
                            return ok;
                        });
                    } else {
                        // D2 write-through + D3 durable queue: the send is not durably
                        // done until the pod write lands. Track it (shows a "not saved to
                        // your pod" retry on failure) and, if it fails, persist it to the
                        // offline queue so a reload/offline does not lose it; it flushes
                        // in order on reconnect. Remove on success (idempotent re-run).
                        sendStatus.trackPodWrite(clientMsgId, async () => {
                            const ok = await podWriteMessageJsonLd(_roomId, clientMsgId, _podMsg, true);
                            if (ok) podQueueRemove(clientMsgId);
                            else {
                                await _retainPodWrite({ message_id: clientMsgId, room_id: _roomId, from_webid: _podMsg.from_webid, msg: _podMsg });
                                _schedulePodQueueRetry();
                            }
                            return ok;
                        });
                        podWriteMessageWithIndex(_roomId, {
                            message_id: clientMsgId,
                            room_id: _roomId,
                            from_webid: selfWebId,
                            from_display_name: localStorage.getItem('proxion_display_name') || '',
                            content: content,
                            timestamp: _podMsg.timestamp,
                        }).catch(() => {});
                    }
                }
                return { queued: true, id: clientMsgId };
            }
        }

        // Chunked file transfer (R39) lives in filetransfer.js (R40 extraction).
        const fileTransfer = createFileTransfer({
            sendCmd, showToast, renderMessage, persistMessage: dmHistorySave,
            getContext: () => JSON.stringify([selfWebId, clientDid, authContext().epoch, tabLock.isLeader()]),
            getActiveView: () => activeView,
            // A chunked file names its sender by did (cross-gateway: the peer's
            // gateway did, which is what the contact is keyed by).
            resolveSender: (webid) => {
                const certId = peerDidToCertId[webid];
                const peer = Object.values(localDmPeers).find(p => p && p.peer_webid === webid);
                const contactName = certId && _threadNames[certId] && !_threadNames[certId].endsWith('…') ? _threadNames[certId] : '';
                return { threadId: certId || '', name: contactName || peer?.display_name || '' };
            },
        });
        _resetLegacyTransfers = () => fileTransfer.reset();

        function _roomMediaContext(target = null) {
            target ||= captureMediaTarget({ getSocket: () => socket, getActiveView: () => activeView,
                getSessionId: _webRoomSessionId, canSend: () => _conversationSupports('files') });
            if (!target || !_isPodRoomView(target.view)) return null;
            const rec = crossRooms?.room(target.view.id) || _podPinRoom(target.view);
            const actor = transport.mode === 'web' ? selfWebId : crossMode?.state().webid;
            if (!rec?.container || !actor) return null;
            return { actor, owner: rec.owner, roomId: target.view.id, container: rec.container,
                senderName: localStorage.getItem('proxion_display_name') || '',
                current: () => target.current() && actor === (transport.mode === 'web' ? selfWebId : crossMode?.state().webid),
                fetch: (url, options) => transport.mode === 'web' ? solidSession.fetch(url, options) : crossMode.bridge.fetch(url, options) };
        }
        _roomMedia = createRoomMedia({ getContext: _roomMediaContext, showToast,
            post: async (draft, ctx, current) => {
                if (!_identityPrivKey || !clientDid) return { ok: false };
                const io = crossRooms?.isPodRoom(ctx.roomId) ? crossRooms.io : null;
                const read = () => io ? io.podReadChatDayAt(ctx.container, draft.timestamp, ctx.roomId, ctx.owner)
                    : podReadChatDayAt(ctx.container, draft.timestamp, ctx.roomId, ctx.owner);
                let message = (await read()).find(candidate => candidate.message_id === draft.id);
                if (!current()) return { ok: false };
                if (!message) {
                    if (ctx.actor === ctx.owner) {
                        const descriptor = io ? await io.podReadRoomDescriptor(ctx.roomId) : await podReadRoomDescriptor(ctx.roomId);
                        if (!current() || !descriptor || descriptor.closed) return { ok: false };
                    }
                    const msg = { content: draft.content, timestamp: draft.timestamp, from_webid: ctx.actor,
                        from_display_name: draft.senderName || '', room_owner: ctx.owner };
                    const saved = io ? await io.podWriteChatMessageAtResult(ctx.container, draft.id, msg)
                        : await podWriteChatMessageAtResult(ctx.container, draft.id, msg);
                    if (!current()) return { ok: false };
                    // A lost response can still have committed the append.
                    message = (await read()).find(candidate => candidate.message_id === draft.id);
                    if (!saved.ok && !message) return { ok: false };
                }
                return { ok: !!(current() && message?.sender_verified && message.from_webid === ctx.actor && message.content === draft.content), message };
            },
            onMessage: (message, ctx) => renderMessage({ ...message, thread_id: ctx.roomId, local: true, own: true, from_webid: selfWebId }),
        });

        function _dmMediaContext(target = null) {
            target ||= captureMediaTarget({ getSocket: () => socket, getActiveView: () => activeView,
                getSessionId: _webRoomSessionId, canSend: () => _conversationSupports('files') });
            if (!target || !_isPodDmView(target.view)) return null;
            const actor = transport.mode === 'web' ? selfWebId : crossMode?.state().webid;
            const epoch = authContext().epoch, bridgeEpoch = crossMode?.generation() || 0;
            const peerWebId = target.view.peerWebid || target.view.peerDid || (isDmPeerWebId(target.view.id) ? target.view.id : null);
            if (!actor || !peerWebId) return null;
            return {
                actor, peerWebId, threadId: target.view.id, selfId: selfWebId,
                senderName: localStorage.getItem('proxion_display_name') || '',
                current: () => target.current() && tabLock.isLeader() && epoch === authContext().epoch
                    && bridgeEpoch === (crossMode?.generation() || 0)
                    && actor === (transport.mode === 'web' ? selfWebId : crossMode?.state().webid),
                fetch: (url, options) => transport.mode === 'web' ? solidSession.fetch(url, options) : crossMode.bridge.fetch(url, options),
                readFetch: (url, options) => transport.mode === 'web' ? fetch(url, { ...options, credentials: 'omit' }) : crossMode.bridge.fetch(url, options),
            };
        }
        function _directFileError(reason) {
            showToast(t(directFileReasonKey(reason)), 'error');
        }
        // Settings > Privacy: photos lose location and camera metadata before any send route.
        const _photoMetadataStripping = () => { try { return localStorage.getItem('proxion_keep_photo_metadata') !== '1'; } catch { return true; } };
        async function _preparePhoto(blob) {
            if (!_photoMetadataStripping()) return blob;
            try {
                const { blob: clean, stripped } = await stripPhotoMetadata(blob);
                if (!stripped) return blob;
                return typeof File === 'function' && blob instanceof File
                    ? new File([clean], blob.name, { type: blob.type, lastModified: blob.lastModified }) : clean;
            } catch { return blob; }
        }
        async function _sendBrowserRoomAttachment(blob, metadata, target) {
            blob = await _preparePhoto(blob);
            if (transport.mode !== 'web' && _desktopDirectEnabled() && crossRooms?.isPodRoom(target.view.id)) {
                if (!_desktopDirect?.rooms) { const reason = _desktopDirectUnready(); _directFileError(reason); return { ok: false, reason }; }
                const result = await _desktopDirect.rooms.offerRoomFile(target.view.id, blob, metadata);
                if (!result.ok) _directFileError(result.reason);
                return result;
            }
            if (transport.mode !== 'web' || _browserRoomFileMode === 'legacy') return _roomMedia.send(blob, metadata, target);
            if (_browserRoomFileMode !== 'direct') { _directFileError('file_sends_paused'); return { ok: false, reason: 'file_sends_paused' }; }
            const ctx = _roomMediaContext(target);
            if (!ctx || !_browserRoomDirect || !ctx.current()) { _directFileError('context_changed'); return { ok: false, reason: 'context_changed' }; }
            return _browserRoomDirect.offerFile(ctx.roomId, blob, metadata, { current: ctx.current });
        }
        async function _sendBrowserDmAttachment(blob, metadata, target) {
            blob = await _preparePhoto(blob);
            if (transport.mode !== 'web' && _desktopDirectEnabled()) {
                if (!_desktopDirect) { const reason = _desktopDirectUnready(); _directFileError(reason); return { ok: false, reason }; }
                const peerWebId = target.view.peerWebid || target.view.peerDid || target.view.id;
                const result = await _desktopDirect.adapter.sendAttachment(peerWebId, blob, metadata, { current: target.current });
                if (!result.ok) _directFileError(result.reason);
                return result;
            }
            if (transport.mode !== 'web' || !_directFileProtocolEnabled) return _dmMedia.send(blob, metadata, target);
            const ctx = _dmMediaContext(target);
            if (!ctx || !_browserDirectFiles) { _directFileError('context_changed'); return { ok: false }; }
            const result = await _browserDirectFiles.send(ctx.peerWebId, blob, metadata, { current: ctx.current });
            if (result.transferId) _podUpdateDmIndex(ctx.peerWebId, true).catch(() => {});
            if (!result.ok) _directFileError(result.reason);
            return result;
        }
        // Native (did:key) chats on desktop: files go device to device or not at all.
        // A contact without a published key cannot be reached privately, so files
        // to them are refused rather than sent through the gateway in plaintext.
        function _nativeDirectTarget(view) {
            return transport.mode !== 'web' && _desktopDirectEnabled() && !!_nativeDirectPeer(view);
        }
        async function _sendNativeDirectAttachment(blob, metadata, target) {
            const peer = _nativeDirectPeer(target.view);
            const reason = !secondary.mustSeal(target.view) ? 'native_unkeyed' : !_nativeDirect ? _desktopDirectUnready() : null;
            if (reason) { _directFileError(reason); return { ok: false, reason }; }
            blob = await _preparePhoto(blob);
            if (!target.current()) return { ok: false, reason: 'context_changed' };
            const result = await _nativeDirect.service.send(peer, blob, metadata, { current: target.current });
            if (!result.ok) _directFileError(result.reason);
            return result;
        }
        _dmMedia = createDmMedia({
            getContext: _dmMediaContext, showToast, store: _dmMediaStore,
            isDelivered: row => _dmOutbox.peerConfirmed(row.id),
            afterDelivery: (row, ctx) => ctx.current() && _dmOutbox.releaseMedia(row.id),
            confirmResend: () => new Promise(resolve => showConfirm(t('dmMedia.legacyConfirm'), () => resolve(true), () => resolve(false))),
            confirmCleanup: () => new Promise(resolve => showConfirm(t('dmMedia.cleanupConfirm'), () => resolve(true), () => resolve(false),
                { title: t('dmMedia.removeUnused'), confirmLabel: t('dmMedia.removeUnused'), danger: true })),
            post: async (draft, ctx, current) => {
                if (!clientDid || !current()) return { ok: false };
                if (!(transport.mode === 'web' ? _podDmEngine : crossMode)) return { ok: false };
                const accepted = draft.delivered || await deliverDmMedia(draft, ctx, {
                    outbox: _dmOutbox, current, obtainKey: _obtainPeerKey, hasKey: isE2EEnabled, getPeerPub: cachedPeerPub,
                    getPeerDevices: () => transport.mode === 'web' ? identity.devicesForPeer(ctx.peerWebId) : [],
                    getOwnDevices: () => transport.mode === 'web' ? identity.ownOtherDevices() : [],
                    getDeviceId: () => clientDid, getPub: myX25519PubB64u,
                });
                if (!accepted) return { ok: false };
                const message = draft.delivered || {
                    message_id: draft.id, thread_id: ctx.threadId, from_webid: ctx.selfId,
                    from_display_name: draft.senderName, content: draft.content, timestamp: draft.timestamp,
                    sender_verified: true, own: true, local: true,
                };
                if (!current()) return { ok: true, message, historySaved: false };
                const historySaved = await dmHistorySave(message);
                if (transport.mode === 'web') _podUpdateDmIndex(ctx.threadId, true).catch(() => {});
                return { ok: true, message, historySaved };
            },
            onMessage: (message, ctx) => _handleEventAsync({ ...message, type: 'message', source: 'local_dm', thread_id: ctx.threadId, local: true, own: true }, true),
        });

        async function _forwardPrivateMedia(id, destination, modalCurrent) {
            const source = _dmMediaContext(), message = messageMap[id];
            const content = message?.content;
            let navigated = false;
            const current = () => !!source?.current() && modalCurrent() && messageMap[id] === message
                && !message?.deleted && message?.content === content;
            const queued = await forwardDmMedia({ message, source, current, send: (blob, metadata) => {
                const peer = localDmPeers[destination.id];
                if (!current() || !peer || peer.peer_webid !== destination.peerWebId || blocks.isBlocked(peer.peer_webid)) return;
                if (peer.cert) openContactThread({ certificate_id: destination.id, display_name: peer.display_name, peer_did: peer.peer_webid });
                else openLocalDmThread(destination.id, destination.name, peer.peer_webid);
                navigated = true;
                const target = captureMediaTarget({ getSocket: () => socket, getActiveView: () => activeView,
                    getSessionId: _webRoomSessionId, canSend: () => _conversationSupports('files') && !blocks.isBlocked(peer.peer_webid) });
                if (target) {
                    const destinationCurrent = target.current;
                    target.current = () => destinationCurrent() && modalCurrent();
                }
                const ctx = target && _dmMediaContext(target);
                if (!ctx || ctx.actor !== source.actor || ctx.peerWebId !== destination.peerWebId) {
                    showToast(t('dmMedia.forwardFailed'), 'error'); return;
                }
                return _sendBrowserDmAttachment(blob, metadata, target);
            } });
            // Preparation errors already explain themselves in the destination.
            // Its picker can no longer retry the original source view.
            if (navigated && !queued && modalCurrent()) document.getElementById('forward-modal').style.display = 'none';
            return queued;
        }

        function _inventoryIdentity() {
            if (transport.mode === 'web') return solidSession.info.isLoggedIn && podStorageRoot()
                ? { actor: solidSession.info.webId, root: podStorageRoot() } : null;
            const state = crossMode?.state();
            return crossMode?.isReady() && state.webid && state.pod_root ? { actor: state.webid, root: state.pod_root } : null;
        }
        function _storageContext() {
                const inventoryAccount = _inventoryIdentity(), capturedSocket = socket, session = _webRoomSessionId();
                if (!inventoryAccount || document.getElementById('settings-modal').style.display !== 'flex') return null;
                return { ...inventoryAccount, binary: transport.mode === 'web', cleanup: transport.mode === 'web',
                    fetch: (url, options) => transport.mode === 'web' ? solidSession.fetch(url, options) : crossMode.bridge.fetch(url, options),
                    current: () => {
                        const now = _inventoryIdentity();
                        return now?.actor === inventoryAccount.actor && now.root === inventoryAccount.root && socket === capturedSocket
                            && session === _webRoomSessionId() && document.getElementById('settings-modal').style.display === 'flex';
                    },
                };
        }
        _podCapacity = createPodCapacityUi({ getContext: _storageContext });
        _assetInventory = createAssetInventoryUi({
            getContext: _storageContext,
            confirmRemove: ({ room, row }) => {
                let cancel;
                const promise = new Promise(resolve => { cancel = showConfirm(
                    t('storage.confirm', { room, name: row.name, size: row.size === null ? t('storage.unknown') : formatFileSize(row.size) }),
                    () => resolve(true), () => resolve(false),
                    { title: t('storage.remove'), confirmLabel: t('storage.remove'), danger: true, checkLabel: t('storage.confirmCheck') }); });
                return { promise, cancel };
            },
            saveFile: (bytes, name) => {
                const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' })), link = document.createElement('a');
                link.href = url; link.download = name; document.body.appendChild(link); link.click(); link.remove();
                setTimeout(() => URL.revokeObjectURL(url), 60000);
            },
            onRemoved: () => _podCapacity.refresh(),
            getRoomName: id => _threadNames[id] || crossRooms?.room(id)?.title || id,
            getReferences: id => allMessages.filter(message => message.thread_id === id && message.sender_verified && !message.deleted)
                .flatMap(message => parseRoomAttachment(message.content)?.chunks || [])
                .map(url => url.startsWith('asset-') ? (_inventoryIdentity()?.root || '') + 'proxion/rooms/' + id + '/' + url : url),
        });

        document.getElementById('message-feed').addEventListener('click', async event => {
            if (await _browserRoomDirect?.handleFeedClick(event)) return;
            const button = event.target.closest('[data-room-asset]');
            if (button && !button.disabled) {
                const ctx = _roomMediaContext(), id = button.dataset.roomAsset, message = messageMap[id];
                if (!ctx || !message?.sender_verified || !parseRoomAttachment(message.content, ctx.container)) return;
                const content = message.content;
                button.disabled = true;
                const result = await createRoomAttachments({ fetch: ctx.fetch, current: ctx.current }).download(ctx.container, content);
                if (!ctx.current() || messageMap[id]?.content !== content || messageMap[id]?.deleted) return;
                if (result.ok) message.file = { ...message.file, data_b64: _u8ToB64(result.bytes), unavailable: false };
                else { message.file = { ...message.file, unavailable: true }; showToast(t('roomMedia.downloadFailed'), 'error'); }
                rendering.refreshMessage(id);
                return;
            }
            const dmBtn = event.target.closest('[data-dm-asset]');
            if (dmBtn && !dmBtn.disabled) {
                const ctx = _dmMediaContext(), id = dmBtn.dataset.dmAsset, message = messageMap[id];
                if (!ctx || !message || (!message.sender_verified && message.from_webid !== selfWebId) || !parseDmAttachment(message.content)) return;
                const content = message.content;
                const manifest = parseDmAttachment(content);
                dmBtn.disabled = true;
                const senderWebId = message.from_webid === selfWebId ? ctx.actor : message.from_webid;
                const result = await createDmAttachments({ fetch: ctx.readFetch, current: ctx.current, getSelfWebId: () => ctx.actor }).download(senderWebId, content);
                if (!ctx.current() || messageMap[id]?.content !== content || messageMap[id]?.deleted) return;
                if (result.ok) {
                    message.file = { ...message.file, data_b64: _u8ToB64(result.bytes), unavailable: false };
                    if (manifest?.kind === 'voice') {
                        message.content_type = 'audio';
                        message.audio_b64 = _u8ToB64(result.bytes);
                        message.duration_ms = manifest.durationMs;
                    }
                } else {
                    message.file = { ...message.file, unavailable: true };
                    showToast(t('roomMedia.downloadFailed'), 'error');
                }
                if (result.ok) await dmHistorySave(message);
                if (ctx.current()) rendering.refreshMessage(id);
            }
        });

        const ROOM_FILE_MB = ROOM_FILE_BYTES / (1024 * 1024);
        // Size and destination limits, checked before the confirm dialog so the
        // user is not asked to confirm a file that is then refused.
        function attachmentBlockReason(file) {
            const view = activeView;
            if (!file || !view) return null;
            const sealFile = secondary.mustSeal(view);
            // The receiver refuses a type outside the allowlist, which used to
            // surface only as "File declined" after the whole confirm. An untyped
            // file is sniffed by the gateway on the plain path, but a sealed one
            // goes out as application/octet-stream, which is not allowed.
            const mime = (file.type || '').toLowerCase().split(';')[0].trim();
            if (_isPodDmView(view)) {
                const podDmMax = (transport.mode === 'web' && _directFileProtocolEnabled) ? DIRECT_STREAM_MAX_BYTES : DM_ASSET_MAX;
                if (file.size > podDmMax) return 'file.podDmTooLarge';
                if (!FILE_MIMES.has(mime)) return 'error.file_type_not_allowed';
                return null;
            }
            if (typeof _nativeDirectTarget === 'function' && _nativeDirectTarget(view)) {
                if (file.size > DIRECT_STREAM_MAX_BYTES) return 'file.tooLarge';
                if (!FILE_MIMES.has(mime)) return 'error.file_type_not_allowed';
                return null;
            }
            if (_isPodRoomView(view) && transport.mode === 'web' && _browserRoomFileMode !== 'legacy') {
                if (file.size > DIRECT_STREAM_MAX_BYTES) return 'file.tooLarge';
                if (!FILE_MIMES.has(mime)) return 'error.file_type_not_allowed';
                return null;
            }
            if ((mime || sealFile || _isPodRoomView(view)) && !FILE_MIMES.has(mime)) return 'error.file_type_not_allowed';
            const inlineMax = inlineFileLimit(view.type, sealFile ? FILE_TAG_BYTES : 0);
            if (file.size <= inlineMax) return null;
            if (file.size > 25 * 1024 * 1024 - (sealFile ? FILE_TAG_BYTES : 0)) return 'file.tooLarge';
            const isDm = view.type === "dm" || view.type === "local_dm";
            if (!isDm) return 'file.roomTooLarge';
            if (!view.peerWebid) return 'file.largeDmOnly';
            return null;
        }

        // Single attachment entry point — used by the file picker, clipboard
        // paste, drag-drop, and the GIF tray (R58). Routes small files inline
        // and large DM ones (>512 KB) through the chunked DM-only path.
        // R59B: oversized still images headed to a ROOM are downscaled to fit
        // the room cap (2 MB) instead of being refused outright.
        async function sendAttachmentFile(file, opts = {}) {
            if (!file || !socket || !activeView) return;
            const target = opts.target || captureMediaTarget({ getSocket: () => socket, getActiveView: () => activeView,
                getSessionId: _webRoomSessionId, canSend: () => _conversationSupports('files') });
            const current = () => {
                if (target?.current()) return true;
                showToast(t('media.conversationChanged'), 'error'); return false;
            };
            if (!current()) return;
            const view = target.view;
            const roomDirectCapable = _isPodRoomView(view) && typeof transport !== 'undefined' && transport.mode === 'web'
                && typeof _browserRoomFileMode !== 'undefined' && _browserRoomFileMode !== 'legacy';
            if (!roomDirectCapable && needsDownscale(file, view.type)) {
                try {
                    file = await downscaleImage(file);
                    showToast(t('file.reduced'));
                } catch (_) { /* fall through to the existing size toasts */ }
            }
            file = await _preparePhoto(file);
            if (!current()) return;
            // DM to a keyed peer: the file is encrypted end to end, which adds
            // the AES-GCM tag to what the inline cap has to hold.
            if (_isPodRoomView(view)) {
                const sendRoom = typeof _sendBrowserRoomAttachment === 'function' ? _sendBrowserRoomAttachment : _roomMedia.send;
                await sendRoom(file, { name: file.name, mime: (file.type || 'application/octet-stream').toLowerCase().split(';')[0].trim(), spoiler: opts.spoiler }, target);
                return;
            }
            if (_isPodDmView(view)) {
                await _sendBrowserDmAttachment(file, { name: file.name, mime: (file.type || 'application/octet-stream').toLowerCase().split(';')[0].trim(), spoiler: opts.spoiler }, target);
                return;
            }
            if (typeof _nativeDirectTarget === 'function' && _nativeDirectTarget(view)) {
                await _sendNativeDirectAttachment(file, { name: file.name, mime: (file.type || 'application/octet-stream').toLowerCase().split(';')[0].trim(), spoiler: opts.spoiler }, target);
                return;
            }
            if (view.type === 'local_room' && _isSealedNativeRoom(view.id)) { showToast(t('room.e2eNoFiles'), 'error'); return; }
            const sealFile = secondary.mustSeal(view);
            const inlineMax = inlineFileLimit(view.type, sealFile ? FILE_TAG_BYTES : 0);
            if (file.size > 25 * 1024 * 1024 - (sealFile ? FILE_TAG_BYTES : 0)) { showToast(t('file.tooLarge')); return; }
            if (file.size > inlineMax && !(sealFile && _nativeMedia.chunksAvailable())) {
                const isDm = view.type === "dm" || view.type === "local_dm";
                const peerWebid = view.peerWebid || "";
                if (file.size > 25 * 1024 * 1024 - (sealFile ? FILE_TAG_BYTES : 0)) { showToast(t('file.tooLarge')); return; }
                if (!isDm) { showToast(t('file.roomTooLarge', { mb: ROOM_FILE_MB })); return; }
                if (!peerWebid) { showToast(t('file.largeDmOnly')); return; }
                if (sealFile) showToast(t('nativeMedia.legacy'), 'warning');
                const xferOpts = { isCurrent: target.current, ...(sealFile ? { seal: (u8, meta) => secondary.sealFile(view, u8, meta, { echo: false }) } : {}) };
                fileTransfer.sendFileChunked(file, peerWebid, xferOpts).catch(err => {
                    console.warn("chunked send failed", err);
                    showToast(t('file.sendFailed'));
                });
                return;
            }
            // Natural size travels with the file so receivers reserve the box.
            const dims = await measureMedia(file);
            if (!current()) return;
            if (sealFile) {
                if (_nativeMedia.available()) {
                    if (!dmHistoryEnabled()) { showToast(t('nativeMedia.historyRequired'), 'warning'); return; }
                    try {
                        const draft = await _nativeMedia.sender.enqueue(file, view, {
                            name: file.name, mime: file.type || 'application/octet-stream',
                            width: dims?.width, height: dims?.height, spoiler: opts.spoiler === true });
                        if (!current()) return;
                        showToast(t('nativeMedia.saved'));
                        await _nativeMedia.sender.retry(draft.id);
                    } catch (err) { console.warn('[native-media] send pending:', err); showToast(t('file.sendFailed'), 'error'); }
                    return;
                }
                showToast(t('nativeMedia.legacy'), 'warning');
                if (!socket || socket.readyState !== WebSocket.OPEN) { showToast(t('file.notConnected')); return; }
                let sealed;
                try {
                    const u8 = new Uint8Array(await file.arrayBuffer());
                    sealed = await secondary.sealFile(view, u8, {
                        name: file.name, mime: file.type || "application/octet-stream", size: u8.length,
                        width: dims?.width, height: dims?.height, spoiler: opts.spoiler === true,
                    });
                } catch (err) { sealed = null; console.warn('[e2e] file seal failed; not sending:', err); }
                if (!current()) return;
                if (!sealed) { showToast(t('file.sendFailed')); return; }
                // Name, type, size, dimensions and the spoiler flag are inside the
                // sealed header; the gateway sees only ciphertext.
                sendCmd("send_file", {
                    cert_id: view.id, filename: SEALED_FILE_NAME, mime_type: SEALED_FILE_MIME,
                    data_b64: _u8ToB64(sealed.ct), ...sealed.hdr,
                });
                return;
            }
            const reader = new FileReader();
            reader.onerror = () => { if (target.current()) showToast(t('file.sendFailed'), 'error'); };
            reader.onload = () => {
                if (!current()) return;
                const base64 = reader.result.split(',')[1];
                const fileMsgId = crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36));
                const payload = {
                    filename: file.name,
                    mime_type: file.type || "application/octet-stream",
                    data_b64: base64,
                };
                if (dims) { payload.width = dims.width; payload.height = dims.height; }
                if (opts.spoiler === true) payload.spoiler = true;   // R60C
                if (view.type === "dm" || view.type === "local_dm") payload.cert_id = view.id;
                else payload.room_id = view.id;
                // sendCmd silently drops when the socket isn't open — for a file
                // (effortful to re-pick) surface that instead of losing it silently.
                if (!socket || socket.readyState !== WebSocket.OPEN) {
                    showToast(t('file.notConnected'));
                    return;
                }
                sendCmd("send_file", payload);
                if (view.type === 'local_room') {
                    podUploadFile(view.id, fileMsgId, file.name, file).catch(() => {});
                }
            };
            reader.readAsDataURL(file);
        }

        // R60C: one confirm for every attachment entry point (picker, paste,
        // drop) with a mark-as-spoiler option for images. Resolves
        // {ok, spoiler} — spoiler row only shows for image files.
        function confirmAttachment(file, batch = null) {
            return new Promise((resolve) => {
                const modal = document.getElementById('file-confirm-modal');
                if (!modal) { resolve({ ok: true, spoiler: false }); return; }
                // Several dropped files are confirmed one at a time ("2 of 3").
                document.getElementById('file-confirm-msg').textContent = batch && batch.total > 1
                    ? t('file.confirmSendOf', { filename: file.name || 'file', index: batch.index, total: batch.total })
                    : t('file.confirmSend', { filename: file.name || 'file' });
                const row = document.getElementById('file-confirm-spoiler-row');
                const cb = document.getElementById('file-confirm-spoiler');
                const isImage = (file.type || '').startsWith('image/');
                if (row) row.style.display = isImage ? '' : 'none';
                if (cb) cb.checked = false;
                const done = (ok) => {
                    modal.style.display = 'none';
                    resolve({ ok, spoiler: !!(isImage && cb?.checked) });
                };
                document.getElementById('file-confirm-cancel').onclick = () => done(false);
                document.getElementById('file-confirm-cancel').setAttribute('data-modal-cancel', '');
                document.getElementById('file-confirm-ok').onclick = () => done(true);
                modal.style.display = 'flex';
            });
        }

        async function confirmAndSend(file, batch = null) {
            // Check this conversation's file protocol for picker, paste and drop.
            if (!_conversationSupports('files')) return;
            const target = captureMediaTarget({ getSocket: () => socket, getActiveView: () => activeView,
                getSessionId: _webRoomSessionId, canSend: () => _conversationSupports('files') });
            if (!target) return;
            // Downscale first, so the confirm shows the file that will be sent
            // and a photo that cannot be made to fit is refused before it.
            const roomDirectCapable = activeView && _isPodRoomView(activeView) && typeof transport !== 'undefined' && transport.mode === 'web'
                && typeof _browserRoomFileMode !== 'undefined' && _browserRoomFileMode !== 'legacy';
            if (activeView && !roomDirectCapable && needsDownscale(file, activeView.type)) {
                try {
                    file = await downscaleImage(file);
                    showToast(t('file.reduced'));
                } catch (_) { /* refused below */ }
            }
            if (!target.current()) { showToast(t('media.conversationChanged'), 'error'); return; }
            const blocked = attachmentBlockReason(file);
            if (blocked) { showToast(t(blocked, { mb: ROOM_FILE_MB })); return; }
            const { ok, spoiler } = await confirmAttachment(file, batch);
            if (ok) await sendAttachmentFile(file, { spoiler, target });
        }

        // The attach control is a real button (a <label> for a hidden input is
        // not focusable); it forwards to the hidden file input.
        document.getElementById("attach-btn")?.addEventListener("click", () => {
            document.getElementById("file-input")?.click();
        });
        document.getElementById("file-input").onchange = (e) => {
            const file = e.target.files[0];
            if (file) confirmAndSend(file);
            e.target.value = "";
        };

        // R58: GIF/meme tray — starred images, re-sent through the normal path.
        const gifTray = createGifTray({ showToast, sendAttachmentFile, getScope: _referenceScope,
            getView: () => activeView, getViewRevision: () => _referenceViewRevision, canSend: () => !!activeView && _conversationSupports('files') });
        gifTray.wireGifTray();

        // R58: paste an image into the composer → confirm → send as attachment.
        document.getElementById("message-input")?.addEventListener("paste", (e) => {
            if (!_conversationSupports('files')) return;
            const items = e.clipboardData?.items || [];
            for (const item of items) {
                if (item.kind === "file" && item.type.startsWith("image/")) {
                    const file = item.getAsFile();
                    if (!file) continue;
                    e.preventDefault();
                    confirmAndSend(file);   // R60C: shared confirm w/ spoiler option
                    return;
                }
            }
        });

        // R58: drag-drop onto the conversation → confirm → send. Document-level
        // guards stop the browser from navigating away on a stray drop.
        {
            const _dropTargets = ["message-feed", "message-form"].map(id => document.getElementById(id)).filter(Boolean);
            document.addEventListener("dragover", (e) => e.preventDefault());
            document.addEventListener("drop", (e) => e.preventDefault());
            // Every dropped file goes through the shared confirm (R60C), one
            // after another, so size limits and the spoiler option still apply.
            const _sendDropped = async (files) => {
                for (let i = 0; i < files.length; i++) {
                    await confirmAndSend(files[i], { index: i + 1, total: files.length });
                }
            };
            const _zones = _dropTargets.map(el => createDropZone(el, { onFiles: _sendDropped, onError: () => showToast(t('common.updateFailed')) }));
            // Esc mid-drag or a drop outside the targets: clear any highlight.
            const _resetZones = () => _zones.forEach(z => z.reset());
            document.addEventListener("dragend", _resetZones);
            document.addEventListener("drop", _resetZones);
        }

        // --------------- System messages ---------------
        // A moderation line (ban / mute ...) in the room it happened in, naming
        // the member as the member list does rather than by a key fragment.
        function _moderationNote(event, key, vars = {}) {
            if (!activeView || activeView.id !== event.room_id) return;
            const m = currentRoomMembers.find(x => x.webid === event.webid);
            const name = event.display_name || m?.display_name || String(event.webid || '').slice(-12);
            _appendSystemMsg(t(key, { name, ...vars }));
        }

        function _appendSystemMsg(text) {
            const feed = document.getElementById("message-feed");
            if (!feed) return;
            const el = document.createElement("div");
            el.className = "system-msg";
            el.textContent = text;
            rendering.ensureDateDivider(new Date().toISOString());
            feed.appendChild(el);
            feed.scrollTop = feed.scrollHeight;
        }

        // showToast: moved to notifications.js (createNotifications).

        // --------------- Copy fallback ---------------
        function showCopyModal(text) {
            const modal = document.getElementById("copy-modal");
            if (!modal) return;
            document.getElementById("copy-modal-text").value = text;
            modal.style.display = "flex";
            setTimeout(() => {
                const ta = document.getElementById("copy-modal-text");
                ta.focus();
                ta.select();
            }, 50);
        }

        // --------------- Add Contact modal ---------------


        function _openAddFriend(webid) {
            if (!webid || webid === selfWebId || webid === clientDid || blocks.isBlocked(webid)) return;
            if (transport.mode === 'web') {
                const state = _browserFriends?.stateFor(webid)?.state;
                if (!state || state === 'loading') { showToast(t('friends.loading')); return; }
                if (state === 'incoming') { _browserFriendsUi?.review(webid); return; }
                if (state === 'friends' || state === 'outgoing') return;
            } else if (peerDidToCertId[webid]) return;
            if (transport.mode === 'web' && !isDmPeerWebId(webid)) { showToast(t('contact.memberNeedsWebId')); return; }
            if (transport.mode === 'web') { _openFriendDialog(webid); return; }
            document.getElementById('add-peer-btn').click();
            const input = document.getElementById('add-peer-input');
            input.value = webid;
            input.focus();
        }

        function _openFriendDialog(webid = '') {
            document.getElementById('add-peer-btn').click();
            _addPeerPurpose = 'friend';
            document.getElementById('add-peer-title').textContent = t('friends.addTitle');
            document.getElementById('add-peer-contact-hint').textContent = t('friends.requestHint');
            document.getElementById('add-peer-submit-btn').textContent = t('friends.sendRequest');
            const input = document.getElementById('add-peer-input');
            input.value = webid; input.focus();
        }

        function _openDirectMessage(webid) {
            if (!webid || webid === selfWebId || webid === clientDid) return true;
            if (transport.mode !== 'web' && openContactByDid(webid)) return true;
            if (!isDmPeerWebId(webid)) {
                if (transport.mode !== 'web') return false;
                showToast(t('contact.memberNeedsWebId'));
                return true;
            }
            if (transport.mode !== 'web' && !crossMode?.isReady()) {
                showToast(t('contact.webIdNeedsPod'));
                return true;
            }
            if (transport.mode === 'web') {
                if (!localDmPeers[webid]) localDmPeers[webid] = { display_name: null, peer_webid: webid };
                _podUpdateDmIndex(webid, true).catch(() => {});
                window.proxionWebPresence?.subscribeContact(webid);
                _adoptWebProfileName(webid);
            } else _addCrossModeContact(webid, null);
            renderDmSidebar();
            openLocalDmThread(webid, localDmPeers[webid]?.display_name || dmFallbackName(webid), webid);
            return true;
        }

        const contactEntry = createContactEntry({
            getContext: () => JSON.stringify([_referenceScope(), _addPeerDialogGeneration]), getAccountContext: _referenceScope,
            getMode: () => transport.mode, getPurpose: () => _addPeerPurpose, getSocket: () => socket,
            getFriends: () => _browserFriends, canLookupWebId: () => !!crossMode?.isReady(),
            lookupWebId: webid => transport.mode === 'web'
                ? fetchAndCachePeerPub(webid, peerPodRootFromWebId(webid))
                : crossMode.fetchPeerPub(webid),
            openWebId: _openDirectMessage,
            discoverPeer: peerDiscovery.request, showToast,
        });
        const submitAddPeer = contactEntry.submit;
        _resetContactEntry = (close = false) => {
            contactEntry.reset(); peerDiscovery.reset();
            if (close) {
                _addPeerDialogGeneration++; _addPeerPurpose = 'contact';
                document.getElementById('add-peer-modal').style.display = 'none';
            }
        };
        // The modal body is a <form>: the Add button and Enter both submit it.
        document.getElementById("add-peer-form").addEventListener("submit", e => {
            e.preventDefault();
            submitAddPeer();
        });

        // --------------- Join Room modal ---------------
        // submitJoinRoom: moved to rooms.js (createRooms).
        document.getElementById("join-room-form").addEventListener("submit", e => {
            e.preventDefault();
            submitJoinRoom();
        });
        // Several modal buttons had NO click handler — only the input's Enter key
        // worked (the "Join" button did nothing), and the copy-modal fallback
        // (shown when the Clipboard API fails) couldn't be dismissed OR copied at
        // all. Wire each button to the obvious action.
        document.getElementById("join-room-cancel-btn").addEventListener("click", () => {
            document.getElementById("join-room-modal").style.display = "none";
        });
        document.getElementById("add-peer-cancel-btn").addEventListener("click", () => {
            _resetContactEntry();
            document.getElementById("add-peer-modal").style.display = "none";
            _addPeerPurpose = 'contact'; _addPeerDialogGeneration++;
        });
        document.getElementById("copy-modal-close-btn").addEventListener("click", () => {
            document.getElementById("copy-modal").style.display = "none";
        });
        document.getElementById("copy-modal-copy-btn").addEventListener("click", () => {
            const ta = document.getElementById("copy-modal-text");
            ta.focus(); ta.select();
            let ok = false;
            try { ok = document.execCommand("copy"); } catch (_) {}
            showToast(ok ? t('common.copied') : t('copy.pressToCopy'));
        });
        document.getElementById("ob-name").addEventListener("keydown", e => {
            if (e.key === "Enter") obStep2();
        });
        document.getElementById("ob-invite-code").addEventListener("keydown", e => {
            if (e.key === "Enter") obStep4Join();
        });

        // --------------- Thread Mute ---------------
        // _saveMuted / muteThread / unmuteThread / _rerenderMuteIcon:
        // moved to mute.js (createMute).

        // --------------- Sidebar Context Menu ---------------
        let _sctxTargetId = null;
        let _sctxTargetLi = null;
        function openSidebarCtx(e, threadId) {
            e.preventDefault();
            e.stopPropagation();
            _sctxTargetId = threadId;
            const threadMutedFlag = mutedThreads.has(threadId);
            document.getElementById("sctx-mute").style.display   = threadMutedFlag ? "none" : "";
            document.getElementById("sctx-unmute").style.display = threadMutedFlag ? "" : "none";
            // R59G: custom emoji is a room feature — hide for DM threads
            const _sctxEmoji = document.getElementById("sctx-emoji");
            if (_sctxEmoji) _sctxEmoji.style.display = localDmPeers[threadId] || _isPodRoomView({ id: threadId, type: 'local_room' })
                || !(roomCreatorOf.has(threadId) || roomAdminOf.has(threadId)) ? "none" : "";
            _sctxTargetLi = e.currentTarget instanceof Element ? e.currentTarget : null;
            const peer = localDmPeers[threadId]?.peer_webid || null;
            const isLocalRoom = _sctxTargetLi?.dataset.viewType === "local_room";
            document.getElementById("sctx-invite").hidden = !!localDmPeers[threadId] || !roomInviteUrls[threadId];
            document.getElementById("sctx-leave").hidden = !isLocalRoom
                || (roomCreatorOf.has(threadId) && !transport.supports("owner-leave"));
            document.getElementById("sctx-block").hidden = !peer;
            document.getElementById("sctx-profile").hidden = !peer;
            _setBlockLabel(document.getElementById("sctx-block-label"), peer);
            document.getElementById("sctx-remove-contact").hidden = !(peer && peerDidToCertId[peer]);
            const menu = document.getElementById("sidebar-ctx-menu");
            openMenu(menu, { x: e.clientX, y: e.clientY, opener: document.activeElement });
        }
        // The gateway keys mute by the PEER's webid (DMs) or room_id (rooms) so it
        // can honor mute for OFFLINE push. The thread-id -> identity reduction lives in
        // the identity resolver (R87); keep the name so _sendServerMute is untouched.
        function _serverMuteKey(threadId) {
            return identity.serverMuteKey(threadId);
        }
        function _sendServerMute(threadId, muted) {
            if (!socket || !threadId) return;
            const key = _serverMuteKey(threadId);
            if (key) socketSendOrQueue({ cmd: "set_thread_mute", mute_key: key, thread_id: threadId, muted });
        }
        document.getElementById("sctx-mute").onclick = () => {
            if (_sctxTargetId) { muteThread(_sctxTargetId); _sendServerMute(_sctxTargetId, true); }
            closeMenu(document.getElementById("sidebar-ctx-menu"));
        };
        document.getElementById("sctx-unmute").onclick = () => {
            if (_sctxTargetId) { unmuteThread(_sctxTargetId); _sendServerMute(_sctxTargetId, false); }
            closeMenu(document.getElementById("sidebar-ctx-menu"));
        };
        // Block and Remove contact, shared by the sidebar menu and the open
        // conversation's options menu.
        function _setBlockLabel(el, webid) {
            if (!el) return;
            const key = webid && blocks.isBlocked(webid) ? 'btn.unblock' : 'btn.block';
            el.dataset.i18n = key;
            el.textContent = t(key);
        }
        function _confirmRemoveContact(webid, onRemoved) {
            if (transport.mode === 'web' && _browserFriends?.stateFor(webid).state === 'friends') {
                const controller = _browserFriends, session = _webRoomSessionId();
                showConfirm(t('friends.removeConfirm'), async () => {
                    if (session !== _webRoomSessionId()) return;
                    const result = await controller.remove(webid);
                    if (session !== _webRoomSessionId()) return;
                    if (result.ok) onRemoved?.(); else showToast(t('friends.actionFailed'), 'error');
                }, null, { title: t('friends.remove'), confirmLabel: t('friends.remove'), danger: true });
                return;
            }
            const certId = webid ? peerDidToCertId[webid] : null;
            if (!certId || !socket) { showToast(t('contact.removeUnavailable')); return; }
            showConfirm(t('confirm.removeContact'), () => {
                socket.send(JSON.stringify({ cmd: 'revoke_contact', cert_id: certId }));
                onRemoved?.();
                showToast(t('contact.removed'));
            }, null, { title: t('confirm.removeContact.title'), confirmLabel: t('btn.removeContact'), danger: true });
        }
        // Invite and Leave act on the open room: open the row's conversation
        // first, then run the header's own action.
        function _sctxRunInView(headerBtnId) {
            const li = _sctxTargetLi;
            closeMenu(document.getElementById("sidebar-ctx-menu"));
            if (!li || !_sctxTargetId) return;
            if (activeView?.id !== _sctxTargetId) li.click();
            if (activeView?.id === _sctxTargetId) document.getElementById(headerBtnId)?.click();
        }
        document.getElementById("sctx-invite").onclick = () => _sctxRunInView("invite-btn");
        document.getElementById("sctx-leave").onclick = () => _sctxRunInView("leave-room-btn");
        document.getElementById("sctx-profile").onclick = () => {
            const p = localDmPeers[_sctxTargetId];
            closeMenu(document.getElementById("sidebar-ctx-menu"));
            if (p?.peer_webid) showContactProfile(p.peer_webid, p.display_name || '');
        };
        document.getElementById("sctx-block").onclick = () => {
            const peer = localDmPeers[_sctxTargetId]?.peer_webid;
            closeMenu(document.getElementById("sidebar-ctx-menu"));
            if (peer) blocks.toggle(peer);
        };
        document.getElementById("sctx-remove-contact").onclick = () => {
            const peer = localDmPeers[_sctxTargetId]?.peer_webid;
            closeMenu(document.getElementById("sidebar-ctx-menu"));
            if (peer) _confirmRemoveContact(peer);
        };
        document.getElementById("sctx-mark-read").onclick = () => {
            if (_sctxTargetId) {
                unreadCounts[_sctxTargetId] = 0;
                updateSidebarBadge(_sctxTargetId);
                _sendUpdateLastRead(_sctxTargetId);
            }
            closeMenu(document.getElementById("sidebar-ctx-menu"));
        };
        document.addEventListener("click", () => {
            closeMenu(document.getElementById("sidebar-ctx-menu"));
        });

        // --------------- @Mention Autocomplete ---------------
        // @-mention autocomplete moved to mentions.js (createMentions); wire it
        // to the message input here.
        mentions.attach(document.getElementById("message-input"));
        // R59C: :shortcode: autocomplete + composer emoji panel
        // (+R59G: the active room's custom emoji rides in the panel)
        const composerEmoji = createEmoji({
            getCustomEmoji: () => (activeView && activeView.type !== 'dm' && activeView.type !== 'local_dm')
                ? getRoomEmoji(activeView.id) : {},
        });
        composerEmoji.attach(document.getElementById("message-input"));
        // R59E: saved messages (private bookmarks)
        const savedMsgs = createSaved({ showToast, getScope: _referenceScope, navigateReference: reference => _referenceNavigation.navigate(reference) });
        _resetReferencePanels = () => { _closeImageTools(); _closeReactionPicker(); _referenceNavigation.cancel(); _resetForwardPanel(); closeCallPreview(); savedMsgs.reset(); closeSearch(); edit.reset(); closeContactProfile(); typing.reset(); };
        savedMsgs.wireSaved();
        // Re-render the Saved list after a deleted/expired message took its bookmark.
        function _refreshSavedPanel(removed) {
            if (!removed) return;
            try { savedMsgs.renderSaved(); } catch (_) { /* not wired yet */ }
        }
        // R59F: polls (plain-text message; votes are keycap reactions)
        const polls = createPolls({ showToast,
            getActiveView: () => activeView, getSessionId: () => _webRoomSessionId(),
            canCreatePoll: () => !!activeView && _conversationSupports('polls'),
            onUnavailable: () => showToast(t('poll.unavailable')),
        });
        polls.wirePolls();
        // R60B: meme generator (GIF-tray button + image-message caption action)
        const meme = createMeme({ showToast, sendAttachmentFile, getScope: () => JSON.stringify([_referenceScope(), _referenceViewRevision]),
            canSend: () => !!activeView && _conversationSupports('files') });
        const closeComposerTools = () => { polls.closePollModal(); composerEmoji.closePanel(); composerEmoji.closeEmojiDropdown(); mentions.closeMentionDropdown(); };
        _closeImageTools = () => { closeComposerTools(); roomEmoji.close(); gifTray.closeTray(); meme.closeMeme(); };
        _resetImageTools = () => { closeComposerTools(); roomEmoji.reset(); gifTray.closeTray(); meme.closeMeme(); };
        meme.wireMeme();
        // R59G: custom room emoji management modal
        roomEmoji.wireRoomEmoji();
        document.getElementById('sctx-emoji')?.addEventListener('click', () => {
            closeMenu(document.getElementById('sidebar-ctx-menu'));
            if (_sctxTargetId) roomEmoji.openManageModal(_sctxTargetId);
        });

        // --------------- Context Menu ---------------
        const _GIF_MIMES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'];
        function _isImageAttachment(m) {
            return !!(m?.file?.data_b64 && _GIF_MIMES.includes((m.file.mime_type || '').toLowerCase()));
        }
        // R60B: caption an image attachment into a meme.
        function _memeFromMsg(msgId) {
            const mm = messageMap[msgId];
            if (!mm?.file?.data_b64) return;
            const bin = atob(mm.file.data_b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            meme.openWithBlob(new Blob([bytes], { type: mm.file.mime_type }));
        }
        // R58: star an image attachment into the local GIF tray.
        function _saveGifFromMsg(msgId) {
            const m = messageMap[msgId];
            if (!m?.file?.data_b64) return;
            const scope = _referenceScope();
            const localOnly = Boolean(m.file._directHash || m.file._roomDirectId);
            saveFavorite({
                filename: m.file.filename, mime: m.file.mime_type, data_b64: m.file.data_b64, localOnly,
            }).then((r) => { if (scope === _referenceScope()) showToast(t(r === 'exists' ? 'gif.alreadySaved' : 'gif.saved')); })
              .catch(() => { if (scope === _referenceScope()) showToast(t('common.updateFailed')); });
        }

        let _ctxTarget = null; // { msgId, fromWebid, content, isOwn }

        function openCtxMenu(e, msgId) {
            e.preventDefault();
            e.stopPropagation();
            const msg = messageMap[msgId];
            if (!msg) return;
            _ctxTarget = {
                msgId,
                fromWebid: msg.from_webid,
                content: msg.content || "",
                // Same ownership test the message renderer uses for its Edit button.
                isOwn: msg.own === true || (!!selfWebId && msg.from_webid === selfWebId) ||
                    (!!selfPubHex && msg.from_pub_hex === selfPubHex),
            };
            const isOwn = _ctxTarget.isOwn;
            const friendButton = document.getElementById('ctx-add-friend');
            updateFriendAction(friendButton, msg.from_webid);
            if (isOwn) friendButton.hidden = true;
            const isImage = _isImageAttachment(msg);
            document.getElementById('ctx-forward').style.display = _canForwardMessage(msg) ? '' : 'none';
            document.getElementById('ctx-reshare').style.display = _canReshareLegacy(msg, isOwn) ? '' : 'none';
            document.getElementById("ctx-pin").style.display = (!_isPodRoomView(activeView) || roomCreatorOf.has(activeView.id)) ? "" : "none";
            document.getElementById("ctx-edit").style.display  = isOwn ? "" : "none";
            document.getElementById("ctx-delete").style.display = (isOwn || (_isPodRoomView(activeView) && roomCreatorOf.has(activeView.id))) ? "" : "none";
            document.getElementById("ctx-save-gif").style.display = isImage ? "" : "none";
            document.getElementById("ctx-meme").style.display = isImage ? "" : "none";
            // Local-only removal: offered where the hover bar used to offer it.
            document.getElementById("ctx-delete-me").style.display =
                (msgId.startsWith('native:') || isOwn) && (msg.local || activeView?.local) ? "" : "none";

            const menu = document.getElementById("ctx-menu");
            // Focus moves into the menu (menu.js). Escape/Tab, or activating an
            // item, returns it to the focused message, or to whatever had focus.
            const active = document.activeElement;
            const opener = (active && active.closest && active.closest(".message")) || active;
            const target = _ctxTarget;
            openMenu(menu, { x: e.clientX, y: e.clientY, opener, onClose: () => { if (_ctxTarget === target) _ctxTarget = null; } });
        }

        // Your own attachment stored on a pod (before direct transfers): send the
        // same verified bytes again as a direct transfer. The signed message is
        // never changed, and the pod copy stays until removed in Storage.
        function _canReshareLegacy(msg, isOwn) {
            if (!isOwn || transport.mode !== 'web' || !activeView || typeof msg?.content !== 'string') return false;
            if (_isPodRoomView(activeView)) return _browserRoomFileMode === 'direct' && !!_browserRoomDirect && msg.content.startsWith(ROOM_ASSET_PREFIX);
            if (_isPodDmView(activeView)) return _browserDmFileMode === 'direct' && !!_browserDirectFiles && msg.content.startsWith(DM_ASSET_PREFIX);
            return false;
        }
        async function _reshareLegacy(msgId) {
            const msg = messageMap[msgId], view = { ...activeView };
            if (!msg || !_canReshareLegacy(msg, true)) return;
            const reshare = createLegacyAttachmentReshare({ fetch: (url, options) => solidSession.fetch(url, options), getSelfWebId: () => selfWebId });
            const current = () => activeView?.id === view.id;
            let result;
            if (_isPodRoomView(view)) {
                const container = _roomMediaContext({ view, current })?.container || null;
                result = await reshare.reshareRoomAttachment({ roomId: view.id, container, message: { ...msg, sender_verified: true },
                    offerDirectFile: (roomId, blob, metadata) => _browserRoomDirect.offerFile(roomId, blob, metadata, { current }), current });
            } else {
                const peerWebId = view.peerWebid || view.peerDid || view.id;
                result = await reshare.reshareDmAttachment({ peerWebId, senderWebId: selfWebId, message: msg,
                    sendDirectFile: (peer, blob, metadata, options) => _browserDirectFiles.send(peer, blob, metadata, options), current });
            }
            if (result?.ok) showToast(t('msg.resharedDirect'));
            else _directFileError(result?.reason || 'unavailable');
        }

        function closeCtxMenu() {
            closeMenu(document.getElementById("ctx-menu"));
            _ctxTarget = null;
        }

        document.addEventListener("click", closeCtxMenu);
        // Escape with focus outside a menu still closes any open one (inside a
        // menu, menu.js handles it and restores focus to the opener).
        document.addEventListener("keydown", e => {
            if (e.key !== "Escape") return;
            closeCtxMenu();
            ["sidebar-ctx-menu", "delete-submenu", "member-context-menu"].forEach(id => {
                const m = document.getElementById(id);
                if (m) closeMenu(m);
            });
        });

        document.getElementById('ctx-reshare').onclick = () => {
            const id = _ctxTarget?.msgId;
            closeCtxMenu();
            if (id) _reshareLegacy(id).catch(() => _directFileError('unavailable'));
        };
        document.getElementById('ctx-add-friend').onclick = () => {
            const webid = _ctxTarget?.fromWebid;
            closeCtxMenu();
            _openAddFriend(webid);
        };
        document.getElementById("ctx-reply").onclick = () => {
            if (!_ctxTarget) return;
            setReply(_ctxTarget.msgId);
            closeCtxMenu();
        };
        document.getElementById("ctx-react").onclick = (e) => {
            e.stopPropagation();
            if (!_ctxTarget) return;
            const msgId = _ctxTarget.msgId;
            const menu = document.getElementById("ctx-menu");
            const rect = menu.getBoundingClientRect();
            closeCtxMenu();
            togglePicker(msgId, rect.left, rect.top);
        };
        document.getElementById("ctx-copy").onclick = () => {
            if (!_ctxTarget) return;
            const asset = parseRoomAttachment(_ctxTarget.content) || parseDmAttachment(_ctxTarget.content);
            navigator.clipboard.writeText(asset ? asset.name : _ctxTarget.content).catch(() => {});
            closeCtxMenu();
        };
        document.getElementById("ctx-edit").onclick = () => {
            if (!_ctxTarget) return;
            startEdit(_ctxTarget.msgId);
            closeCtxMenu();
        };
        document.getElementById("ctx-pin").onclick = () => {
            if (!_ctxTarget) return;
            pinMsg(_ctxTarget.msgId);
            closeCtxMenu();
        };
        document.getElementById("ctx-forward").onclick = () => {
            if (!_ctxTarget) return;
            const _id = _ctxTarget.msgId;
            closeCtxMenu();
            openForwardModal(_id);
        };
        document.getElementById("ctx-bookmark").onclick = () => {
            if (!_ctxTarget) return;
            savedMsgs.toggleBookmark(messageMap[_ctxTarget.msgId], activeView);
            closeCtxMenu();
        };
        document.getElementById("ctx-save-gif").onclick = () => {
            if (!_ctxTarget) return;
            _saveGifFromMsg(_ctxTarget.msgId);
            closeCtxMenu();
        };
        document.getElementById("ctx-meme").onclick = () => {
            if (!_ctxTarget) return;
            _memeFromMsg(_ctxTarget.msgId);
            closeCtxMenu();
        };
        document.getElementById("ctx-delete-me").onclick = () => {
            if (!_ctxTarget) return;
            const _delId = _ctxTarget.msgId;
            closeCtxMenu();
            deleteForMeLocal(_delId);
        };
        document.getElementById("ctx-delete").onclick = () => {
            if (!_ctxTarget) return;
            const _delId = _ctxTarget.msgId;
            closeCtxMenu();
            deleteMsg(_delId);
        };

        // Long-press for mobile (touch)
        let _longPressTimer = null;
        document.addEventListener("touchstart", e => {
            const msgEl = e.target.closest(".message");
            if (!msgEl) return;
            _longPressTimer = setTimeout(() => {
                const fakeEvt = { clientX: e.touches[0].clientX, clientY: e.touches[0].clientY,
                                  preventDefault: () => {}, stopPropagation: () => {} };
                openCtxMenu(fakeEvt, msgEl.dataset.messageId);
            }, 500);
        }, { passive: true });
        document.addEventListener("touchend", () => {
            clearTimeout(_longPressTimer);
            _longPressTimer = null;
        });

        // Sending update_last_read on thread open and scroll
        function _sendUpdateLastRead(threadId) {
            if (socket && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ cmd: "update_last_read", channel_id: threadId }));
            }
        }

        // --- Solid Pod OIDC integration ---

        // Sync contacts, pending invites, and thread lists from the pod.
        // Called non-blockingly after pod login so the UI isn't held up.
        async function syncFromPod() {
            try {
                // 1. Contacts — rehydrate gateway dm_clients + render sidebar
                const certs = await podReadContacts();
                if (certs.length && socket?.readyState === WebSocket.OPEN) {
                    socket.send(JSON.stringify({ cmd: 'restore_contacts', certs }));
                    const _podContacts = certs.map(c => {
                        // subject is a raw hex public key — convert to did:key for routing
                        let peerDid = c.peer_did || c.subject || '';
                        if (peerDid && !peerDid.startsWith('did:')) {
                            try {
                                const bytes = new Uint8Array(peerDid.match(/.{2}/g).map(b => parseInt(b, 16)));
                                peerDid = _pubBytesToDid(bytes);
                            } catch (_) { /* keep raw value */ }
                        }
                        return { certificate_id: c.certificate_id, peer_did: peerDid, display_name: c.display_name || null };
                    });
                    renderContacts(_podContacts);
                    _mergeContactsIntoDms(_podContacts);
                }

                // 2. Pending invites
                const invites = await podReadInvites();
                invites.forEach(inv => {
                    if (!inv?.invitation_id) return;
                    // Already off the gateway's list: answered on another device.
                    if (_gatewayPendingInvites && !_gatewayPendingInvites.has(inv.invitation_id)) {
                        podDeleteInvite(inv.invitation_id).catch(() => {});
                        return;
                    }
                    // Saved from the friend_request_received event (from_did,
                    // display_name); older copies hold the invite itself (issuer).
                    renderPendingInvite({
                        invitation_id: inv.invitation_id,
                        from_did: inv.from_did || inv.issuer?.did || inv.issuer?.public_key || '',
                        display_name: inv.display_name || inv.issuer?.display_name || '',
                        endpoint_hints: inv.endpoint_hints || [],
                    });
                });

                // 3. Room index — populate sidebar for any rooms not already loaded
                const roomIds = await podReadRoomIndex();
                for (const roomId of roomIds) {
                    if (!document.getElementById('room-' + roomId)) {
                        const meta = await podReadRoomMeta(roomId).catch(() => null);
                        if (meta?.room_id) addRoomToSidebar(meta.room_id, meta.name || roomId, meta.invite_url || '');
                    }
                }

                // 4. DM thread index — add any threads not already in sidebar
                const threadIds = await podReadDmIndex();
                for (const tid of threadIds) {
                    if (!localDmPeers[tid]) {
                        localDmPeers[tid] = { display_name: null, peer_webid: tid };
                        if (transport.mode === 'web' && isDmPeerWebId(tid)) _adoptWebProfileName(tid);
                    }
                }
                if (threadIds.length) {
                    renderDmSidebar();
                    // Web build: presence watches the restored contacts.
                    window.proxionWebPresence?.syncContacts();
                }
            } catch (err) {
                console.warn('[syncFromPod] error:', err);
            }
        }

        // D3: drain the durable offline queue of room pod writes, in send order,
        // when the pod is reachable again (login, reconnect, or the browser coming
        // back online). Each success clears that message's "not saved" note.
        async function _retainPodWrite(entry) {
            const retentionAccount = selfWebId, retentionSession = _webRoomSessionId();
            const retained = await podQueueAdd(entry);
            if (!retained && retentionAccount === selfWebId && retentionSession === _webRoomSessionId()) showToast(t('storage.queueFull'), 'error');
            return retained;
        }
        function flushPodQueue() {
            if (!solidSession.info.isLoggedIn) return;
            const replayActor = selfWebId, replaySession = _webRoomSessionId();
            const replayCurrent = () => solidSession.info.isLoggedIn && selfWebId === replayActor && _webRoomSessionId() === replaySession;
            // Account-bind the replay: only this account's queued room writes are
            // flushed to its pod; entries queued by another account are dropped.
            // A joined room's write goes to its owner's Long Chat container.
            podQueueFlush(
                (entry) => (entry.container
                    ? podWriteChatMessageAt(_remoteRooms[entry.room_id]?.container || entry.container, entry.message_id, entry.msg)
                    : podWriteMessageJsonLd(entry.room_id, entry.message_id, entry.msg, true)),
                (id) => sendStatus.podSaved(id),
                selfWebId,
                { current: replayCurrent, canWrite: entry => replayCurrent() && _podStorage.canWrite(entry.container || chatRootUrl(podStorageRoot(), entry.room_id)) }
            ).then(async ({ remaining, blocked = 0 }) => {
                const rows = await podQueueList();
                if (!replayCurrent()) return;
                if (remaining > blocked && rows.some(entry => _podStorage.canWrite(entry.container || chatRootUrl(podStorageRoot(), entry.room_id)))) _schedulePodQueueRetry();
            }).catch(() => {});
        }
        window.addEventListener('online', flushPodQueue);
        // A pod that fails with the network up (a 5xx, a brief outage) fires no
        // `online` event: retry the queued writes with backoff while any remain.
        let _podQueueTimer = null;
        let _podQueueDelay = 5000;
        async function _schedulePodQueueRetry() {
            if (_podQueueTimer) return;
            const rows = await podQueueList();
            if (_podQueueTimer || !rows.some(entry => _podStorage.canWrite(entry.container || chatRootUrl(podStorageRoot(), entry.room_id)))) return;
            _podQueueTimer = setTimeout(async () => {
                _podQueueTimer = null;
                if (!(await podQueueCount())) { _podQueueDelay = 5000; return; }
                _podQueueDelay = Math.min(_podQueueDelay * 2, 120000);
                flushPodQueue();
            }, _podQueueDelay);
        }
        // After a reload: show the "not sent" note on room messages still in the queue.
        async function _restorePodQueueNotes() {
            for (const entry of await podQueueList()) {
                if (!entry.from_webid || entry.from_webid === selfWebId) sendStatus.markPodUnsaved(entry.message_id);
            }
        }

        // B3: sign a room descriptor with this device's Ed25519 identity key so a
        // gateway can trust it before rehosting (B2). The signer did is the room's
        // cryptographic authority; the owner webid is descriptive. long_chat is
        // filled server-side after signing and is intentionally not covered.
        async function signRoomDescriptor(desc) {
            if (!_identityPrivKey || !clientDid) return desc;
            try {
                const sig = new Uint8Array(await crypto.subtle.sign(
                    'Ed25519', _identityPrivKey, descriptorSigningBytes(desc)));
                let s = '';
                for (const b of sig) s += String.fromCharCode(b);
                return { ...desc, 'px:signer': clientDid, 'px:sig': btoa(s) };
            } catch (_) {
                return desc;   // unsigned; the gateway will refuse to rehost it
            }
        }

        // B2: rehydrate rooms we OWN to a gateway that may have lost them (fresh
        // gateway, restart, re-home). Enumerate our rooms from the pod (type index
        // + descriptors) and ask the gateway to rehost each; it is idempotent, so a
        // room it already knows is a no-op. Client-driven, so the gateway never
        // needs credentials to read our pod.
        function rehostOwnedRooms() {
            if (!solidSession.info.isLoggedIn || !selfWebId) return;
            if (!socket || socket.readyState !== WebSocket.OPEN) return;
            podListOwnedRoomDescriptors(selfWebId).then((descs) => {
                for (const d of descs) {
                    if (d.closed) continue;
                    try { socket.send(JSON.stringify({ cmd: 'rehost_room', descriptor: d })); } catch (_) { /* ignore */ }
                }
            }).catch(() => {});
        }

        // Show our own name everywhere it appears: the header, the Settings name
        // field and the name + ID readout.
        function _showSelfName(name) {
            const u = document.getElementById('username');
            if (u) u.textContent = name;
            const f = document.getElementById('settings-display-name');
            if (f && document.activeElement !== f) f.value = name;
            _renderSettingsDid();
        }

        // A new pod account has no name yet: open the Settings name field once,
        // so it is not shown as the bare pod host. Saving goes through the usual
        // name autosave, which also writes the name to the pod profile.
        function _promptForName() {
            const btn = document.getElementById('settings-btn');
            if (!btn || document.getElementById('settings-modal')?.style.display === 'flex') return;
            btn.click();
            document.getElementById('settings-display-name')?.focus();
        }

        async function onPodLoggedIn(webId) {
            if (transport.mode === 'web') _invalidateWebRoomSession();
            // Browser build: the pod account is the identity, so state another
            // account left in this browser (its name, status, mutes) is dropped,
            // here and in what boot already read into memory.
            if (transport.mode === 'web' && adoptWebAccount(localStorage, webId)) {
                mutedThreads.clear();
                hiddenDms.clear();
                callCapablePins.clear();
                const _obName = document.getElementById('ob-name');
                if (_obName) _obName.value = '';
            }
            if (transport.mode === 'web' && selfWebId !== webId) {
                webRoomAccess?.stop();
                webRoomSync?.stop();
                for (const id of Object.keys(_remoteRooms)) delete _remoteRooms[id];
                for (const id of Object.keys(_webRoomCache)) delete _webRoomCache[id];
            }
            localStorage.setItem('proxion_pod_webid', webId);
            selfWebId = webId;
            setPodBanner(false);
            // Web build: no gateway pod_status event will arrive, so reflect the
            // pod as connected straight from the signed-in Solid session (dot,
            // panel, stored flag) and clear the gateway "Connecting…" state.
            if (transport.mode === 'web') setWebPodConnected(true, webId);
            await discoverStorageRoot();
            ensureProxionContainer().catch(() => {});
            // R62: hydrate opt-in synced settings + bookmarks from the pod
            hydratePodSyncedData().catch(() => {});
            // Restore display name from pod if missing from localStorage. A
            // first sign-in has no Proxion name yet, so take the name on the
            // Solid profile itself rather than show the WebID.
            const savedName = localStorage.getItem('proxion_display_name');
            // Exposed so the browser smokes can wait for the name to settle.
            window.proxionNameCheck = savedName ? Promise.resolve() : podReadProfile().then(async p => {
                const name = p?.['px:displayName'] || await podResolveWebIdName(webId);
                if (name) {
                    localStorage.setItem('proxion_display_name', name);
                    _showSelfName(name);
                    if (socket?.readyState === WebSocket.OPEN) {
                        socket.send(JSON.stringify({ cmd: 'set_identity', display_name: name }));
                    }
                } else if (transport.mode === 'web' && shouldPromptForName(localStorage, webId)) {
                    markNamePrompted(localStorage, webId);
                    _promptForName();
                }
            }).catch(() => {});
            const webidEl = document.getElementById('profile-webid');
            if (webidEl) webidEl.textContent = webId;
            const podWebidEl = document.getElementById('settings-pod-webid');
            if (podWebidEl) podWebidEl.textContent = webId; // S5: textContent not innerHTML
            const connDiv = document.getElementById('settings-pod-connected');
            const discDiv = document.getElementById('settings-pod-disconnected');
            if (connDiv) connDiv.style.display = 'block';
            if (discDiv) discDiv.style.display = 'none';
            // Advance onboarding if currently on the pod step
            const podStep = document.getElementById('ob-step-4');
            if (podStep && podStep.style.display !== 'none') obGoto(5);
            if (socket?.readyState === WebSocket.OPEN) {
                const displayName = localStorage.getItem('proxion_display_name') || '';
                socket.send(JSON.stringify({ cmd: 'register', webid: webId, display_name: displayName, dm_commit_v: 1 }));
            }
            // Non-blocking pod sync — contacts, invites, and thread indexes
            syncFromPod().catch(() => {});
            // D3: flush any room pod writes queued while offline / logged out.
            // Notes first, so a write the flush lands is not marked again after.
            _restorePodQueueNotes().catch(() => {}).then(() => flushPodQueue());
            if (_podHealth) _podHealth.markSignedIn();
            if (transport.mode === 'web' && window.proxionWebJoin) _webResume();
            // B2: rehydrate rooms we own to a gateway that may have lost them.
            rehostOwnedRooms();
            // R76: watch the Solid inbox so chat invitations arrive live.
            startSolidInboxWatch();
            // R77: also arrange closed-app push for inbox invitations.
            setupInboxPush();
            // R81 T: a one-time nudge so people find the interop + call features.
            try {
                if (!localStorage.getItem('proxion_tip_interop_shown')) {
                    localStorage.setItem('proxion_tip_interop_shown', '1');
                    setTimeout(() => showToast(t('tip.interop')), 2500);
                }
            } catch (_) { /* ignore */ }
        }

        // R78 (L1): tell the user, honestly, whether an invitation can reach them with
        // the app closed. Closed-app push needs the gateway to be publicly reachable; a
        // loopback/private origin means the pod's CSS can never POST it, so we say so
        // rather than silently no-op.
        function updatePushStatus() {
            const el = document.getElementById('settings-push-status');
            if (!el) return;
            const state = closedAppPushStatus();
            const key = transport.mode === 'web' ? 'push.foregroundOnly'
                : state === 'on' ? (push.isRegistered() ? 'push.bgOn' : 'push.bgPending')
                : state === 'in-app-only' ? 'push.bgInAppOnly' : 'push.bgOff';
            el.textContent = t(key);
        }

        // R77: subscribe our inbox to CSS's WebhookChannel2023 with sendTo pointing at
        // the gateway, so an invite dropped while the app is closed still notifies us.
        // Needs push enabled (permission granted) and the inbox to exist; the webhook
        // token is requested from the gateway and applied when its reply arrives.
        async function setupInboxPush() {
            if (_inboxWebhookSubscribed) return;
            try {
                const pushOn = desktopNotifEnabled && await push.enablePush();
                updatePushStatus();                        // reflect permission outcome honestly
                if (!pushOn) return;                       // no permission → no point subscribing
                const inbox = await solidChat.ensureInbox();
                if (!inbox) return;
                _inboxWebhookUrl = inbox;
                if (socket && socket.readyState === WebSocket.OPEN) {
                    socket.send(JSON.stringify({ cmd: 'get_inbox_webhook' }));
                    // R78 (L2): also let a behind-NAT gateway poll our inbox — grant it read.
                    if (!_gatewayInboxGranted) socket.send(JSON.stringify({ cmd: 'get_gateway_webid' }));
                }
            } catch (_) { /* best-effort */ }
        }

        function initPodSettingsPanel() {
            const webId = localStorage.getItem('proxion_pod_webid');
            const connDiv = document.getElementById('settings-pod-connected');
            const discDiv = document.getElementById('settings-pod-disconnected');
            const webidEl = document.getElementById('settings-pod-webid');
            if (webId) {
                if (connDiv) connDiv.style.display = 'block';
                if (discDiv) discDiv.style.display = 'none';
                if (webidEl) webidEl.textContent = webId; // S5: textContent not innerHTML
                updatePushStatus();   // R78: honest closed-app push status
            } else {
                if (connDiv) connDiv.style.display = 'none';
                if (discDiv) discDiv.style.display = 'block';
            }
        }

        // --- Event listener setup for removed inline handlers ---
        function setupEventListeners() {
            // Helper to safely get element and add listener
            function attachListener(selector, event, handler) {
                const el = document.querySelector(selector);
                if (el) {
                    el.addEventListener(event, handler);
                }
            }

            // Helper to safely attach to multiple elements
            function attachListenersToAll(selector, event, handler) {
                const els = document.querySelectorAll(selector);
                els.forEach(el => {
                    el.addEventListener(event, handler);
                });
            }

            // Emoji picker: all spans with data-emoji attribute
            attachListenersToAll('#emoji-picker [data-emoji]', 'click', function() {
                const emoji = this.getAttribute('data-emoji');
                addEmoji(emoji);
            });

            // Profile card: Send DM button
            attachListener('#profile-dm-btn', 'click', profileCardOpenDM);
            attachListener('#profile-add-friend-btn', 'click', profileCardAddFriend);
            attachListener('#browser-add-friend-btn', 'click', () => _openFriendDialog());
            attachListener('#contact-profile-add-friend-btn', 'click', () => {
                const webid = document.getElementById('contact-profile-dm-btn')?.dataset.webid;
                document.getElementById('contact-profile-panel').style.display = 'none';
                _openAddFriend(webid);
            });
            // R65: block/unblock the profile-card subject
            attachListener('#profile-block-btn', 'click', () => {
                const webid = profileState?.profileCardActive;
                if (!webid) return;
                blocks.toggle(webid);
                const btn = document.getElementById('profile-block-btn');
                if (btn) btn.textContent = blocks.isBlocked(webid) ? t('btn.unblock') : t('btn.block');
            });

            // Chat header: Menu toggle
            attachListener('#menu-toggle', 'click', toggleSidebar);

            // Chat header: Invite button
            attachListener('#invite-btn', 'click', copyRoomInvite);

            // Chat header: Pin panel button
            attachListener('#pin-panel-btn', 'click', showPinPanel);

            // Contact profile panel: Close button
            attachListener('#contact-profile-close', 'click', closeContactProfile);

            // Contact profile panel: Send DM button
            // (It used to fill the Add contact dialog, whose opener clears the
            // field, so "Send DM" showed an empty Add contact dialog.)
            attachListener('#contact-profile-dm-btn', 'click', () => {
                const webid = document.getElementById('contact-profile-dm-btn')?.dataset.webid;
                if (webid) {
                    closeContactProfile();
                    if (!_openDirectMessage(webid) && socket?.readyState === WebSocket.OPEN) {
                        socket.send(JSON.stringify({ cmd: "resolve_did", did: webid }));
                    }
                }
            });

            // Fix: remove/revoke a contact (revoke_contact had no UI).
            attachListener('#contact-profile-remove-btn', 'click', () => {
                const webid = document.getElementById('contact-profile-dm-btn')?.dataset.webid;
                _confirmRemoveContact(webid, closeContactProfile);
            });

            // Message feed: Scroll to bottom button
            attachListener('#scroll-bottom-btn', 'click', scrollToBottom);

            // Reply bar: Cancel reply
            attachListener('#cancel-reply-btn', 'click', cancelReply);

            // Room create modal: Cancel button
            attachListener('#room-create-cancel-btn', 'click', () => {
                document.getElementById('room-create-modal').style.display = 'none';
            });

            // Room create modal: Invite URL (click to copy)
            attachListener('#room-invite-url', 'click', copyRoomInviteFromModal);

            // Room invite modal: copy url/code + close
            attachListener('#invite-modal-copy-url', 'click', () => {
                const url = document.getElementById("invite-modal-url")?.textContent || "";
                _copyInviteText(url, document.getElementById("invite-modal-copy-url"));
            });
            attachListener('#invite-modal-copy-code', 'click', () => {
                const code = document.getElementById("invite-modal-code")?.textContent || "";
                _copyInviteText(code, document.getElementById("invite-modal-copy-code"));
            });
            attachListener('#invite-modal-close', 'click', () => {
                document.getElementById("room-invite-modal").style.display = "none";
            });
            attachListener('#invite-modal-renew', 'click', renewRoomInvite);

            // Room create modal: Done button
            attachListener('#room-create-done-btn', 'click', () => {
                document.getElementById('room-create-modal').style.display = 'none';
            });

            // Settings modal: Cancel button
            attachListener('#settings-cancel-btn', 'click', _closeSettings);

            // R91: Calls / connectivity — self-test and in-app relay config.
            attachListener('#calls-test-btn', 'click', async () => {
                const res = document.getElementById('calls-test-result');
                if (res) { res.style.display = ''; res.style.color = 'var(--text-secondary)'; res.textContent = t('conn.test.testing'); }
                let out;
                try { out = await voice.testConnectivity(); } catch (_) { out = null; }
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
                    voice.state._turnIceServer = null;   // re-resolve on next call
                    _applyFileRoute();
                    showToast(t('conn.relay.saved'));
                } catch (_) {}
            });
            attachListener('#calls-relay-clear', 'click', () => {
                showConfirm(t('confirm.removeRelay.body'), () => {
                    try { localStorage.removeItem('proxion_user_relay'); } catch (_) {}
                    ['calls-relay-url', 'calls-relay-user', 'calls-relay-pass'].forEach(id => {
                        const el = document.getElementById(id); if (el) el.value = '';
                    });
                    setFieldError(document.getElementById('calls-relay-url'), '');
                    voice.state._turnIceServer = null;
                    _applyFileRoute();
                    showToast(t('conn.relay.cleared'));
                }, null, { title: t('confirm.removeRelay.title'), confirmLabel: t('confirm.removeRelay.verb'), danger: true });
            });
            {
                const photoToggle = document.getElementById('settings-photo-metadata-toggle');
                if (photoToggle) photoToggle.checked = _photoMetadataStripping();
            }
            {
                const row = document.getElementById('settings-desktop-direct-row'), toggle = document.getElementById('settings-desktop-direct-toggle');
                if (row) row.hidden = transport.mode === 'web';
                if (toggle) toggle.checked = _desktopDirectEnabled();
            }
            attachListener('#settings-desktop-direct-toggle', 'change', (e) => {
                try { if (e.target.checked) localStorage.removeItem('proxion_desktop_direct_files'); else localStorage.setItem('proxion_desktop_direct_files', '0'); } catch { /* Session only. */ }
                _syncDesktopDirect();
                // Peers read file capabilities from the signer document: publish the change.
                crossMode?.republishIdentity?.().catch(() => {});
            });
            attachListener('#settings-photo-metadata-toggle', 'change', (e) => {
                try { if (e.target.checked) localStorage.removeItem('proxion_keep_photo_metadata'); else localStorage.setItem('proxion_keep_photo_metadata', '1'); } catch { /* Session only. */ }
            });
            // Self-deleting transfer metadata (Settings > Calls > Forget finished transfers).
            async function _forgetFinishedTransfers(maxAgeMs) {
                const service = _browserDirectFiles;
                if (!service?.forgetFinished || !service.ready()) return null;
                // Smokes pass a shorter age; the timers always use the setting.
                const age = Number.isSafeInteger(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : TRANSFER_RETENTION[loadTransferRetention()];
                const result = await service.forgetFinished({ maxAgeMs: age }).catch(() => null);
                _browserDirectPanel?.changed?.();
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
                _applyFileRoute();
            });
            _applyFileRoute();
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

            // Round 62: Voice recording button
            // Hold to record (release sends), or tap to start and tap again to send.
            attachListener('#voice-record-btn', 'mousedown', () => pressMic());
            attachListener('#voice-record-btn', 'mouseup', () => releaseMic());
            attachListener('#voice-record-btn', 'touchstart', e => { e.preventDefault(); pressMic(); }, {passive:false});
            attachListener('#voice-record-btn', 'touchend', () => releaseMic());
            // Keyboard: Space/Enter behave like the pointer (hold or tap).
            attachListener('#voice-record-btn', 'keydown', (e) => {
                if ((e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') && !e.repeat) {
                    e.preventDefault(); pressMic();
                }
            });
            attachListener('#voice-record-btn', 'keyup', (e) => {
                if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                    e.preventDefault(); releaseMic();
                }
            });
            attachListener('#voice-record-cancel', 'click', () => stopVoiceRecording(false));

            attachListener('#room-opt-mute', 'click', () => {
                const id = activeView?.id;
                if (!id) return;
                const muted = !mutedThreads.has(id);
                if (muted) muteThread(id); else unmuteThread(id);
                _sendServerMute(id, muted);
            });
            attachListener('#room-opt-block', 'click', () => {
                const peer = _dmViewPeer();
                if (peer) blocks.toggle(peer);
            });
            attachListener('#room-opt-remove-contact', 'click', () => {
                const peer = _dmViewPeer();
                if (peer) _confirmRemoveContact(peer);
            });

            // Round 65: Disappearing messages, set from the options menu
            attachListener('#room-opt-disappear', 'click', () => {
                const sel = document.getElementById('disappear-timer-select');
                if (sel) sel.value = String(currentDisappearMs || 0);
                document.getElementById('disappear-modal').style.display = 'flex';
            });
            attachListener('#room-opt-bans', 'click', () => {
                if (!activeView || !socket || socket.readyState !== WebSocket.OPEN) return;
                const list = document.getElementById('room-bans-list');
                if (list) list.innerHTML = inlineNotice(t('members.loading'), 'loading');
                document.getElementById('room-bans-panel').style.display = 'flex';
                socket.send(JSON.stringify({cmd: 'get_room_bans', room_id: activeView.id}));
            });
            attachListener('#room-opt-edit', 'click', () => {
                if (!activeView) return;
                document.getElementById('room-edit-name').value = activeView.name || '';
                document.getElementById('room-edit-topic').value = roomTopics.get(activeView.id) || '';
                const err = document.getElementById('room-edit-error');
                err.hidden = true; err.textContent = '';
                document.getElementById('room-edit-modal').style.display = 'flex';
                document.getElementById('room-edit-name').focus();
            });
            attachListener('#room-edit-form', 'submit', e => {
                e.preventDefault();
                if (!activeView || !socket || socket.readyState !== WebSocket.OPEN) return;
                const name = document.getElementById('room-edit-name').value.trim();
                const topic = document.getElementById('room-edit-topic').value.trim();
                const err = document.getElementById('room-edit-error');
                if (!name) {
                    err.textContent = t('error.invalid_room_name');
                    err.hidden = false;
                    document.getElementById('room-edit-name').focus();
                    return;
                }
                document.getElementById('room-edit-modal').style.display = 'none';
                if (name === activeView.name && topic === (roomTopics.get(activeView.id) || '')) return;
                socket.send(JSON.stringify({ cmd: 'update_room', room_id: activeView.id, name, topic }));
            });
            attachListener('#room-edit-cancel', 'click', () => {
                document.getElementById('room-edit-modal').style.display = 'none';
            });
            attachListener('#disappear-form', 'submit', e => {
                e.preventDefault();
                document.getElementById('disappear-modal').style.display = 'none';
                if (!activeView || !socket) return;
                const ms = parseInt(document.getElementById('disappear-timer-select').value, 10) || 0;
                if (ms === (currentDisappearMs || 0)) return;
                socket.send(JSON.stringify({cmd:'set_disappear_timer', room_id:activeView.id, ms}));
            });
            attachListener('#disappear-cancel', 'click', () => {
                document.getElementById('disappear-modal').style.display = 'none';
            });

            // Round 67: Screenshare button
            attachListener('#screenshare-btn', 'click', () => media.state.isSharing ? stopScreenShare() : startScreenShare());

            // Round 68: Forward modal close
            attachListener('#forward-modal-close', 'click', () => {
                _resetForwardPanel();
            });

            // Round 69: Schedule button and picker
            attachListener('#schedule-btn', 'click', () => {
                if (!_scheduleAllowed()) { showToast(_scheduleUnavailableText()); return; }
                openSchedulePicker();
            });
            attachListener('#schedule-confirm-btn', 'click', () => {
                const dt = document.getElementById('schedule-datetime-input').value;
                const content = document.getElementById('message-input').value.trim();
                if (!content) { showToast(t('schedule.needText')); return; }
                if (!dt) { showToast(t('schedule.needTime')); return; }
                if (!activeView || !socket) return;
                const when = new Date(dt);
                if (isNaN(when) || when.getTime() <= Date.now()) { showToast(t('schedule.needFuture')); return; }
                const sendAt = when.toISOString().replace('Z', '+00:00');
                if (!_scheduleAllowed()) { showToast(_scheduleUnavailableText()); return; }
                const _isDm = activeView.type === 'dm' || activeView.type === 'local_dm';
                scheduledComposer.submit({thread_id:activeView.id, content, send_at:sendAt, ...(_isDm ? { plaintext_ok: true } : {})});
            });
            attachListener('#schedule-cancel-btn', 'click', () => {
                document.getElementById('schedule-picker').style.display = 'none';
            });

            // Round 70: Webhook modal buttons
            attachListener('#webhook-created-close', 'click', () => {
                document.getElementById('webhook-created-modal').style.display = 'none';
            });
            attachListener('#copy-webhook-url-btn', 'click', () => {
                const url = document.getElementById('webhook-url-display').textContent;
                navigator.clipboard.writeText(url).then(() => showToast(t('webhook.urlCopied')));
            });
            attachListener('#integrations-btn', 'click', openIntegrationsPanel);

            // Round 63: Delete submenu buttons
            document.addEventListener('click', e => {
                const sub = document.getElementById('delete-submenu');
                if (sub && !sub.contains(e.target)) closeMenu(sub);
                if (e.target.id === 'delete-for-me-btn') {
                    // LOCAL-only removal (this device). Was wired to deleteMsg,
                    // which sends delete_local_message — a store-delete that
                    // broadcasts to ALL participants, i.e. it deleted for
                    // everyone. "Delete for me" must not touch the peer.
                    deleteForMeLocal(e.target.dataset.msgId);
                    closeMenu(sub);
                } else if (e.target.id === 'delete-for-everyone-btn') {
                    // Was: cmd 'delete_message' — a command the gateway has NO
                    // handler for, so it only cleared local DOM and never
                    // reached the store or the peer. Use the real delete path.
                    const mid = e.target.dataset.msgId;
                    if (mid && activeView) _deleteConfirmed({ ...activeView }, mid);
                    closeMenu(sub);
                }
            });

            // Shortcuts modal: Close button
            attachListener('#shortcut-close-btn', 'click', () => {
                document.getElementById('shortcut-modal').style.display = 'none';
            });

            // Onboarding: Step 1 - Get Started
            attachListener('#ob-start-btn', 'click', () => obGoto(2));
            attachListener('#ob-back-btn', 'click', obBack);

            // Onboarding: Step 2 - Continue
            attachListener('#ob-step2-btn', 'click', obStep2);

            // Onboarding: Step 4 - Create a Room
            attachListener('#ob-step5-create', 'click', obStep4Create);

            // Onboarding: Step 5 - Join with Code
            attachListener('#ob-step5-join', 'click', obStep4Join);
            attachListener('#ob-step5-skip', 'click', () => obGoto(6));

            // Onboarding: Step 6 - Finish (Open Proxion)
            attachListener('#ob-finish-btn', 'click', () => {
                finishOnboarding();
                // Auto-select the first room so the user lands in a channel, not a blank view
                setTimeout(() => {
                    const firstRoom = document.querySelector('#room-list li');
                    if (firstRoom) firstRoom.click();
                }, 100);
            });
            attachListener('#ob-copy-invite-btn', 'click', copyObInviteUrl);

            // Pin panel: Close button
            attachListener('#pin-panel-close', 'click', () => {
                closePinPanel();
            });

            // Chat header: Members toggle, Delete room, Leave room
            attachListener('#members-toggle', 'click', toggleMembersPanel);
            attachListener('#delete-room-btn', 'click', deleteRoom);
            attachListener('#leave-room-btn', 'click', leaveRoom);
            attachListener('#leave-voice-channel-btn', 'click', voice.leaveVoiceChannel);
            attachListener('#join-voice-btn', 'click', () => {
                if (activeView) voice.joinVoice(activeView.id);
            });
            attachListener('#voice-channel-mute-btn', 'click', () => {
                voice.state.isMuted = !voice.state.isMuted;
                // Toggle the local audio track on every peer connection in the channel
                for (const peerPc of Object.values(voice.state.peerConnections)) {
                    peerPc.getSenders().forEach(s => {
                        if (s.track && s.track.kind === "audio") s.track.enabled = !voice.state.isMuted;
                    });
                }
                const btn = document.getElementById("voice-channel-mute-btn");
                if (btn) {
                    btn.textContent = voice.state.isMuted ? t('btn.unmute') : t('btn.mute2');
                    btn.classList.toggle("btn--danger", voice.state.isMuted);
                    btn.classList.toggle("btn--slate", !voice.state.isMuted);
                    btn.setAttribute("aria-pressed", String(voice.state.isMuted));
                }
                voice._renderChannelPanel();   // your tile shows Muted
            });

            // Members panel close
            attachListener('#members-panel-close', 'click', toggleMembersPanel);

            // Username click reconnect
            attachListener('#username', 'click', forceReconnect);

            // Address copy
            attachListener('#my-address-short', 'click', copyMyAddress);
            attachListener('#copy-addr-btn', 'click', copyMyAddress);
            attachListener('#share-invite-btn', 'click', shareInviteLink);

            // R17.1: QR share panel buttons
            const _closeQrPanel = () => {
                document.getElementById('qr-share-panel').style.display = 'none';
            };
            attachListener('#qr-close-btn', 'click', _closeQrPanel);
            // The panel is a popover: Escape or a click outside it closes it.
            document.addEventListener('keydown', (e) => {
                const panel = document.getElementById('qr-share-panel');
                if (e.key === 'Escape' && panel && panel.style.display !== 'none') _closeQrPanel();
            });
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
                    .then(() => showToast(t('onboarding.inviteCopied')))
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
                                .then(() => showToast(t('onboarding.inviteCopied')))
                                .catch(() => showCopyModal(link));
                        }
                    });
                });
            }
            attachListener('#qr-copy-short-btn', 'click', () => {
                const link = window.proxionShortInviteUrl || window.proxionInviteLink || '';
                if (!link) return;
                navigator.clipboard.writeText(link)
                    .then(() => showToast(t('invite.shortLinkCopied')))
                    .catch(() => showCopyModal(link));
            });
            // R97: open a public tunnel so a phone can reach this gateway over HTTPS.
            attachListener('#qr-connect-phone-btn', 'click', () => {
                const line = document.getElementById('tunnel-status-line');
                if (line) { line.style.display = 'block'; line.textContent = t('tunnel.starting'); }
                _tunnelRequestPending = true;
                socketSendOrQueue({ cmd: 'start_tunnel' });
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
                    const bitmap = await createImageBitmap(file);
                    const canvas = document.createElement('canvas');
                    canvas.width = bitmap.width;
                    canvas.height = bitmap.height;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(bitmap, 0, 0);
                    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                    const result = typeof jsQR !== 'undefined' ? jsQR(imgData.data, imgData.width, imgData.height) : null;
                    scanInput.value = '';
                    if (!result) {
                        if (errEl) { errEl.textContent = t('qr.notFound'); errEl.style.display = 'inline'; }
                        return;
                    }
                    if (errEl) errEl.style.display = 'none';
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
                pairing.startLinking();
            });
            attachListener('#device-link-approve', 'click', () => pairing.approve());
            attachListener('#device-link-deny', 'click', () => pairing.deny());
            // Close must release the gateway pairing session, not just hide the UI.
            attachListener('#device-link-close', 'click', () => pairing.deny());
            attachListener('#ob-link-device', 'click', (e) => {
                e.preventDefault();
                const ob = document.getElementById('onboarding-modal'); if (ob) ob.style.display = 'none';
                const m = document.getElementById('pair-device-modal'); if (m) m.style.display = 'flex';
                const inp = document.getElementById('pair-code-input'); if (inp) inp.focus();
            });
            attachListener('#pair-device-submit', 'click', () => {
                const inp = document.getElementById('pair-code-input');
                pairing.beginAsNewDevice((inp && inp.value.trim()) || '');
            });
            attachListener('#pair-device-cancel', 'click', () => {
                pairing.deny(); // release the gateway session if we already submitted
                const ob = document.getElementById('onboarding-modal'); if (ob) ob.style.display = 'flex';
            });
            // New device: scan the primary's pairing QR to fill the code field.
            const pairScan = document.getElementById('pair-scan-input');
            attachListener('#pair-scan-btn', 'click', () => pairScan?.click());
            if (pairScan) {
                pairScan.addEventListener('change', async (e) => {
                    const file = e.target.files[0]; if (!file) return;
                    const bitmap = await createImageBitmap(file);
                    const c = document.createElement('canvas'); c.width = bitmap.width; c.height = bitmap.height;
                    const cx = c.getContext('2d'); cx.drawImage(bitmap, 0, 0);
                    const img = cx.getImageData(0, 0, c.width, c.height);
                    const res = typeof jsQR !== 'undefined' ? jsQR(img.data, img.width, img.height) : null;
                    pairScan.value = '';
                    if (!res) return;
                    try {
                        const obj = JSON.parse(res.data);
                        const inp = document.getElementById('pair-code-input');
                        if (obj && obj.code && inp) inp.value = obj.code;
                    } catch (_) { /* not a pairing QR */ }
                });
            }

            // Pod connect banner
            attachListener('#pod-banner-text', 'click', openSettingsToPod);
            attachListener('#pod-banner-connect-btn', 'click', openSettingsToPod);
            attachListener('#pod-banner-dismiss-btn', 'click', (e) => {
                e.stopPropagation();
                setPodBanner(false);
                localStorage.setItem("proxion_pod_banner_dismissed", "1");
            });

            // Join-pending banner: let the user dismiss it manually (the owner
            // may never respond, and there is no formal deny message).
            attachListener('#join-pending-dismiss', 'click', () => {
                _clearJoinPendingBanner();
            });

            // Room invite URL click to copy
            attachListener('#room-invite-url', 'click', copyRoomInviteFromModal);
            attachListener('#room-invite-copy-btn', 'click', copyRoomInviteFromModal);

            // R32: Room bans panel
            attachListener('#room-bans-close', 'click', () => {
                document.getElementById('room-bans-panel').style.display = 'none';
            });

            // Onboarding: skip pod
            attachListener('#ob-skip-pod', 'click', (e) => { e.preventDefault(); obSkipPod(); });
            attachListener('#ob-finish-skip', 'click', finishOnboarding);

            // R16: provider card selection
            document.querySelectorAll('.ob-provider-card').forEach(btn => {
                btn.addEventListener('click', () => obSelectProvider(btn.dataset.css));
            });
            attachListener('#ob-pod-back-btn', 'click', () => {
                document.getElementById('ob-pod-providers').style.display = 'flex';
                document.getElementById('ob-pod-cred-form').style.display = 'none';
            });
            attachListener('#ob-pod-test-btn', 'click', obPodTestConnection);
            attachListener('#ob-pod-continue-btn', 'click', () => {
                // After the pod is set up, "Continue" signs in via browser OIDC so
                // the cross-app features actually work (redirects; wizard resumes at
                // the room step on return). obPodSignIn owns the resume flag.
                if (!document.getElementById('ob-pod-continue-btn').disabled) obPodSignIn();
            });
            attachListener('#ob-pod-pw-toggle', 'click', () => {
                const pw = document.getElementById('ob-pod-password');
                const btn = document.getElementById('ob-pod-pw-toggle');
                if (pw.type === 'password') { pw.type = 'text'; btn.textContent = t('btn.hide'); }
                else { pw.type = 'password'; btn.textContent = t('btn.show'); }
            });

            attachListener('#settings-copy-webid-btn', 'click', () => {
                const w = crossMode?.webId() || document.getElementById('settings-pod-webid')?.textContent?.trim();
                if (w) navigator.clipboard.writeText(w).then(() => showToast(t('common.copied'))).catch(() => {});
            });
            // Click your WebID to copy it, so you can share it and be messaged.
            attachListener('#settings-pod-webid', 'click', () => {
                const w = document.getElementById('settings-pod-webid')?.textContent?.trim();
                if (w) navigator.clipboard.writeText(w).then(() => showToast(t('common.copied'))).catch(() => {});
            });

            // Settings: OIDC sign-in buttons
            // An unreachable issuer rejects; say so instead of doing nothing.
            const _settingsLogin = (url) => Promise.resolve(solidLogin(url))
                .catch(() => showToast(t('web.signin.failed'), 'error'));
            attachListener('#settings-solid-solidcommunity', 'click', () => _settingsLogin('https://solidcommunity.net'));
            attachListener('#settings-solid-inrupt', 'click', () => _settingsLogin('https://inrupt.net'));
            attachListener('#settings-solid-custom-btn', 'click', () => {
                const url = (document.getElementById('settings-solid-custom-url')?.value || '').trim();
                if (!url.startsWith('https://')) { showToast(t('pod.urlMustHttps'), 'error'); return; }
                _settingsLogin(url);
            });
            // Disconnect from the CSS/Solid pod without touching the local identity key or
            // room/message history. The user's DID, display name, and all rooms are preserved.
            async function _signOutOfPod() {
                _pendingSendsUi.reset();
                _assetInventory?.reset(); _podCapacity?.reset();
                // Browser build: there is no gateway holding pod credentials. End
                // the Solid session, forget this account here, and reload to the
                // sign-in screen.
                if (transport.mode === 'web') {
                    _invalidateWebRoomSession();
                    try { await solidLogout(); } catch (_) {}
                    purgeWebAccount(localStorage);
                    window.location.reload();
                    return;
                }
                if (window.__TAURI__?.invoke) {
                    window.__TAURI__.invoke('clear_pod_credentials').catch(() => {});
                }
                // Tell the gateway to drop the pod credentials. Over a shared link
                // the HTTP endpoint answers 403 (it does not throw), so fall back to
                // the owner's WebSocket command and wait for pod_disconnected;
                // otherwise sign-out looked done while the gateway kept syncing.
                let _dropped = false;
                try { _dropped = (await fetch(gatewayUrl('/api/pod-disconnect'), { method: 'POST' })).ok; } catch (_) { /* offline */ }
                if (!_dropped && socket && socket.readyState === WebSocket.OPEN) {
                    _dropped = await new Promise((resolve) => {
                        _podDisconnectWaiter = resolve;
                        socket.send(JSON.stringify({ cmd: 'disconnect_pod' }));
                        setTimeout(() => resolve(false), 5000);
                    });
                    _podDisconnectWaiter = null;
                }
                if (!_dropped) {
                    showToast(t('pod.signOutFailed'), 'error');
                    return;
                }
                _boundBridgeWebId = null;
                try { localStorage.removeItem('proxion_bridge_actor::' + clientDid); } catch { /* private mode */ }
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
                _podKeys.forEach(k => localStorage.removeItem(k));
                window.location.reload();
            }

            // Full wipe: clears identity key, all data, and pod credentials.
            // Only used by "Reset Identity" — not by normal pod sign-out.
            async function _resetIdentity() {
                _nativeMedia.stop();
                _nativeEdits.stop();
                _nativeRefs.stop();
                if (window.__TAURI__?.invoke) {
                    window.__TAURI__.invoke('clear_pod_credentials').catch(() => {});
                }
                // Erase this account on the gateway too (its DMs, contacts, keys
                // and room memberships). A linked device only wipes itself. The
                // browser build has no gateway, so nothing would ever answer.
                const _hasGateway = transport.mode !== 'web';
                if (_hasGateway && socket && socket.readyState === WebSocket.OPEN) {
                    const _erased = await new Promise((resolve) => {
                        _accountDeleteWaiter = resolve;
                        socket.send(JSON.stringify({ cmd: 'delete_account', confirm: 'delete' }));
                        setTimeout(() => resolve(false), 8000);
                    });
                    _accountDeleteWaiter = null;
                    if (!_erased) console.warn('[Proxion] gateway did not confirm account deletion');
                }
                if (_hasGateway) {
                    try { await fetch(gatewayUrl('/api/pod-disconnect'), { method: 'POST' }); } catch (_) {}
                }
                _invalidateWebRoomSession();
                const accountNames = LOCAL_DATABASES.map(accountDbName);
                try { await solidLogout(); } catch (_) {}
                if (!await resetLocalData({ accountNames })) {
                    showToast(t('common.updateFailed'), 'error');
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
                if (!window.__TAURI__?.invoke) return;
                const cmd = e.target.checked ? 'plugin:autostart|enable' : 'plugin:autostart|disable';
                window.__TAURI__.invoke(cmd).catch(() => {});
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
            if (exportBtn) exportBtn.onclick = () => accountTransfer.exportData();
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
                showToast(t('import.importing'));
                importInput.value = '';
                await accountTransfer.importData(file);
            };

            initPodSettingsPanel();

            // R10.3.1: Read receipt toggle
            const receiptsToggle = document.getElementById('settings-receipts-toggle');
            if (receiptsToggle) {
                receiptsToggle.checked = localStorage.getItem("proxion_receipts_enabled") !== "0";
                receiptsToggle.onchange = () => {
                    const enabled = receiptsToggle.checked;
                    localStorage.setItem("proxion_receipts_enabled", enabled ? "1" : "0");
                    if (socket?.readyState === WebSocket.OPEN)
                        socket.send(JSON.stringify({cmd: "set_receipts_enabled", enabled}));
                    accountSync.pushPref("proxion_receipts_enabled");
                    pushSettingsToPod();   // R62
                };
            }

            // R10.3.2: Link preview toggle (default off)
            const previewsToggle = document.getElementById('settings-link-previews-toggle');
            if (previewsToggle) {
                previewsToggle.checked = localStorage.getItem("proxion_link_previews_enabled") === "1";
                previewsToggle.onchange = () => {
                    const enabled = previewsToggle.checked;
                    localStorage.setItem("proxion_link_previews_enabled", enabled ? "1" : "0");
                    if (socket?.readyState === WebSocket.OPEN)
                        socket.send(JSON.stringify({cmd: "set_link_previews_enabled", enabled}));
                    accountSync.pushPref("proxion_link_previews_enabled");
                    pushSettingsToPod();   // R62
                };
            }

            // R62: opt-in bookmarks + settings sync toggle (default OFF).
            const podSyncToggle = document.getElementById('settings-pod-sync-toggle');
            if (podSyncToggle) {
                podSyncToggle.checked = localStorage.getItem("proxion_pod_sync") === "1";
                podSyncToggle.onchange = () => {
                    const on = podSyncToggle.checked;
                    localStorage.setItem("proxion_pod_sync", on ? "1" : "0");
                    if (on) {
                        // Immediately reflect this device on the pod.
                        pushSettingsToPod();
                        pushAllSavedToPod().catch(() => {});
                        pushAllGifsToPod().catch(() => {});   // R63
                        podWriteMutes([...mutedThreads]).catch(() => {});   // R64
                        blocks.pushToPod();   // R65
                    }
                };
            }

            // R10.6.1: Deep link confirmation modal buttons
            document.getElementById('deeplink-confirm-cancel')?.addEventListener('click', () => {
                document.getElementById('deeplink-confirm-modal').style.display = 'none';
            });
            document.getElementById('deeplink-confirm-ok')?.addEventListener('click', () => {
                const modal = document.getElementById('deeplink-confirm-modal');
                const address = modal.dataset.pendingAddress || '';
                modal.style.display = 'none';
                const addModal = document.getElementById('add-peer-modal');
                const input = document.getElementById('add-peer-input');
                if (addModal && input && address) {
                    document.getElementById('add-peer-btn').click();
                    input.value = address;
                    addModal.style.display = 'flex';
                    input.focus();
                }
            });

            // Empty state quick-action buttons
            attachListener('#empty-create-room-btn', 'click', () => document.getElementById('create-room-btn').click());
            // The message feed's pre-selection state offers a first action so a brand
            // new user with no rooms or contacts is not left on a blank pane.
            attachListener('#feed-welcome-create-btn', 'click', () => document.getElementById('create-room-btn').click());
            attachListener('#feed-welcome-add-btn', 'click', () => document.getElementById('add-peer-btn').click());

            // R59D/R60C: spoiler reveal — text spans and media covers share the
            // one-way contract (click / Enter / Space; button semantics dropped
            // once revealed).
            const _revealSpoiler = (sp) => {
                sp.classList.add('revealed');
                sp.removeAttribute('role');
                sp.removeAttribute('tabindex');
                // The image button inside joins the tab order once uncovered.
                sp.querySelector('.msg-image-btn')?.removeAttribute('tabindex');
            };
            document.getElementById('message-feed')?.addEventListener('click', e => {
                const sp = e.target.closest('.spoiler:not(.revealed), .media-spoiler:not(.revealed)');
                if (sp) { e.preventDefault(); _revealSpoiler(sp); }
            });
            document.getElementById('message-feed')?.addEventListener('keydown', e => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                const sp = e.target.closest?.('.spoiler:not(.revealed), .media-spoiler:not(.revealed)');
                if (sp) { e.preventDefault(); _revealSpoiler(sp); }
            });

            // Event delegation: #messages — message action buttons
            document.getElementById('message-feed')?.addEventListener('click', e => {
                const el = e.target.closest('[data-msg-action]');
                if (!el) return;
                e.stopPropagation();
                const { msgAction, msgId, webid, name, replyId } = el.dataset;
                switch (msgAction) {
                    case 'edit':         startEdit(msgId); break;
                    case 'delete': {
                        const fromWebid = el.dataset.fromWebid || '';
                        const isSender = fromWebid === selfWebId;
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
                    case 'forward':      openForwardModal(msgId); break;
                    case 'react':        togglePicker(msgId, e.clientX, e.clientY); break;
                    case 'poll-vote':    votePoll(msgId, el.dataset.emoji); break;
                    case 'reply':        setReply(msgId); break;
                    case 'pin':          pinMsg(msgId); break;
                    case 'profile':
                        // The popover is the quick look; the side panel (contacts
                        // list) is where a contact is managed. Not both at once.
                        showProfileCard(webid, name, e.clientX, e.clientY);
                        break;
                    case 'scroll-reply': _jumpReply(replyId).catch(() => showToast(t('file.unavailable'))); break;
                    case 'bookmark':
                        savedMsgs.toggleBookmark(messageMap[msgId], activeView);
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
            document.getElementById('friend-request-list')?.addEventListener('click', e => messageRequests.handleClick(e));
            // Event delegation: #friend-request-list
            document.getElementById('friend-request-list')?.addEventListener('click', e => {
                const btn = e.target.closest('[data-fr-action]');
                if (!btn) return;
                const { frAction, invId } = btn.dataset;
                if (frAction === 'accept') acceptFriendRequest(invId, btn);
                else if (frAction === 'dismiss') {
                    document.getElementById(`fri-${invId}`)?.remove();
                    refreshFriendRequestsBadge();
                    // Remember the decision: the gateway stops listing it, the pod
                    // copy goes, and the sender's side stops showing it as pending.
                    if (socket?.readyState === WebSocket.OPEN)
                        socket.send(JSON.stringify({cmd: "decline_friend_request", invitation_id: invId}));
                    podDeleteInvite(invId).catch(() => {});
                }
            });

            // Event delegation: #sent-request-list (Cancel on a request we sent)
            document.getElementById('sent-request-list')?.addEventListener('click', e => {
                const btn = e.target.closest('[data-fr-action="withdraw"]');
                if (btn) withdrawFriendRequest(btn.dataset.invId, btn);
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
                const isOwner = !!(activeView && roomCreatorOf.has(activeView.id));
                if (!targetWebid || targetWebid === selfWebId || targetWebid === clientDid) return;
                // A pod room (the browser build's, or a desktop one shared with it)
                // has one moderation action: taking someone out of its ACL.
                const _podRoom = transport.mode === 'web' || !!crossRooms?.isPodRoom(activeView?.id);
                const canModerate = isOwner && (transport.supports('room-admin') || _podRoom);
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
                updateFriendAction(menu.querySelector('[data-member-add-friend]'), targetWebid);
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
                    showProfileCard(item.dataset.webid, item.dataset.name, x, y);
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
                    if (id === 'pin-panel') closePinPanel();
                    else panel.style.display = 'none';
                }
            });

            document.getElementById('member-context-menu')?.addEventListener('click', e => {
                const btn = e.target.closest('[data-role-action]');
                if (!btn) return;
                const menu = document.getElementById('member-context-menu');
                const targetWebid = menu?.dataset.targetWebid;
                if (!targetWebid || !activeView || !socket || btn.hidden || btn.disabled
                    || !roomCreatorOf.has(activeView.id)) { closeMenu(menu); return; }
                const action = btn.dataset.roleAction;
                const _rid = activeView.id;
                if (action === 'kick') {
                    kickMember(_rid, targetWebid);
                } else if (action === 'transfer') {
                    transferOwnership(_rid, targetWebid);
                    showToast(t('room.transferOffered'));
                } else if (action === 'ban') {
                    showConfirm(t('confirm.banMember'), () => {
                        socket.send(JSON.stringify({cmd: 'ban_member', room_id: _rid, webid: targetWebid, reason: ''}));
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
                        socket.send(JSON.stringify({
                            cmd: 'mute_member', room_id: _rid, webid: targetWebid,
                            ...(secs > 0 ? {duration_seconds: secs} : {}),
                        }));
                        showToast(t('members.muted'));
                    } // "mute-cancel" parses NaN → just close
                } else if (action === 'unmute') {
                    // The missing reverse of mute_member: "Mute until unmuted" was a
                    // UI dead-end without this.
                    socket.send(JSON.stringify({cmd: 'unmute_member', room_id: _rid, webid: targetWebid}));
                    showToast(t('members.unmuted'));
                } else {
                    socket.send(JSON.stringify({cmd: 'set_member_role', room_id: _rid, webid: targetWebid, role: action}));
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
                if (btn.dataset.pinAction === 'jump')  jumpToMsg(btn.dataset.msgId);
                if (btn.dataset.pinAction === 'unpin') unpinMsg(btn.dataset.msgId, btn.dataset.threadId);
            });

            // Event delegation: #mention-dropdown — mention selection
            document.getElementById('mention-dropdown')?.addEventListener('click', e => {
                const item = e.target.closest('[data-name]');
                if (item) _selectMention(item.dataset.name);
            });
        }

        // R17.4.3: handle proxion:// deep link URL
        function _handleDeepLinkUrl(url) {
            if (!url) return;
            try {
                const u = new URL(url);
                const from = u.searchParams.get('from');
                if (from) {
                    const address = decodeURIComponent(from);
                    // R10.6.1: show confirmation modal before opening Add Contact
                    const confirmModal = document.getElementById('deeplink-confirm-modal');
                    const addrEl = document.getElementById('deeplink-confirm-address');
                    if (confirmModal && addrEl) {
                        const truncated = address.length > 60 ? address.slice(0, 60) + '…' : address;
                        addrEl.textContent = truncated;
                        confirmModal.dataset.pendingAddress = address;
                        confirmModal.style.display = 'flex';
                    } else {
                        // Fallback if modal not in DOM
                        const modal = document.getElementById('add-peer-modal');
                        const input = document.getElementById('add-peer-input');
                        if (modal && input) { document.getElementById('add-peer-btn').click(); input.value = address; modal.style.display = 'flex'; input.focus(); }
                    }
                }
            } catch (_) {}
        }

        // R18.2.2: navigate to a thread from tray unread click
        // _navigateToThread: moved to view.js (createView).

        setupEventListeners();

        const notificationNavigation = createNotificationNavigation({
            getAccount: () => transport.mode === 'web'
                ? solidSession.info.isLoggedIn && selfWebId || null
                : socket?.readyState === WebSocket.OPEN && selfWebId || null,
            findConversation: _notificationConversation,
            openConversation: target => {
                _navigateToThread(target.id);
                return activeView?.id === target.id && activeView?.type === target.type;
            },
            review: () => { showToast(t('notification.review')); document.getElementById('room-approval-status')?.querySelector('button')?.focus(); },
            onUnavailable: reason => showToast(t(reason === 'account' ? 'notification.account' : 'notification.unavailable'), 'error'),
        });
        if (navigator.serviceWorker) {
            navigator.serviceWorker.addEventListener('message', event => {
                if (event.source !== navigator.serviceWorker.controller) return;
                if (event.data?.type === 'notification-navigation') notificationNavigation.receive(event.data.intent);
            });
        }
        window.addEventListener('pagehide', () => notificationNavigation.cancel());
        for (const event of ['logout', 'sessionExpired']) solidSession.events?.on(event, () => notificationNavigation.cancel());
        notificationNavigation.receive(consumeNotificationUrl(location, history));
        if (window.__TAURI__?.event?.listen) {
            window.__TAURI__.event.listen("gateway-crashed", () => {
                showToast(t('app.gatewayCrashed'), "error");
            });
            // The sidecar could not start, e.g. "port_in_use 8080".
            window.__TAURI__.event.listen("gateway-error", ({ payload }) => {
                const [kind, port] = String(payload || "").split(" ");
                showToast(kind === "port_in_use" && /^\d+$/.test(port || "")
                    ? t('app.gatewayPortBusy', { port }) : t('app.gatewayCrashed'), "error");
            });
            // R17.4.3: deep link from OS protocol handler (cold-start)
            window.__TAURI__.event.listen("deep-link-invoke", ({ payload }) => {
                _handleDeepLinkUrl(payload);
            });
            // R18.2.2: tray unread item click navigates to thread
            window.__TAURI__.event.listen("navigate-to-thread", ({ payload }) => {
                _navigateToThread(payload);
            });
            // R17.4.4: fallback — consume pending link in case event fired before listeners were ready
            window.__TAURI__.event.listen("gateway-ready", () => {
                window.__TAURI__.invoke('consume_pending_deep_link').then(url => {
                    if (url) _handleDeepLinkUrl(url);
                }).catch(() => {});
            });
        }
        // R18.2.3: first-autostart notification
        if (window.__TAURI__?.invoke) {
            window.__TAURI__.invoke('is_autostart_launch').then(isAutostart => {
                if (isAutostart && !localStorage.getItem('proxion_autostart_notified')) {
                    localStorage.setItem('proxion_autostart_notified', '1');
                    sendNotification(t('app.runningTitle'), t('app.runningBody'));
                }
            }).catch(() => {});
        }
        (async () => {
            // Wait here while another tab is the active one; nothing below
            // (pod sign-in, E2E init, the gateway socket) runs in a waiting tab.
            await tabLock.claim({
                onFollower: async () => {
                    // This tab is not connecting while it waits, so do not leave
                    // the "Connecting..." placeholder beside the notice.
                    const _u = document.getElementById('username');
                    if (_u) _u.textContent = localStorage.getItem('proxion_display_name') || '';
                    showTabNotice({ t, onUseHere: () => tabLock.takeover() });
                    const code = new URLSearchParams(window.location.search).get('join');
                    if (code && parseInvite(code) && await tabLock.forwardInvite(code) && !tabLock.isLeader()) {
                        _forwardedRoomInvite = code;
                        if (readPendingJoin(localStorage) === code) localStorage.removeItem(PENDING_JOIN_KEY);
                        const notice = document.getElementById('tab-notice-body');
                        if (notice) notice.textContent = t('tab.inviteForwarded');
                        const url = new URL(window.location.href); url.searchParams.delete('join');
                        history.replaceState(null, '', url.pathname + url.search + url.hash);
                    }
                },
            });
            if (_forwardedRoomInvite) {
                stashPendingJoin(localStorage, _forwardedRoomInvite);
                _forwardedRoomInvite = null;
            }
            hideTabNotice();
            const podWebId = await initSolidAuth();
            if (podWebId) await onPodLoggedIn(podWebId);
            else initPodSettingsPanel(); // re-sync now that auth state is known
            // Returning from the in-wizard "Sign in to your pod" OIDC redirect: the
            // page fully reloaded, so re-open onboarding at the room step to finish.
            if (podWebId && localStorage.getItem('proxion_ob_resume')) {
                const _step = parseInt(localStorage.getItem('proxion_ob_resume'), 10) || 5;
                localStorage.removeItem('proxion_ob_resume');
                if (!localStorage.getItem('proxion_wizard_done')) {
                    showOnboarding();
                    obGoto(_step);
                }
            }
            await generateOrLoadIdentity();
            // #4: hand pod.js the identity signer so Long Chat room messages we
            // write carry a sec:proofValue a reader can verify. Set in both modes;
            // without a key (fallback DID path) messages simply write unsigned.
            if (_identityPrivKey && clientDid) podSetLongChatSigner({ privKey: _identityPrivKey, signerDid: clientDid });
            // Keep a linked device's account identity; only fall back to the
            // device's own did when it is neither pod-backed nor account-linked.
            if (!podWebId) selfWebId = accountDid || clientDid;
            await initE2E().catch(() => {});

            // The safety-number bar and the Verify dialog show the same number and
            // set the same mark (isPeerVerified), so both refresh together.
            const _markVerified = (peerId) => {
                if (!peerId || !markPeerVerified(peerId)) return;
                _updateIdentityFingerprint(peerId);
                _updateE2EStatus(peerId);
                // In a DM every "unverified" shield in the feed is this contact's.
                document.querySelectorAll('#message-feed .msg-trust-icon').forEach(el => el.remove());
            };
            document.getElementById('fingerprint-verify-btn')?.addEventListener('click', () => {
                _markVerified(e2eStatus.state._fingerprintBarDid);
            });

            // R11.3.2: Logout all other devices button
            document.getElementById('settings-logout-all-btn')?.addEventListener('click', () => {
                showConfirm(t('confirm.logoutAll.body'), () => {
                    if (socket && socket.readyState === WebSocket.OPEN) {
                        socket.send(JSON.stringify({cmd: "logout_all_devices"}));
                    }
                }, null, { title: t('confirm.logoutAll.title'), confirmLabel: t('confirm.logoutAll.verb'), danger: true });
            });

            // E1: recovery-kit UX (generated code download / verify / restore,
            // settings + onboarding entry points) — moved to recovery.js.
            const recovery = createRecovery({ showToast, showPromptModal, showConfirm, enabled: () => transport.supports('recovery') });
            recovery.wireRecovery({ getSocket: () => socket });

            // Wire up E2E verify modal buttons
            document.getElementById('dm-e2e-verify-btn')?.addEventListener('click', () => {
                if (activeView?.peerWebid) _openVerifyModal(activeView.peerWebid);
            });
            // The badge is set when a DM opens; a peer key that arrives while it is
            // open (their first reply) must flip it to E2E without a reopen.
            onPeerPubChanged((peerId) => {
                if (activeView?.peerWebid === peerId) { _updateE2EStatus(peerId); _updateIdentityFingerprint(peerId); }
            });
            document.getElementById('e2e-modal-cancel')?.addEventListener('click', () => {
                document.getElementById('e2e-verify-modal').style.display = 'none';
            });
            document.getElementById('e2e-modal-verify')?.addEventListener('click', () => {
                _markVerified(document.getElementById('e2e-modal-current-peer')?.value);
                document.getElementById('e2e-verify-modal').style.display = 'none';
            });

            // R13.6: First-run backup nudge
            (function _checkBackupNudge() {
                if (!transport.supports('recovery')) return;
                const firstSeen = localStorage.getItem("proxion_first_seen");
                if (!firstSeen) localStorage.setItem("proxion_first_seen", Date.now().toString());
                function _showNudgeIfNeeded() {
                    const fs = parseInt(localStorage.getItem("proxion_first_seen") || "0", 10);
                    const downloaded = localStorage.getItem("proxion_backup_downloaded");
                    const dismissed = localStorage.getItem("proxion_backup_nudge_dismissed");
                    if (!downloaded && !dismissed && Date.now() - fs > 24 * 60 * 60 * 1000) {
                        const nudge = document.getElementById("backup-nudge");
                        if (nudge) nudge.classList.add("visible");
                    }
                }
                setTimeout(_showNudgeIfNeeded, 5000);
                document.getElementById("backup-nudge-action")?.addEventListener("click", () => {
                    document.getElementById("backup-nudge")?.classList.remove("visible");
                    document.getElementById("settings-btn")?.click();
                });
                document.getElementById("backup-nudge-dismiss")?.addEventListener("click", () => {
                    localStorage.setItem("proxion_backup_nudge_dismissed", "1");
                    document.getElementById("backup-nudge")?.classList.remove("visible");
                });
            })();

            // R37 + R92: in-app auto-update (Tauri desktop only; a no-op in the browser
            // and while the updater is inactive). The launch check shows a banner when an
            // update is ready; Settings > App > Check for updates runs the same check on
            // demand and reports "up to date" when there is nothing new.
            function _showUpdateBanner(info) {
                const updater = window.__TAURI__ && window.__TAURI__.updater;
                if (!updater || document.getElementById("update-banner")) return;
                const ver = (info && info.manifest && info.manifest.version) || "";
                const banner = document.createElement("div");
                banner.id = "update-banner";
                banner.className = "update-banner";
                banner.innerHTML = `<span class="update-banner__msg"></span>
                    <button id="update-install-btn" class="update-banner__install"></button>
                    <button id="update-dismiss-btn" class="update-banner__dismiss">&#x2715;</button>`;
                banner.querySelector("span").textContent = ver ? t('update.availableVersion', { version: ver }) : t('update.available');
                const installBtn = banner.querySelector("#update-install-btn");
                installBtn.textContent = t('update.install');
                const dismissBtn = banner.querySelector("#update-dismiss-btn");
                dismissBtn.setAttribute("aria-label", t('update.later'));
                document.body.prepend(banner);
                dismissBtn.onclick = () => banner.remove();
                installBtn.onclick = async () => {
                    installBtn.disabled = true; installBtn.textContent = t('update.updating');
                    // The running gateway locks its executable and would outlive the
                    // update, so stop it first; a failed update relaunches to restart it.
                    let _gwStopped = false;
                    try {
                        if (window.__TAURI__?.invoke) {
                            await window.__TAURI__.invoke('stop_gateway');
                            _gwStopped = true;
                        }
                        await updater.installUpdate();
                        if (window.__TAURI__.process && window.__TAURI__.process.relaunch) {
                            await window.__TAURI__.process.relaunch();
                        } else {
                            installBtn.textContent = t('update.restart');
                        }
                    } catch (e) {
                        if (_gwStopped && window.__TAURI__.process?.relaunch) {
                            showToast(t('common.updateFailed'));
                            await window.__TAURI__.process.relaunch();
                            return;
                        }
                        installBtn.disabled = false;
                        installBtn.textContent = t('update.retry');
                        showToast(t('common.updateFailed'));
                    }
                };
            }
            // deb/rpm installs update through the system package manager; the
            // desktop shell says so and the in-app updater stays out of the way.
            async function _selfUpdateSupported() {
                try { return (await window.__TAURI__.invoke('updates_supported')) !== false; }
                catch (_) { return true; }
            }
            async function _manualCheckForUpdates() {
                const updater = window.__TAURI__ && window.__TAURI__.updater;
                const res = document.getElementById("update-check-result");
                if (!updater || typeof updater.checkUpdate !== "function") return;
                if (!(await _selfUpdateSupported())) {
                    if (res) { res.style.display = ""; res.style.color = "var(--text-secondary)"; res.textContent = t('update.packageManaged'); }
                    return;
                }
                if (res) { res.style.display = ""; res.style.color = "var(--text-secondary)"; res.textContent = t('update.checking'); }
                let info;
                try { info = await updater.checkUpdate(); }
                catch (_) { if (res) { res.style.color = "var(--color-danger-soft)"; res.textContent = t('common.updateFailed'); } return; }
                if (info && info.shouldUpdate) {
                    if (res) { res.style.color = "var(--color-success-soft)"; res.textContent = t('update.available'); }
                    _showUpdateBanner(info);
                } else if (res) {
                    res.style.color = "var(--text-secondary)"; res.textContent = t('update.upToDate');
                }
            }
            document.getElementById("check-updates-btn")?.addEventListener("click", _manualCheckForUpdates);
            (function _checkForUpdatesOnLaunch() {
                const updater = window.__TAURI__ && window.__TAURI__.updater;
                if (!updater || typeof updater.checkUpdate !== "function") return;
                setTimeout(async () => {
                    if (!(await _selfUpdateSupported())) return;
                    let info;
                    try { info = await updater.checkUpdate(); } catch (_) { return; } // inactive / offline — stay quiet
                    if (info && info.shouldUpdate) _showUpdateBanner(info);
                }, 8000);
            })();

            // R13.7: Image lightbox
            // Shown and hidden through the inline display like every other
            // dialog, which is what the focus trap watches: a class toggle over
            // an inline display:none left it untrapped, with Tab walking the
            // page behind it and focus not returned to the image on close.
            const _closeLightbox = () => closeDialog(document.getElementById("lightbox"));
            document.getElementById("lightbox-close")?.addEventListener("click", _closeLightbox);
            document.getElementById("lightbox")?.addEventListener("click", (e) => {
                if (e.target === document.getElementById("lightbox")) _closeLightbox();
            });
            // Escape is handled by the generic topmost-dialog close (lightbox-close
            // carries data-modal-cancel).
            const _openLightbox = (img) => {
                const lb = document.getElementById("lightbox");
                const lbImg = document.getElementById("lightbox-img");
                if (lb && lbImg) { lbImg.src = img.src; lb.style.display = "flex"; }
            };
            // The preview is a <button> wrapping the image, so Enter/Space and
            // clicks all arrive here. A click that just revealed a media spoiler
            // (defaultPrevented by the reveal handler) does not also open it.
            document.addEventListener("click", (e) => {
                const btn = e.target.closest(".msg-image-btn");
                const img = btn && btn.querySelector(".msg-image-preview");
                if (img && !e.defaultPrevented) _openLightbox(img);
            });
            // Animated GIFs in the feed: play/pause control, paused under reduced motion.
            attachGifMotion(document.getElementById("message-feed"));

            // R13.11: Edit history popover (click on .edited-badge)
            document.addEventListener("click", (e) => {
                const badge = e.target.closest(".edited-badge");
                if (badge) {
                    e.stopPropagation();
                    document.querySelectorAll(".edit-history-popover").forEach(p => p.remove());
                    const msgId = badge.dataset.msgId;
                    if (!msgId) return;
                    const popover = document.createElement("div");
                    popover.className = "edit-history-popover";
                    popover.innerHTML = inlineNotice(t('common.loadingEllipsis'), "loading");
                    badge.appendChild(popover);
                    // DM history comes from this device's cache: the gateway holds
                    // an E2E DM's earlier versions only as ciphertext.
                    const _dmView = activeView && (activeView.type === 'dm' || activeView.type === 'local_dm');
                    (_dmView ? dmHistoryGetEdits(msgId)
                        : fetch(gatewayUrl(`/message-edits?message_id=${encodeURIComponent(msgId)}`)).then(r => r.json()))
                        .then(edits => {
                            if (!edits.length) { popover.innerHTML = inlineNotice(t('edit.noHistory')); return; }
                            popover.innerHTML = edits.map(ed =>
                                `<div class="edit-history-entry">
                                  <div class="edit-history-meta">${escHtml(new Date(ed.edited_at).toLocaleString(getLocale()))} · ${escHtml(ed.edited_by)}</div>
                                  <div>${escHtml(ed.prev_content)}</div>
                                </div>`
                            ).join("");
                        })
                        .catch(() => { popover.innerHTML = inlineNotice(t('edit.historyLoadFailed'), "error"); });
                    return;
                }
                // Close popover on outside click
                if (!e.target.closest(".edit-history-popover")) {
                    document.querySelectorAll(".edit-history-popover").forEach(p => p.remove());
                }
            });

            if (transport.mode === 'web') {
                // Gateway-less browser build: no WebSocket. If signed in to a pod,
                // install a PodSocket that backs the command protocol with pod.js,
                // then drive the app's post-auth init (which loads rooms). If not
                // signed in, show onboarding so the user can sign in with their pod.
                if (solidSession.info.isLoggedIn) {
                    // R103: gateway-free DM engine — drops encrypted envelopes into
                    // the peer's pod on send, and watches our own drop box to receive.
                    const webDm = createWebDm({
                        getGeneration: () => authContext().epoch,
                        pod: { podEnsureDmInbox, podDropDm, podReadDmDrops, podDeleteDmDrop, podDmDropExists },
                        e2e: { cachePeerPub, ratchetDecrypt, finishDmReceive, pendingDmReceives, hasSession: hasRatchetSession },
                        notify: { watchResource },
                        handleEvent: (ev) => _handleEventAsync(ev, true),
                        getSelfWebId: () => selfWebId,
                        getDisplayName: () => localStorage.getItem('proxion_display_name') || '',
                        getMyDeviceId: () => clientDid,
                        // Durable local persist before the pod drop is deleted, so a
                        // received DM is never lost if the write fails after decrypt.
                        persistMessage: (m) => dmHistorySave({ ...m, thread_id: m.thread_id }),
                        receipts: _dmReceipts,
                        // R107: sign our DM envelopes with this device's identity key,
                        // attaching the account cert (if linked) for multi-device auth.
                        signEnvelope: async (env) => {
                            if (!_identityPrivKey || !clientDid) return null;
                            const s = env && env.kind === 'fanout'
                                ? await signFanout(env, _identityPrivKey, clientDid, { pqSign: pqSignBytes })
                                : await signDm(env, _identityPrivKey, clientDid, { pqSign: pqSignBytes });
                            if (s && _delegationCert) s.cert = _delegationCert;
                            return s;
                        },
                        // R107: is this DM's envelope really signed by from_webid's
                        // owner? Verify the signature, then confirm the signer is one
                        // the sender published at their OWN pod (or a device certified
                        // by their published account). Only a verified envelope may
                        // start a ratchet session (webdm.js).
                        verifySender: createSenderVerifier({
                            verifyDmSig, verifyFanoutSig, verifyDeviceCert,
                            fetchSigner: (root) => podFetchPeerSigner(root),
                            verifyPqSig: (env, key) => verifyEnvelopePqSig(env, key, (pub, bytes, sig) => mldsaVerify(pub, bytes, sig, DM_SIGNATURE_CONTEXT)),
                            pqSigners: _pqSignerRecord,
                        }),
                        // A first-contact drop we could not verify: show that it
                        // arrived, without its content, in the claimed sender's thread.
                        // A blocked sender's DMs are dropped unread.
                        isBlocked: (w) => blocks.isBlocked(w) || _webBlockStore.load().includes(w),
                        onUnverifiedDrop: (info) => {
                            _handleEventAsync({
                                type: 'message',
                                message_id: 'unverified-' + Math.random().toString(36).slice(2),
                                thread_id: info.from_webid, from_webid: info.from_webid,
                                content: t('dm.unverifiedNotOpened'),
                                timestamp: new Date().toISOString(),
                                source: 'local_dm', local: true, sender_verified: false,
                            }, true);
                        },
                    });
                    // R105: gateway-free call signaling over the pod call-inbox.
                    _browserDirectControls?.stop();
                    const directStore = createDirectFileStore();
                    // Large received files live in OPFS; drop ones no transfer record
                    // describes (in-use files are skipped by the worker).
                    const streamFilesReady = inPlaceStreamSupported();
                    if (streamFilesReady && tabLock.isLeader()) sweepOrphanStreamFiles({ knownTransferIds: () => directStore.streams.transferIds() }).catch(() => {});
                    const directContext = () => ({ ready: !!solidSession.info.isLoggedIn && !!clientDid && !accountDid && tabLock.isLeader(),
                        self: { webId: selfWebId, deviceId: clientDid }, pub: myX25519PubB64u(), epoch: authContext().epoch, historyEnabled: dmHistoryEnabled(), sendEnabled: _browserDmFileMode === 'direct' });
                    const directPeerAllowed = peer => !blocks.isBlocked(peer) && !_webBlockStore.load().includes(peer);
                    const resolveDirectPeer = async peer => {
                        const root = peerPodRootFromWebId(peer), signer = await podFetchPeerSigner(root, { fresh: true });
                        if (!signer) return { version: 0, reason: 'peer_unavailable' };
                        if (signer.direct_file_v !== 1 || !await fetchAndCachePeerPub(peer, root)) return { version: 0, reason: 'unsupported_peer' };
                        return { version: 1, resumeVersion: signer.direct_file_resume_v, availabilityVersion: signer.direct_file_availability_v, recoveryVersion: signer.direct_file_recovery_v, streamVersion: signer.direct_file_stream_v, pqVersion: signer.direct_file_pq_v,
                            principal: { webId: peer, deviceId: signer.signer }, pub: cachedPeerPub(peer) };
                    };
                    _browserDirectControls = createDirectFileDmTransport({
                        getContext: directContext, store: directStore, pqHandshake: () => transport.mode === 'web',
                        e2e: { ratchetEncrypt, finishDmSend, releaseDmSendHold, saveDmSendJob, listDmSendJobs, removeDmSendJob, hasPendingDmSend },
                        dropDm: (frame, options) => webDm.dropDm(frame, options),
                        isPeerAllowed: directPeerAllowed, resolvePeer: resolveDirectPeer,
                    });
                    webDm.setControlHandlers(_browserDirectControls);
                    if (_directFileProtocolEnabled && document.getElementById('direct-file-transfers')) {
                        _browserDirectFiles?.stop(); _browserDirectPanel?.destroy();
                        _browserDirectFiles = createDirectFiles({ getContext: directContext, store: directStore, transport: _browserDirectControls,
                            rtcConfiguration: _fileTransferIce().rtcConfiguration, allowRelay: _fileTransferIce().allowRelay,
                            streamStorage: streamFilesReady ? async () => ({ ...await streamStorageUsage(), persisted: await streamStoragePersistedNow() }) : null,
                            resolvePeer: resolveDirectPeer, isPeerAllowed: directPeerAllowed,
                            history: { get: dmHistoryGet, save: dmHistorySave, saveFile: dmHistorySaveFile, snapshot: dmHistoryDirectRestoreSnapshot, current: dmHistoryDirectRestoreCurrent, restoreFile: dmHistoryRestoreDirectFile },
                            onChange: () => _browserDirectPanel?.refresh(),
                            onMessage: message => _handleEventAsync({ ...message, _persistDm: false, _dmHistoryManaged: true }, true),
                            onOffer: offer => {
                                const peer = offer.from.webId;
                                if (!localDmPeers[peer]) { localDmPeers[peer] = { peer_webid: peer, display_name: null }; renderDmSidebar(); }
                                _podUpdateDmIndex(peer, true).catch(() => {});
                                if (activeView?.id !== peer && !mutedThreads.has(peer)) {
                                    unreadCounts[peer] = (unreadCounts[peer] || 0) + 1; updateSidebarBadge(peer);
                                    showToast(t('directFiles.newOffer', { name: resolvePeerName(peer) || dmFallbackName(peer) }));
                                }
                            },
                        });
                        _browserDirectPanel = createDirectFilePanel({ service: _browserDirectFiles,
                            getPeer: () => _isPodDmView(activeView) ? activeView.peerWebid || activeView.peerDid || activeView.id : null,
                            onError: _directFileError,
                            confirmRelease: item => new Promise(resolve => showConfirm(t(item.historySaved && !item.stream ? 'directFiles.releaseConfirm' : 'directFiles.releaseOnlyCopy', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                            confirmCheckpointDiscard: item => new Promise(resolve => showConfirm(t('directFiles.checkpointDiscardConfirm', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                            confirmRecovery: item => new Promise(resolve => showConfirm(t('directFiles.recoveryConfirm', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                            confirmRecoveryDiscard: item => new Promise(resolve => showConfirm(t('directFiles.recoveryDiscardConfirm', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                            confirmCompact: () => new Promise(resolve => showConfirm(t('directFiles.compactConfirm'), () => resolve(true), () => resolve(false))),
                            onForward: id => openForwardModal('stream:' + id),
                            onCompacted: result => showToast(t(result.archived ? 'directFiles.compacted' : 'directFiles.compactEmpty', { count: result.archived })),
                            openHistory: () => { document.getElementById('settings-btn')?.click(); _settingsNav.showSection('settings-sec-privacy'); document.getElementById('settings-dm-history-toggle')?.focus(); },
                        });
                        _browserDirectFiles.start().catch(() => {});
                        _browserDirectPanel.changed().catch(() => {});
                        window.proxionDirectFiles = _browserDirectFiles;
                    }
                    _resetDirectControls = () => { _browserRoomDirect?.stop(); _browserRoomDirect = null; _browserDirectFiles?.stop(); _browserDirectPanel?.reset(); _browserDirectControls?.stop(); };
                    _browserDirectControls.start().catch(() => {});
                    window.proxionDirectFileControls = _browserDirectControls;
                    // The browser build selects direct or paused outgoing admission.
                    // Protocol support remains active while new sends are paused.
                    _webCallSigners = createCallSigners({
                        fetchSigner: (webid) => podFetchPeerSigner(peerPodRootFromWebId(webid)),
                    });
                    // Every drop into a contact's call inbox is sealed to their X-Wing key.
                    const _sealedDrops = createSealedDrops({
                        peerXwing: async (webid) => {
                            if (!peerXwingPub(webid)) await fetchAndCachePeerPub(webid, peerPodRootFromWebId(webid)).catch(() => false);
                            return peerXwingPub(webid);
                        },
                        getSelfWebId: () => selfWebId,
                        open: openSealedDrop,
                    });
                    const _sealedDrop = _sealedDrops.sendDrop(podDropSignal);
                    const webCalls = createWebCalls({
                        pod: _sealedDrops.wrap({ podEnsureCallInbox, podDropSignal, podReadSignals, podDeleteSignal }),
                        notify: { watchResource },
                        handleEvent: (ev) => _handleEventAsync(ev, true),
                        getSelfWebId: () => selfWebId,
                        getDisplayName: () => localStorage.getItem('proxion_display_name') || '',
                        peerPodRoot: (webid) => peerPodRootFromWebId(webid),
                        isBlocked: (w) => blocks.isBlocked(w) || _webBlockStore.load().includes(w),
                        handleRoomSignal: signal => _browserRoomVoice?.receive(signal),
                        handleRoomFileControl: signal => _browserRoomDirect?.receivePeerDrop(signal),
                    });
                    _browserRoomDirect?.stop();
                    _browserRoomDirect = createBrowserRoomDirectRuntime({
                        rtcConfiguration: _fileTransferIce().rtcConfiguration, allowRelay: _fileTransferIce().allowRelay,
                        getSession: () => ({ ready: !!solidSession.info.isLoggedIn && !!clientDid && !accountDid && tabLock.isLeader(), id: _webRoomSessionId(), webId: selfWebId, root: podStorageRoot() }),
                        getSigner: () => ({ privKey: _identityPrivKey, signerDid: clientDid }),
                        lookupRoom: roomId => _remoteRooms[roomId] ? { roomId, ..._remoteRooms[roomId] } : roomCreatorOf.has(roomId) ? { roomId, owner: selfWebId, container: chatRootUrl(podStorageRoot(), roomId) } : null,
                        readRoster: room => _roomVoiceIo.readRoster(room),
                        fetchPeerSigner: (root, opts) => podFetchPeerSigner(root, opts),
                        writeChatMessage: async (containerUrl, content, ownerWebId, roomId) => {
                            const msgId = crypto.randomUUID(), timestamp = new Date().toISOString();
                            const senderName = localStorage.getItem('proxion_display_name') || '';
                            const saved = await podWriteChatMessageAtResult(containerUrl, msgId, {
                                content, timestamp, from_webid: selfWebId, from_display_name: senderName, room_owner: ownerWebId,
                            });
                            const message = (await podReadChatDayAt(containerUrl, timestamp, roomId || '', ownerWebId))
                                .find(candidate => candidate.message_id === msgId);
                            if (!saved?.ok && !message) return { ok: false };
                            const ok = Boolean(message?.sender_verified && message.from_webid === selfWebId && message.content === content);
                            if (ok && roomId && activeView?.id === roomId) {
                                renderMessage({ ...message, thread_id: roomId, local: true, own: true, from_webid: selfWebId });
                            }
                            return { ok, message };
                        },
                        sendDrop: _sealedDrop,
                        isBlocked: w => blocks.isBlocked(w) || _webBlockStore.load().includes(w),
                        getActiveRoomId: () => _isPodRoomView(activeView) ? activeView.id : null,
                        getMessage: id => messageMap[id] || null,
                        refreshMessage: id => rendering.refreshMessage(id),
                        onError: _directFileError,
                        streamCursors: directStore.streams,
                        confirmRemove: item => new Promise(resolve => showConfirm(t('directFiles.releaseOnlyCopy', { name: item.offer.file.name }), () => resolve(true), () => resolve(false))),
                        confirmShare: item => new Promise(resolve => showConfirm(t('directFiles.roomShareConfirm', { name: item.offer.file.name }), () => resolve(true), () => resolve(false),
                            { title: t('directFiles.roomShareCopy'), confirmLabel: t('directFiles.roomShareCopy') })),
                        onForward: id => openForwardModal('stream:' + id),
                    });
                    window.proxionRoomDirectFiles = _browserRoomDirect;
                    _browserRoomVoice?.stop();
                    _browserRoomVoice = createRoomVoice({
                        io: _roomVoiceIo, getSelfWebId: () => selfWebId, getSessionId: _webRoomSessionId,
                        getRoom: roomId => _remoteRooms[roomId] ? { roomId, ..._remoteRooms[roomId] }
                            : roomCreatorOf.has(roomId) ? { roomId, owner: selfWebId, container: chatRootUrl(podStorageRoot(), roomId) } : null,
                        sendDrop: _sealedDrop,
                        isBlocked: w => blocks.isBlocked(w) || _webBlockStore.load().includes(w),
                        onState: (roomId, peers) => voice.setVoiceChannelState(roomId, peers),
                        onPeerPresent: peer => voice.handleVoicePeerPresent({ peer_webid: peer }),
                        onPeerLeft: peer => voice.handleVoicePeerLeft({ peer_webid: peer }),
                        connectPeer: (...args) => voice.initWebRTCForPeer(...args),
                        answerPeer: event => voice.handleGroupVoiceAnswer(event),
                        icePeer: event => voice.handleGroupIceCandidate(event),
                        onEnded: reason => {
                            voice.leaveVoiceChannel();
                            showToast(reason === 'full' ? t('voice.roomFull') : reason === 'replaced' ? t('voice.roomReplaced') : t('voice.roomDisconnected'), 'error');
                        },
                    });
                    window.proxionRoomVoice = _browserRoomVoice;
                    // R106: gateway-free room join. Owner approves a join request
                    // (granting the joiner ACL on the room container); the joiner
                    // registers the room, which lives on the owner's pod.
                    const webJoin = createWebJoin({
                        pod: { podEnsureJoinInbox, podDropJoin, podReadJoins, podDeleteJoin, podWritePendingJoin },
                        notify: { watchResource },
                        getSelfWebId: () => selfWebId,
                        getSessionId: _webRoomSessionId,
                        onStatusChange: (rows, retry) => _showRoomApprovalStatus(rows, retry),
                        getDisplayName: () => localStorage.getItem('proxion_display_name') || '',
                        getSelfPodRoot: () => podStorageRoot(),
                        peerPodRoot: (webid) => peerPodRootFromWebId(webid),
                        onJoinRequest: (req, current) => _onWebJoinRequest(req, current),
                        onApproved: (appr, current) => _onWebJoinApproved(appr, current),
                        onDeclined: (msg, current) => _onWebJoinDeclined(msg, current),
                    });
                    // New room messages from others, for every room (owned and
                    // joined): each room's current Long Chat day file is watched.
                    webRoomAccess?.stop();
                    webRoomAccess = createRoomAccessMonitor({
                        fetch: (url, options) => solidSession.fetch(url, options),
                        getSession: () => ({ webId: selfWebId, root: podStorageRoot(),
                            ready: !!solidSession.info.isLoggedIn && (!_podHealth || _podHealth.state() === 'ok') }),
                        onRemoved: (roomId) => { _browserRoomDirect?.onRemoved(roomId); _webRemovedFromRoom(roomId); },
                    });
                    webRoomSync = createRoomSync({
                        readDay: (room, date) => podReadChatDayAt(room.container, date, room.roomId, room.owner),
                        dayUrl: (room, date) => dayFileAt(room.container, date),
                        watch: (url, onChange) => watchResource(url, onChange),
                        onNew: (roomId, msgs, info) => { _browserRoomDirect?.ingestMessages(roomId, msgs).catch(() => {}); _onRoomPodMessages(roomId, msgs, info); },
                        onChange: (roomId, msgs) => _onRoomPodChanges(roomId, msgs),
                    });
                    socket = createPodSocket({
                        getSelfWebId: () => selfWebId,
                        getSessionId: _webRoomSessionId,
                        handleEvent: (ev) => _handleEventAsync(ev, true),
                        pod: { podListOwnedRoomDescriptors, podRegisterRoomChat },
                        dm: webDm,
                        calls: webCalls,
                        roomVoice: _browserRoomVoice,
                        join: webJoin,
                        rooms: {
                            createOwned: (roomId, name, options) => _webCreateRoom(roomId, name, options),
                            listJoined: () => _listJoinedRooms(),
                            leave: (roomId) => _webLeaveRoom(roomId),
                            deleteOwned: (roomId) => _webDeleteRoom(roomId),
                            resumeDeletion: (roomId) => _finishWebRoomDeletion(roomId),
                            members: (roomId) => _webRoomMembers(roomId),
                            kick: (roomId, webid) => _webKickMember(roomId, webid),
                        },
                        makeRoomInvite: (roomId) => makeInvite(roomId, selfWebId, window.location.href, { webMode: true }),
                        searchRooms: (query) => searchLoadedRooms(query, [
                            ...Object.entries(_webRoomCache)
                                .filter(([id]) => document.getElementById('nav-' + id))
                                .map(([id, messages]) => ({ id, name: _threadNames[id] || id, messages })),
                            ...(activeView?.type === 'local_room'
                                ? [{ id: activeView.id, name: activeView.name || activeView.id, messages: allMessages }]
                                : []),
                        ]),
                        history: _webCachedHistory,
                        blockStore: _webBlockStore,
                    });
                    document.querySelector(".dot").className = "dot online";
                    // Notice a lapsed session, an unreachable pod and a lost
                    // network instead of sending into them (podhealth.js).
                    solidSession.fetch = _podStorage.wrap(solidSession.fetch.bind(solidSession));
                    _podHealth = createPodHealth({
                        session: solidSession,
                        ownOrigins: () => [podStorageRoot(), boundWebId()].filter(Boolean),
                        probeUrl: () => podStorageRoot(),
                        onChange: _showWebHealth,
                        onRecovered: _webResume,
                    });
                    _podHealth.start();
                    _podHealth.markSignedIn();
                    if (_podHealth.state() !== 'ok') _showWebHealth(_podHealth.state());
                    window.proxionPodHealth = _podHealth;   // for smokes
                    _handleEventAsync({ type: 'registered' });
                    _restoreUndeliveredDms().catch(() => {});
                    _restoreReauthDraft();
                    webDm.start().catch(() => {});   // ensure inbox + drain + subscribe
                    webCalls.start().catch(() => {}); // ensure call inbox + drain + subscribe
                    webJoin.start().catch(() => {});  // ensure join inbox + drain + subscribe
                    _restoreJoinPending().catch(() => {});   // a join still waiting on its owner
                    window.proxionWebRoomAccess = webRoomAccess;
                    window.proxionWebRooms = webRoomSync;   // for smokes
                    // R107: publish this device's DM signer identity so peers can
                    // verify our DMs really came from us.
                    _refreshDirectFileCapability = () => {
                        if (clientDid) podPublishSigner(clientDid, accountDid, { directFileVersion: _directFileProtocolEnabled && _browserDirectFiles?.available() && typeof indexedDB !== 'undefined' && e2eSupported && !accountDid ? 1 : 0,
                            directFileResumeVersion: 1, directFileAvailabilityVersion: 1, directFileRecoveryVersion: 1, directFileStreamVersion: 1, directFilePqVersion: 1,
                            pqSigner: myPqSignerPubB64u() }).catch(() => {});
                    };
                    _refreshDirectFileCapability();
                    _podDmEngine = webDm;
                    window.proxionWebDm = webDm;      // for smokes / power users
                    window.proxionWebCalls = webCalls;
                    window.proxionWebJoin = webJoin;
                    if (!_browserFriendsUi) _browserFriendsUi = createBrowserFriendsUi({
                        getController: () => _browserFriends, openMessage: _openDirectMessage,
                        resolveName: peer => localDmPeers[peer]?.display_name || dmFallbackName(peer), showToast,
                        confirmRemove: () => new Promise(resolve => showConfirm(t('friends.removeConfirm'), () => resolve(true), () => resolve(false),
                            { title: t('friends.remove'), confirmLabel: t('friends.remove'), danger: true })),
                    });
                    _browserFriends?.stop();
                    const friendIo = createFriendIo({ fetch: (url, options) => solidSession.fetch(url, options),
                        getSession: () => ({ webId: selfWebId, root: podStorageRoot(), id: _webRoomSessionId(), ready: !!solidSession.info.isLoggedIn }),
                        getSigner: () => ({ privKey: _identityPrivKey, signerDid: clientDid }),
                    });
                    _browserFriends = createWebFriends({ io: friendIo,
                        pod: { podEnsureFriendInbox, podDropFriend, podReadFriendDrops, podDeleteFriendDrop, podFetchPeerSigner }, watchResource,
                        isBlocked: peer => blocks.isBlocked(peer) || _webBlockStore.load().includes(peer),
                        onChange: snapshot => {
                            _browserFriendsUi.render(snapshot);
                            for (const row of snapshot.rows) if (friendshipState(row.mine, row.theirs) === 'friends' && !localDmPeers[row.peer]) {
                                localDmPeers[row.peer] = { peer_webid: row.peer, display_name: null };
                                window.proxionWebPresence?.subscribeContact(row.peer);
                                _adoptWebProfileName(row.peer);
                            }
                            renderDmSidebar();
                            if (profileState.profileCardActive) updateFriendAction(document.getElementById('profile-add-friend-btn'), profileState.profileCardActive);
                        },
                    });
                    window.proxionWebFriends = _browserFriends;
                    _browserFriends.start().catch(() => {});
                    const resumeJoins = () => {
                        if (document.visibilityState === 'visible' && solidSession.info.isLoggedIn) {
                            webJoin.resume().catch(() => {}); _browserFriends?.resume().catch(() => {});
                        }
                    };
                    window.addEventListener('focus', resumeJoins);
                    document.addEventListener('visibilitychange', resumeJoins);
                    // R104: gateway-free presence — publish a heartbeat and watch
                    // contacts' heartbeats, deriving online/away/offline from freshness.
                    window.proxionWebPresence?.stop();
                    const webPresence = createWebPresence({
                        getScope: () => JSON.stringify([authContext().epoch, selfWebId, clientDid]),
                        pod: { podWritePresence, podReadPresence, presenceUrlFor },
                        notify: { watchResource },
                        handleEvent: (ev) => _handleEventAsync(ev, true),
                        getContacts: () => Object.keys(localDmPeers || {}),
                        peerPodRoot: (webid) => peerPodRootFromWebId(webid),
                    });
                    webPresence.start();
                    for (const event of ['logout', 'sessionExpired']) solidSession.events?.on(event, () => webPresence.stop());
                    window.proxionWebPresence = webPresence;
                } else {
                    // Signed out in the browser build: show the pod sign-in, not the
                    // desktop onboarding wizard (its pod step needs the gateway).
                    // Reflect the disconnected session in the dot/panel and clear the
                    // gateway "Connecting…" placeholder while the sign-in prompt shows.
                    setWebPodConnected(false);
                    const _wsm = document.getElementById('web-signin-modal');
                    if (_wsm) {
                        _wsm.style.display = 'flex';
                        // If the user arrived via an invite link, frame the sign-in so
                        // they know why they are being asked to sign in / get a pod.
                        try {
                            const _inv = document.getElementById('web-signin-invite');
                            if (_inv) _inv.hidden = !parseInvite(window.location.href);
                        } catch (_) { /* ignore */ }
                        const _err = document.getElementById('web-signin-error');
                        // Back from the identity provider with an error, e.g. the
                        // user pressed Cancel on the consent page.
                        const _authErr = takeAuthError();
                        if (_authErr && _err) {
                            _err.textContent = _authErr.error === 'access_denied'
                                ? t('web.signin.cancelled') : t('web.signin.failed');
                        }
                        const _go = () => {
                            let url = (document.getElementById('web-signin-url').value || '').trim();
                            // "solidcommunity.net" means the https site.
                            if (url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'https://' + url;
                            if (!url.startsWith('https://')) { if (_err) _err.textContent = t('web.signin.badUrl'); return; }
                            if (_err) _err.textContent = '';
                            Promise.resolve(solidLogin(url)).catch(() => {
                                if (_err) _err.textContent = t('web.signin.failed');
                            });
                        };
                        // The sign-in body is a <form>: the button and Enter both submit it.
                        document.getElementById('web-signin-form').onsubmit = (e) => { e.preventDefault(); _go(); };
                    } else {
                        showOnboarding();
                    }
                }
                // Deterministic sign-in entry for the web build (used by power users
                // and the acceptance smoke): window.proxionWebLogin(issuer).
                window.proxionWebLogin = (issuer) => solidLogin(issuer);
            } else {
                // Gateway mode: open the WS.
                transport.connect();
                // Commands the tab we took over from had not sent yet.
                tabLock.onHandoff((payload) => sendOnce(payload));
            }
        })();
