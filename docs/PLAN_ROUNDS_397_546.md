# Rounds 397–546 — bounded MVP repair and verification

2026-11-29 (America/Detroit). User-authorized next 150 contracts. This master plan
and machine ledger replace root-plan proliferation. Historical plans/closeouts
remain unchanged. Contracts are distinct from the preceding 150. Every selected
contract already has passing baseline evidence; review and negative regressions
identify actual repairs, which are reported separately from existing behavior.

First priority: investigate the retained ACP blocked-DM empty-resource observation.
An unchanged passing recheck did not establish its cause. No destructive cleanup
of unreadable inbox items is authorized by this investigation.

Deployment, real-provider and physical-device checks remain deferred. Full frozen
frontend/backend and required browser acceptance follows product changes. Initial
failures, superseded candidates and unchanged rechecks must remain identifiable.

| Round | Domain | Contract |
| --- | --- | --- |
| 397 | Inbox delivery and blocked-sender cleanup | peerPodRootFromWebId derives the pod root from a CSS-style WebID |
| 398 | Inbox delivery and blocked-sender cleanup | createWebDm.dropDm drops an encrypted envelope to the recipient pod root |
| 399 | Inbox delivery and blocked-sender cleanup | createWebDm.dropFanout does not count an invalid recipient root as accepted |
| 400 | Inbox delivery and blocked-sender cleanup | createWebDm.dropFanout reports delivery when at least one recipient device got a copy |
| 401 | Inbox delivery and blocked-sender cleanup | createWebDm receive does NOT cache the peer pub when no verifier is available |
| 402 | Inbox delivery and blocked-sender cleanup | createWebDm receive start() ensures the inbox, drains, and subscribes |
| 403 | Inbox delivery and blocked-sender cleanup | createWebDm inbox concurrency and acknowledgement can retry a failed scan and a failed decrypt |
| 404 | Inbox delivery and blocked-sender cleanup | createWebDm inbox concurrency and acknowledgement a restart waits out the stopped listing and then reads the inbox anew |
| 405 | Inbox delivery and blocked-sender cleanup | createWebDm blocks drops a DM from a blocked WebID unread, without decrypting it |
| 406 | Inbox delivery and blocked-sender cleanup | silent watcher reconciliation coalesces repeated starts and retires its timer after an account change |
| 407 | Saved references and database lifecycle | snapshotFromMessage (pure) captures identity, context, and content |
| 408 | Saved references and database lifecycle | snapshotFromMessage (pure) summarizes attachments instead of storing bytes |
| 409 | Saved references and database lifecycle | toggleSaved saves then removes on second toggle |
| 410 | Saved references and database lifecycle | toggleSaved exports a sane cap |
| 411 | Saved references and database lifecycle | bookmarks follow message deletion and expiry a deleted message loses its bookmark, locally and on the pod |
| 412 | Saved references and database lifecycle | bookmarks follow message deletion and expiry expiry drops bookmarks of expired messages in that thread only |
| 413 | Saved references and database lifecycle | Saved account-bound transactions and reference UI does not return old-account snapshots when an IndexedDB read completes after a switch |
| 414 | Saved references and database lifecycle | Saved account-bound transactions and reference UI keeps imported references bounded and strips unrequested snapshot bytes |
| 415 | Saved references and database lifecycle | Saved failure recovery retries a database open after a transient failure |
| 416 | Saved references and database lifecycle | mirrors a committed bookmark change even when its panel closes during the transaction |
| 417 | Pins and panel recovery | pinMsg sends pin_message with a room: thread id |
| 418 | Pins and panel recovery | showPinPanel requests pins and opens the panel |
| 419 | Pins and panel recovery | renderPins shows an empty-state message when there are no pins |
| 420 | Pins and panel recovery | renderPins omits the author line when the message is not loaded |
| 421 | Pins and panel recovery | offline pins are queued, not dropped pin and unpin go to the queueing send without a socket |
| 422 | Pins and panel recovery | confirmed pod pin panel discards stale loads after closing or replacing the account session |
| 423 | Pins and panel recovery | native DM pin thread identity keeps unpin in the local_dm conversation |
| 424 | Pins and panel recovery | local native pins alongside ordinary pins refreshes ordinary gateway pins when an open mixed panel is explicitly shown again |
| 425 | Pins and panel recovery | pin failure admission and access reports a synchronous save failure without falling through to gateway commands |
| 426 | Pins and panel recovery | reports failed gateway pin admission without throwing from the menu handler |
| 427 | Message rendering and content safety | mergeOlderHistory (C3 federated pagination) prepends deduped older messages in chronological order and re-renders |
| 428 | Message rendering and content safety | undecryptable DMs the internal placeholder strings are replaced by the notice |
| 429 | Message rendering and content safety | scroll anchoring helpers keeps the anchored message in place after older history is prepended |
| 430 | Message rendering and content safety | hover action bar image attachments ignore missing or hostile dimensions |
| 431 | Message rendering and content safety | feed order: replies stay in timestamp order _renderThreaded keeps the given order and never nests |
| 432 | Message rendering and content safety | timestamps header shows clock time, not a relative "ago" string |
| 433 | Message rendering and content safety | "New messages" divider the scroll-to-bottom button counts arrivals as "N new messages" |
| 434 | Message rendering and content safety | scroll to top with the whole buffer rendered keeps a closed-room notice when clearing a paged feed triggers scrolling |
| 435 | Message rendering and content safety | structural message refresh refreshes a poll row without disturbing another editor: 📊 Revised? 1️⃣ A 2️⃣ B |
| 436 | Message rendering and content safety | reference focus during background history merge restores a focused older message outside the tail window after rerender |
| 437 | Typing and mention ownership | _renderMentionDropdown renders a row per match and reveals the dropdown |
| 438 | Typing and mention ownership | _selectMention splices the @name into the input at the mention start |
| 439 | Typing and mention ownership | handleTyping / updateTypingDisplay shows the typist when the event matches the active view |
| 440 | Typing and mention ownership | handleTyping / updateTypingDisplay drops the typists of the previous view after switching views |
| 441 | Typing and mention ownership | attach (outgoing typing) sends a throttled room "typing" command on input |
| 442 | Typing and mention ownership | attach (outgoing typing) does not send when there is no active view |
| 443 | Typing and mention ownership | typing text collapses three or more typists |
| 444 | Typing and mention ownership | typing text never shows the did:key: prefix for an unknown typist |
| 445 | Typing and mention ownership | typing lifecycle does not throttle the first input in a newly selected conversation |
| 446 | Typing and mention ownership | typing lifecycle treats a send race as best effort without blocking the next keystroke |
| 447 | Emoji composition and keyboard input | EMOJI_MAP names match the autocomplete trigger charset |
| 448 | Emoji composition and keyboard input | EMOJI_MAP has a useful size and the staples |
| 449 | Emoji composition and keyboard input | matchShortcodes prefix matches come before substring matches, alphabetical |
| 450 | Emoji composition and keyboard input | matchShortcodes respects the limit and empty query |
| 451 | Emoji composition and keyboard input | matchShortcodes is case-insensitive |
| 452 | Emoji composition and keyboard input | findShortcodeStart rejects short queries, mid-word colons, and non-trigger text |
| 453 | Emoji composition and keyboard input | applyShortcode replaces the trigger and positions the caret after emoji + space |
| 454 | Emoji composition and keyboard input | applyShortcode preserves text after the caret |
| 455 | Emoji composition and keyboard input | matchShortcodes with custom room emoji (R60A) custom names rank first and carry the image payload |
| 456 | Emoji composition and keyboard input | matchShortcodes with custom room emoji (R60A) null custom behaves exactly as before |
| 457 | Scheduled message acknowledgement | scheduled composer acknowledgement retains the draft while pending and clears it only after the matching acknowledgement |
| 458 | Scheduled message acknowledgement | scheduled composer acknowledgement retains the draft when send fails: offline |
| 459 | Scheduled message acknowledgement | scheduled composer acknowledgement retains the draft when send fails: throw |
| 460 | Scheduled message acknowledgement | scheduled composer acknowledgement handles an immediate acknowledgement without losing pending state or sending twice |
| 461 | Scheduled message acknowledgement | scheduled composer acknowledgement prevents duplicate submissions while waiting for an acknowledgement |
| 462 | Scheduled message acknowledgement | scheduled composer acknowledgement preserves edits made while waiting and ignores acknowledgements for another request |
| 463 | Scheduled message acknowledgement | scheduled composer acknowledgement never clears a different conversation even if it has identical draft text |
| 464 | Scheduled message acknowledgement | scheduled composer acknowledgement retains the draft and enables retry on a correlated gateway rejection |
| 465 | Scheduled message acknowledgement | scheduled composer acknowledgement keeps drafts on timeout and on a late acknowledgement after timeout |
| 466 | Scheduled message acknowledgement | ignores the old account acknowledgement and permits a new submission |
| 467 | Forwarding and destination ownership | scoped destination forwarding reads the actual source before selecting the destination and creates one independent copy |
| 468 | Forwarding and destination ownership | scoped destination forwarding refuses a stale account before reading or sending |
| 469 | Forwarding and destination ownership | scoped destination forwarding refuses a stale reconnect before reading or sending |
| 470 | Forwarding and destination ownership | scoped destination forwarding refuses a stale leaveAndReturn before reading or sending |
| 471 | Forwarding and destination ownership | scoped destination forwarding refuses a stale edit before reading or sending |
| 472 | Forwarding and destination ownership | scoped destination forwarding refuses a stale removeTarget before reading or sending |
| 473 | Forwarding and destination ownership | scoped destination forwarding refuses a stale retarget before reading or sending |
| 474 | Forwarding and destination ownership | scoped destination forwarding ignores late source bytes after account/view replacement and locks repeated activation |
| 475 | Forwarding and destination ownership | scoped destination forwarding retains a durably admitted copy after an interrupted delivery without offering another picker attempt |
| 476 | Forwarding and destination ownership | scoped destination forwarding cancels outstanding picker work and refuses invalid/missing sources |
| 477 | Blocks and muted conversations | block / unblock block adds to the set and sends the command |
| 478 | Blocks and muted conversations | block / unblock toggle flips state |
| 479 | Blocks and muted conversations | block / unblock fires onAfterChange on changes |
| 480 | Blocks and muted conversations | handleBlocksEvent (authoritative from gateway) ignores non-strings |
| 481 | Blocks and muted conversations | reconcileFromPod blocks pod entries not already blocked, keeps local-only blocks |
| 482 | Blocks and muted conversations | unavailable block transport keeps a block when unblock cannot be sent, then allows a retry |
| 483 | Blocks and muted conversations | unavailable block transport does not change state when a socket adapter explicitly rejects a send |
| 484 | Blocks and muted conversations | ignores malformed authoritative snapshots without clearing existing blocks |
| 485 | Blocks and muted conversations | unmuteThread removes the thread from the set and persists it |
| 486 | Blocks and muted conversations | mute storage failures updates the visible mute and remote callback even when storage is full |
| 487 | Encryption indicators and status banners | _updateE2EStatus shows the E2E badge for an encrypted peer |
| 488 | Encryption indicators and status banners | _updateE2EStatus says "unencrypted" when the user opted this keyless peer in to plaintext |
| 489 | Encryption indicators and status banners | _updateIdentityFingerprint marks the button done for a verified contact |
| 490 | Encryption indicators and status banners | _updateSettingsPodDot renders each pod state with its color + label |
| 491 | Encryption indicators and status banners | setWebPodConnected (gateway-free session-driven pod state) marks the pod connected from the session: flag, dot, WebID, banner hidden |
| 492 | Encryption indicators and status banners | _showNatWarning does nothing when already dismissed this session |
| 493 | Encryption indicators and status banners | _showNatWarning builds the banner on the shared warning class, not inline colors |
| 494 | Encryption indicators and status banners | banner slot priority un-suppresses a banner once the one above it goes away |
| 495 | Encryption indicators and status banners | connectivity warning request lifecycle coalesces concurrent requests into one banner |
| 496 | Encryption indicators and status banners | connectivity warning request lifecycle contains a synchronous fetch exception and provides fallback guidance |
| 497 | Dialog and edit ownership | showConfirm fills title, message and verb, and opens |
| 498 | Dialog and edit ownership | showConfirm a checkLabel gates the OK button until the box is ticked |
| 499 | Dialog and edit ownership | installDialogDismiss a drag from inside the panel that ends on the overlay does not |
| 500 | Dialog and edit ownership | shared dialog completion lifecycle does not repeat a destructive action through a captured handler after close |
| 501 | Dialog and edit ownership | confirmation cancellation handle lets its owner cancel without cancelling a later shared confirmation |
| 502 | Dialog and edit ownership | commitEdit refuses empty content |
| 503 | Dialog and edit ownership | multi-line inline editor Enter saves, Shift+Enter leaves the newline to the textarea |
| 504 | Dialog and edit ownership | multi-line inline editor shows Save and Cancel buttons that commit and cancel |
| 505 | Dialog and edit ownership | edit admission and ownership does not send a seal completed after socket replacement |
| 506 | Dialog and edit ownership | ignores an adapter save completed in a replacement account with identical view and message IDs |
| 507 | Pod session health and recovery | createPodHealth reports expired when the session ends (failed token refresh) |
| 508 | Pod session health and recovery | createPodHealth treats repeated 401s from our own pod as an expired session |
| 509 | Pod session health and recovery | createPodHealth a session that ended stays expired until signed in again |
| 510 | Pod session health and recovery | createPodHealth follows the browser offline and online events |
| 511 | Pod session health and recovery | generateRecoveryCode matches the XXXX-XXXX-XXXX-XXXX-XXXX format |
| 512 | Pod session health and recovery | generateRecoveryCode uses the whole alphabet over many draws (no biased truncation) |
| 513 | Pod session health and recovery | normalizeRecoveryCode rejects non-code input (wrong length or ambiguous chars) |
| 514 | Pod session health and recovery | recovery-kit modal openKitModal shows a fresh code with download disabled until confirmed |
| 515 | Pod session health and recovery | passphrase transport (never in the URL) sends the restore passphrase in a header, keeping dry_run in the query |
| 516 | Pod session health and recovery | importErrorKey never passes the server text through |
| 517 | Tab ownership and takeover | tab lock the first tab leads; a second waits behind the notice |
| 518 | Tab ownership and takeover | tab lock Use here: the leader stops, hands over unsent commands, then releases |
| 519 | Tab ownership and takeover | tab lock never two leaders at once across a takeover |
| 520 | Tab ownership and takeover | tab lock a crashed leader frees the lock; the waiting tab claims it when shown |
| 521 | Tab ownership and takeover | tab lock a hidden tab does not grab a free lock |
| 522 | Tab ownership and takeover | tab lock handoff is only accepted by the tab that asked for it |
| 523 | Tab ownership and takeover | tab lock without navigator.locks the tab runs on its own |
| 524 | Tab ownership and takeover | connection gated on the tab lock a waiting tab never opens a socket, even when something queues a send |
| 525 | Tab ownership and takeover | tab notice shows a dialog whose button takes over |
| 526 | Tab ownership and takeover | room invite handoff keeps takeover available if the active tab cannot accept the invite |
| 527 | Service worker and cached shell | service worker fetch handler bumps the cache name to v358 (evicts stale caches on upgrade) |
| 528 | Service worker and cached shell | service worker fetch handler bypasses a non-GET same-origin request |
| 529 | Service worker and cached shell | service worker fetch handler does not cache a same-origin non-static GET (unbounded growth guard) |
| 530 | Service worker and cached shell | service worker fetch handler never intercepts gateway API / websocket paths |
| 531 | Service worker and cached shell | service worker install installs from the network, not the HTTP cache (no stale main.js beside a new page) |
| 532 | Service worker and cached shell | service worker version consistency a page whose HTML is newer than the cache gets its scripts from the network |
| 533 | Service worker and cached shell | service worker version consistency only the fresh page bypasses the cache, not other open tabs |
| 534 | Service worker and cached shell | service worker responses serves cached assets marked for revalidation, keeping status and type |
| 535 | Service worker and cached shell | notification client selection selects the exact app entry under a subpath registration |
| 536 | Service worker and cached shell | service worker SHELL lists every script the page loads |
| 537 | Linked devices, pairing and gateway changes | mapDevices splits cameras and mics, ignoring other kinds |
| 538 | Linked devices, pairing and gateway changes | preferredDeviceId is empty for an empty list |
| 539 | Linked devices, pairing and gateway changes | mediaConstraints uses default camera when no id and video requested |
| 540 | Linked devices, pairing and gateway changes | gateway address change review reject sends the command for that contact |
| 541 | Linked devices, pairing and gateway changes | gateway address change review confirms the outcome |
| 542 | Linked devices, pairing and gateway changes | deferred gateway review ownership does not approve a different proposal that arrived during confirmation |
| 543 | Linked devices, pairing and gateway changes | deferred gateway review ownership contains a synchronous send failure |
| 544 | Linked devices, pairing and gateway changes | ignores malformed discovery snapshots without losing a valid proposal |
| 545 | Linked devices, pairing and gateway changes | _safetyCode matches the Python formula for known DIDs |
| 546 | Linked devices, pairing and gateway changes | pairing_approved on the new device stores the cert, marks the wizard done and closes it |

All 150 contracts are completed as existing behavior verified on `f35944c` (v358).
Eight repair areas are implemented. See the [closeout](ROUND_397_546_CLOSEOUT.md)
and [machine ledger](rounds/397-546.json) for evidence and deferred signoff.
