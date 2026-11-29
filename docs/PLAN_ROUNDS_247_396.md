# Rounds 247–396 — bounded MVP repair and verification programme

2026-11-29 (America/Detroit). User-authorized scope: 150 numbered contracts.
Each round reviews an observable existing behavior, repairs confirmed gaps and
verifies its evidence. A working behavior is reported as verified existing, not
invented implementation work. Changes and regression reproductions are tracked
separately; verification alone is not described as 150 new features.

Only this master plan and its machine ledger are kept; completed root plans
237–246 are removed to preserve the requested planning cleanup. Existing closeouts
and historical Git versions remain available. Deployment, physical devices and
real-provider signoff remain deferred.

## Frozen scope

| Round | Domain | Contract |
| --- | --- | --- |
| 247 | Pod URL trust boundaries | isPrivatePodHost flags loopback / private / link-local hosts |
| 248 | Pod URL trust boundaries | isPeerPodRootAllowed blocks a private peer when it is not our own pod origin |
| 249 | Pod URL trust boundaries | persisted storage root is bound per-WebID (no same-origin cache poisoning) drops delayed discovery after a switch (reject) |
| 250 | Pod URL trust boundaries | own-pod attachment acknowledgement never returns an attachment URI after HTTP 413 |
| 251 | Pod URL trust boundaries | own-pod attachment acknowledgement rejects empty or dot-only filenames before fetching |
| 252 | Pod URL trust boundaries | a legitimate public owner pod still joins podReadRoomDescriptorAt reaches fetch and parses the descriptor |
| 253 | Pod URL trust boundaries | own-pod file helpers reject an unsafe roomId/messageId (no fetch) podDeleteVoiceAudio is a no-op (no fetch) for an unsafe id |
| 254 | Pod URL trust boundaries | podListChatsForWebId gates and caps discovery (C2) skips a private-host container and never authenticates to it |
| 255 | Pod URL trust boundaries | foreign-profile discovery URLs are origin-gated and body-capped (F7/F8) rejects a cross-origin publicTypeIndex (SSRF) |
| 256 | Pod URL trust boundaries | identity trust anchors get a public-read ACL (D2 / D4) a peer-read of signer.json is not owner-gated (public GET succeeds) |
| 257 | Signed identities and delegation | dmsig round-trips: a signed envelope verifies |
| 258 | Signed identities and delegation | dmsig returns false for an unsigned or malformed envelope |
| 259 | Signed identities and delegation | dmsig new signed fields (e2e, reply_to_id, from_display_name) round-trips an envelope with the new fields |
| 260 | Signed identities and delegation | dmsig legacy-signature shim accepts a signature produced under the legacy 2-byte scheme |
| 261 | Signed identities and delegation | dmsig legacy-signature shim a current-scheme fanout copy carrying e2e still verifies, and e2e is bound |
| 262 | Signed identities and delegation | dmsig fanout rejects a tampered fanout ciphertext |
| 263 | Signed identities and delegation | verifyDeviceCert accepts a Python-issued cert before expiry |
| 264 | Signed identities and delegation | verifyDeviceCert round-trips a freshly issued cert |
| 265 | Signed identities and delegation | rejects non-integer certificate timestamp representation junk |
| 266 | Signed identities and delegation | rejects fractional signed timestamp coercion |
| 267 | Presence freshness and lifecycle | statusFromHeartbeat is offline with no doc or no heartbeat |
| 268 | Presence freshness and lifecycle | statusFromHeartbeat keeps the doc status for a fresh heartbeat |
| 269 | Presence freshness and lifecycle | statusFromHeartbeat honors an explicit offline doc even if fresh |
| 270 | Presence freshness and lifecycle | statusFromHeartbeat reports lastSeen as the heartbeat time |
| 271 | Presence freshness and lifecycle | statusFromHeartbeat falls back to the heartbeat when there is no server time |
| 272 | Presence freshness and lifecycle | createWebPresence subscribing a contact reads presence and emits presence_update |
| 273 | Presence freshness and lifecycle | createWebPresence does not subscribe the same contact twice |
| 274 | Presence freshness and lifecycle | createWebPresence start() beats online and syncs contacts |
| 275 | Presence freshness and lifecycle | createWebPresence stop() re-enables a subsequent start (not permanently disabled) |
| 276 | Presence freshness and lifecycle | createWebPresence caps the number of live subscriptions |
| 277 | Calls and connectivity | classifyConnection is good on a clean link |
| 278 | Calls and connectivity | classifyConnection is poor on high latency or heavy loss |
| 279 | Calls and connectivity | buildIceServers defaults to the reputable STUN set (with the default relay disabled) |
| 280 | Calls and connectivity | buildIceServers normalizes a long-term credential TURN server |
| 281 | Calls and connectivity | buildIceServers drops a TURN url with a bad scheme |
| 282 | Calls and connectivity | buildIceServers a user relay is added ALONGSIDE the default relay (both offered) |
| 283 | Calls and connectivity | candidateType is null for nothing recognizable |
| 284 | Calls and connectivity | classifyConnectivity names a user-facing i18n key for each verdict |
| 285 | Calls and connectivity | filters every raw ICE URL without mutating saved configuration |
| 286 | Calls and connectivity | a timed out probe cannot receive late candidate changes |
| 287 | Account preferences and theme | account sync (linked devices) a fresh linked device takes the account name, mutes and settings |
| 288 | Account preferences and theme | account sync (linked devices) applies live deltas: rename, mute, unmute, cleared pref |
| 289 | Account preferences and theme | account sync (linked devices) a setting changed here since the last sync is pushed, not reverted |
| 290 | Account preferences and theme | account sync persistence recovery continues applying mutes when all storage reads and writes are denied |
| 291 | Account preferences and theme | readThemePref defaults to system when nothing is stored |
| 292 | Account preferences and theme | writeThemePref stores dark and light, and clears the key for system |
| 293 | Account preferences and theme | applyTheme and effectiveTheme sets data-theme for dark and light, and removes it for system |
| 294 | Account preferences and theme | initThemePicker shows the stored choice and saves and applies a change |
| 295 | Account preferences and theme | theme-boot.js (pre-paint) does not throw when localStorage access is denied |
| 296 | Account preferences and theme | theme-color metas index.html has one meta per scheme, each matching that theme's --surface-0 |
| 297 | Room invitations and approvals | invite encoding round-trips a room id and owner WebID through a link |
| 298 | Room invitations and approvals | join session cancellation does not subscribe or start a retry timer after stop during inbox creation |
| 299 | Room invitations and approvals | createWebJoin requestJoin drops a join_request to the owner |
| 300 | Room invitations and approvals | createWebJoin does not publish a request when its marker write unconfirmed |
| 301 | Room invitations and approvals | createWebJoin drain keeps a request the owner could not consume yet (handler returns false) |
| 302 | Room invitations and approvals | createWebJoin start ensures the inbox, drains, and subscribes |
| 303 | Room invitations and approvals | persistent room request status retries failed inbox cleanup after reload without repeating an already handled decision |
| 304 | Room invitations and approvals | persistent room request status only clears an absent cached request after confirmed deletion (null) |
| 305 | Room invitations and approvals | persistent room request status matches approval cleanup to its owner rather than an unrelated requester field |
| 306 | Room invitations and approvals | offers Review while a request is waiting for an owner decision |
| 307 | Notification ownership and navigation | waits beyond the old ten-second window for actual account/sidebar readiness |
| 308 | Notification ownership and navigation | sends a bound invite without a thread to review, never to an invented conversation |
| 309 | Notification ownership and navigation | reports a refused destination instead of silently consuming it as success |
| 310 | Notification ownership and navigation | showToast appends a toast element with its message |
| 311 | Notification ownership and navigation | showToast uses a type class instead of inline colors |
| 312 | Notification ownership and navigation | showToast has a labelled close button that dismisses it |
| 313 | Notification ownership and navigation | showOsNotification does nothing without Notification support |
| 314 | Notification ownership and navigation | requestNotifPermission requests permission when default |
| 315 | Notification ownership and navigation | foreground notification lifecycle contains constructor failure on platforms that require service-worker notifications |
| 316 | Notification ownership and navigation | foreground notification lifecycle closes its AudioContext when the sound ends |
| 317 | Delivery feedback and durable sends | createSendStatus marks a message failed when it is not confirmed in time |
| 318 | Delivery feedback and durable sends | trackPodWrite (D2 write-through) treats a throwing write as a failure, no unhandled rejection |
| 319 | Delivery feedback and durable sends | refused sends (rate limit, error frames) fails after repeated refusals instead of retrying forever |
| 320 | Delivery feedback and durable sends | requires a manual gesture for legacy history-only resend review, including after reconnect |
| 321 | Delivery feedback and durable sends | durable encrypted text outbox commits intent before encryption and prepared frames before transmission |
| 322 | Delivery feedback and durable sends | durable encrypted text outbox does not retransmit a confirmed job if cleanup was interrupted |
| 323 | Delivery feedback and durable sends | safe pending-send controls serializes concurrent intent creation against the queue capacity |
| 324 | Delivery feedback and durable sends | independent sender mirror recovery migrates interrupted legacy confirmed jobs by retaining unproven mirrors |
| 325 | Delivery feedback and durable sends | native reply plans in the normal durable outbox seals the frozen typed body for primary and mirrors while persisting ordinary display text |
| 326 | Delivery feedback and durable sends | does not recreate pending text after peer acceptance or controller teardown |
| 327 | Media preparation and animation | needsDownscale small files never downscale |
| 328 | Media preparation and animation | inlineFileLimit (F25) rooms take 2 MB inline; DMs keep 512 KB and go chunked above it |
| 329 | Media preparation and animation | normalizeMediaDims / measureMedia keeps integer pairs in range and drops everything else |
| 330 | Media preparation and animation | bounds image metadata decoding and closes a bitmap that arrives too late |
| 331 | Media preparation and animation | bounds invalid resize dimension NaN |
| 332 | Media preparation and animation | bounds invalid resize dimension 0 |
| 333 | Media preparation and animation | isAnimatedImage treats every GIF as animated |
| 334 | Media preparation and animation | initialGifState starts paused only under prefers-reduced-motion |
| 335 | Media preparation and animation | freezeImage / playImage swaps to a canvas still and back |
| 336 | Media preparation and animation | hides motion after canvas failure and restores original visibility on Play |
| 337 | File inputs and transfer recovery | dragHasFiles accepts arrays and DOMStringList-style types |
| 338 | File inputs and transfer recovery | createDropZone allows the drop and asks for a copy on file drags |
| 339 | File inputs and transfer recovery | chunked file preparation context does not offer a file sealed after an account change |
| 340 | File inputs and transfer recovery | handleFileComplete integrity does NOT let out-of-range seqs satisfy the completeness check |
| 341 | File inputs and transfer recovery | receive-side resource bounds caps concurrent incoming transfers and rejects the overflow |
| 342 | File inputs and transfer recovery | accept/reject settle the send handshake handleFileReject aborts the send (no chunks sent) |
| 343 | File inputs and transfer recovery | receive side confirms and names the sender labels the file with the contact, not a slice of the gateway did |
| 344 | File inputs and transfer recovery | file history commit before receipt retains the assembled file on storage failure and acknowledges only a successful retry |
| 345 | File inputs and transfer recovery | outgoing lifecycle reset settles the complete wait and clears its timer |
| 346 | File inputs and transfer recovery | reset during incoming persistence suppresses the late receipt and render |
| 347 | Keyboard, focus and popup ownership | initialFocusTarget prefers a control marked data-autofocus over the first one |
| 348 | Keyboard, focus and popup ownership | closeTopmostDialog skips a cancel control inside a hidden section and uses the visible one |
| 349 | Keyboard, focus and popup ownership | syncBackgroundInert handles a dialog nested inside #app: its siblings go inert, its ancestors do not |
| 350 | Keyboard, focus and popup ownership | isVisible any display:none ancestor hides the control |
| 351 | Keyboard, focus and popup ownership | menuKeyAction ArrowDown/ArrowUp move and wrap |
| 352 | Keyboard, focus and popup ownership | clampMenuPosition pulls the menu back inside the right and bottom edges |
| 353 | Keyboard, focus and popup ownership | menu lifecycle edge cases skips a button inside a hidden or inert ancestor |
| 354 | Keyboard, focus and popup ownership | positionPopup opens above the composer input, aligned to its start edge |
| 355 | Keyboard, focus and popup ownership | matchShortcodes (tightened) matches word starts, not arbitrary infixes |
| 356 | Keyboard, focus and popup ownership | clears the previous active descendant when no current option is selected |
| 357 | Language selection and Ukrainian coverage | locale fetch URL requests the locale resolved against the module base, not root-absolute |
| 358 | Language selection and Ukrainian coverage | locale URL resolution semantics resolves at the domain root when served from / |
| 359 | Language selection and Ukrainian coverage | normalizes saved regional locale uk-UA |
| 360 | Language selection and Ukrainian coverage | falls back from the removed locale to browser preferences without fetching it |
| 361 | Language selection and Ukrainian coverage | uses Ukrainian voting plural for 1 |
| 362 | Language selection and Ukrainian coverage | uses Ukrainian voting plural for 5 |
| 363 | Language selection and Ukrainian coverage | uses Ukrainian voting plural for 21 |
| 364 | Language selection and Ukrainian coverage | uses Ukrainian voting plural for 25 |
| 365 | Language selection and Ukrainian coverage | does not reload or notify after a rejected language save |
| 366 | Language selection and Ukrainian coverage | does not reload when storage silently fails to retain the chosen language |
| 367 | Sharing addresses and contact profiles | updateMyAddressBar shows a truncated did + domain and reveals the bar |
| 368 | Sharing addresses and contact profiles | copyMyAddress swaps the button to a check icon and "Copied" name, then restores it |
| 369 | Sharing addresses and contact profiles | address lifecycle failures opens fallback copy when clipboard is unavailable |
| 370 | Sharing addresses and contact profiles | handlePresenceUpdate stores presence by webid |
| 371 | Sharing addresses and contact profiles | profileCardOpenDM opens a browser member DM through its WebID path without sending resolve_did |
| 372 | Sharing addresses and contact profiles | contact profile panel uses the name the caller shows and live presence, not the DID |
| 373 | Sharing addresses and contact profiles | contact profile panel offers removal only for an actual contact |
| 374 | Sharing addresses and contact profiles | Add friend entry points prevents adding a self identity and reflects that state |
| 375 | Sharing addresses and contact profiles | contact profile request ownership keeps the newest response for repeated opens of the same DID |
| 376 | Sharing addresses and contact profiles | contact profile request ownership uses presence received while the profile request was pending |
| 377 | Queue persistence and local history | does not return old-account queued plaintext after a delayed read |
| 378 | Queue persistence and local history | allows retry after a synchronous object-store failure |
| 379 | Queue persistence and local history | planEviction (pure) evicts the OLDEST beyond the cap, keeping the newest N |
| 380 | Queue persistence and local history | dmHistorySave enable switch no-ops when disabled |
| 381 | Queue persistence and local history | dmHistoryExportRecent / dmHistoryImport (pairing handoff) caps per thread and keeps the newest |
| 382 | Queue persistence and local history | dmHistoryExportRecent / dmHistoryImport (pairing handoff) round-trips through export -> clear -> import |
| 383 | Queue persistence and local history | dmHistoryClearAll wipes everything |
| 384 | Queue persistence and local history | delivery flag (undelivered sends survive a reload) retains outbox ownership and reports a committed confirmation flag change |
| 385 | Queue persistence and local history | delivery flag (undelivered sends survive a reload) an imported record arrives without the flag |
| 386 | Queue persistence and local history | pairing history import account boundary does not count a failed durable write as an imported record |
| 387 | Membership and permissions | owner membership across independent devices does not commit an old operation after the same account reconnects |
| 388 | Membership and permissions | owner membership across independent devices repairs a delayed old ACL after another device approves a different member |
| 389 | Membership and permissions | owner membership across independent devices retains a failed access update for retry and repairs a persisted member without another descriptor write |
| 390 | Membership and permissions | owner membership across independent devices refuses a blind descriptor mutation without a strong version (null) |
| 391 | Membership and permissions | owner membership across independent devices stops before writing if the account changes while signing |
| 392 | Membership and permissions | owner membership across independent devices never accepts membership/ownership edits for a different room or owner |
| 393 | Membership and permissions | durable room deletion recovers a failed descriptor step with a new owner client |
| 394 | Membership and permissions | durable room deletion recovers a failed unlist step with a new owner client |
| 395 | Membership and permissions | durable room deletion does not invoke an approval change on a closed room and repairs stale grants |
| 396 | Membership and permissions | durable room deletion stops cleanup completion if the account changes while unlisting |

## Execution evidence

Machine ledger: [247-396.json](rounds/247-396.json). All entries begin planned.
Each completed entry must link its final passing named assertion. Confirmed bugs
require before/after evidence and a recorded change. No completion is inferred
from a checkbox or a configured workflow. Full required acceptance follows all
product changes; previous candidate acceptance cannot certify a new revision.

## Completion

All 150 named contracts are completed as verified-existing on `0f0d2a3` (v357).
Ten separately documented repair areas were implemented. Full frontend/backend
and 41 required browser cases have passing evidence, including one unchanged ACP
DM recheck; its initial failure remains recorded. See the [closeout](ROUND_247_396_CLOSEOUT.md)
and [machine ledger](rounds/247-396.json) for exact evidence and deferred signoff.
