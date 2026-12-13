# Direct-file default rollout handoff

Updated: December 10, 2026. Start here when resuming.

## Objective, branch and publication

Make direct transfers the standard for new supported browser DMs, then migrate
room/native modes under independent contracts. Pods carry bounded metadata;
endpoint devices retain and transfer file bytes.

- Main and origin/main: `558f4ea`, baseline plus all requested specifications.
  The earlier 123 local commits were pushed from `35e4576` through `ba79207`.
- Work branch: `feature/browser-dm-direct-default`, published to origin.
- Last verified implementation: `28bddefc41420cc7c1489b6cd172a38de00d9a74`.
  Subsequent commits update this handoff, decisions, plan status and acceptance.
- New default is a branch candidate. It has not been merged/promoted to main or
  verified as deployed. Main's Pages workflow deploys only after successful CI
  for its exact current revision.
- No second permission request is required to push authorized progress. Preserve
  the review branch until rounds 548-550 complete the release contract. CI and
  deployment status must be checked separately from a successful push.

## Plans and progress

| Plan | Status | Next action |
| --- | --- | --- |
| [551](../PLAN_ROUND_551.md) | Active specification | Room and native direct-transfer migration architecture contract. |

Read [rollout decisions](DIRECT_FILE_ROLLOUT_DECISIONS.md) before implementation.
Rounds 547-550 and 552-563 were retired on December 7, 2026, and rounds 564
(room stream block-cursor resume), 565 (verified DM stream resume) 566
(in-place OPFS sink, real reload smoke) and 567 (round 549 findings) on
December 10, 2026, after their code,
unit tests, build verifier, CI/Pages gates, v4 2 TiB streaming engine, Solid room
WebRTC direct-transfer stack + browser runtime composition
(`room-direct-file-runtime.js`), independent Solid room composer mode routing
(`browserRoomFileMode` in `browser-dm-file-policy.mjs`), direct-GIF local-only
pod-sync guard (`gifs.js`), zero-pod-upload direct attachment forwarding across
Solid rooms and WebID DMs (`readSource`, `forwarding-adapters`), pod no-payload
write audit
(`pod-no-payload-audit.test.js`), explicit legacy pod-attachment re-share/cleanup
(`legacy-attachment-reshare.js`), cross-mode DM (`crossmode-direct-file.js`) and
cross-room (`crossroom-direct-file.js`) desktop adapters, mode-scoped native
custody policy, and gateway owner-only 64-bit stream sink + source + JS WebSocket
bridge were completed and verified in-sandbox (4,071 passing frontend tests
across 259 test files including shuffled seed 93714, 40/40 backend
stream/gateway/security/static tests, cold-path and ruff gates clean).
Browser smokes (`smoke:ci`, `pod-required`, `pod-acp`, `pod-session`) run in
this workspace with local Chromium and CSS (see Commands below); since round
566 they are part of each round's gates.

## Implemented contract

- Unset or `PROXION_DIRECT_FILES=1`: normal static builds select direct.
  Explicit `0`: pause creation of new outgoing offers. Other values fail before
  creating or overwriting output.
- Runtime unknown/absent/conflicting mode markers pause instead of selecting
  a legacy pod upload. A shared pure .mjs policy serves browser and Node builder.
- HTML mode is reconciled on rebuild. `build-info.json` exposes policy version 1,
  attachment mode, revision and asset hashes. Real builds strip fixture markers.
- Pause refuses Send/Forward/Send again before transfer-source admission and
  preserves protocol support, incoming offers, existing downloads, exact metadata
  retry, checkpoints and local save. It is not a global connection kill switch.
- History opt-out and unsupported cryptography still withdraw capability.
- Exactly three deliberate development fixtures retain legacy behavior:
  `smoke_web_dm.mjs` (old media/outbox), `smoke_cross_mode_dm.mjs`
  (browser/native compatibility), `smoke_direct_file_dm.mjs` (injected protocol
  owner). The harness labels them `legacy-fixture` and recomputes artifact hashes.
  Other signed-in journeys use the real default.
- Gateway executable .mjs MIME, service-worker module caching and offline test
  MIME support are implemented and tested.
- Shell cache is `proxion-shell-v451`. Database stays schema 6. Inline v1-v3
  tier stays 2 MiB; separately negotiated v4 streaming (`direct-file-stream.js`)
  supports up to 2 TiB on disk-backed sinks (`FileSystemFileHandle`, OPFS, or
  owner-gated `stream_sink_*` / `stream_source_*` gateway commands via
  `gateway-stream-bridge.js`). Solid room direct-transfer protocol,
  authorization, fair fanout scheduler, consent-gated `room-source-lease`
  failover, WebRTC controller, live Solid signaling adapter, UI panel and
  browser runtime live in `room-direct-file.js`, `room-direct-files.js`,
  `room-direct-file-io.js`, `room-direct-file-panel.js` and
  `room-direct-file-runtime.js`. Cross-mode DM, cross-room desktop, explicit
  legacy pod re-share/cleanup and custody rules live in
  `crossmode-direct-file.js`, `crossroom-direct-file.js`,
  `legacy-attachment-reshare.js` and `native-direct-file-policy.js`. Existing DM
  ratchet formats are unchanged.
- Room `> 2 MiB` downloads keep a schema-v6 stream cursor under the
  `proxion-room-direct-file-stream-v1` scope, bound to (self device, room,
  original offering device), so failover to an alternate source with the same
  root reuses it. DM v4 cursor keys are byte-identical to before. A request
  without an explicit `startBlock` resumes from the cursor, clipped to the
  prefix that re-verifies on disk against the stored block digests
  (`verifiedStreamPrefix`). Disk sinks commit progress at doubling intervals
  (64 MiB minimum, about one extra file copy in total) and on transport loss,
  a declined source, `stop` or replacement. Completion, cancellation,
  `room-revoke`, room closure and self removal drop the cursor. Browser
  writables lose uncommitted bytes on a hard reload, so a reload resumes from
  the last committed checkpoint, not the last verified block; sinks without
  `committed()` (native/gateway, which write through) trust the cursor. Senders
  still send the manifest on resume; a resumed recipient accepts it only if it
  matches the stored digests byte for byte.
- DM v4 resume uses the same shared helpers (`resumeStreamStart`,
  `createStreamCheckpointer`, `settleStreamSink` in `direct-file-stream.js`).
  Before round 565 an interrupted DM download aborted its writable, losing every
  block written in that session, while the cursor kept `nextBlock`; the resumed
  session then closed the file and sent `stream-complete` for a file whose
  prefix was zeros. A regression test reproduces that on the old code. Now
  interruption commits verified blocks, cancel/decline discards them, and
  `accept()` lowers both `startBlock` and the stored cursor to the verified
  on-disk prefix. A first session written to a save-picker handle resumes into
  the OPFS name and therefore restarts from block 0.
- The stream pump sends messages of at most 64 KiB
  (`DIRECT_STREAM_SEND_MESSAGE_BYTES`) whatever `maxMessageSize` the peer
  advertises. In real Chromium a stream of 256 KiB messages stalled after the
  first message, so no v4 stream had completed in a browser. Receivers still
  accept frames up to 256 KiB.
- Default OPFS stream targets write in place (`opfs-stream-sink.js`,
  `opfs-stream-worker.js`): a module worker holds one
  `FileSystemSyncAccessHandle` per partial file and flushes each verified block
  before the cursor advances, so a hard reload keeps every verified block and
  checkpoints are no-ops. Sync handles exist only in workers; if the worker
  cannot open the file, the writable path (with the commit-on-checkpoint caveat
  above) is used. Abort removes the partial file. Save-picker handles keep the
  writable path.
- A DM stream sender whose connection failed kept its old remote description,
  so it rejected the resumed session's answer as `unsupported`. Accept and
  resume now reset negotiation state even when no connection object remains.
- `smoke_stream_reload.mjs` (in the `ui` group) reloads a real Chromium
  recipient after 8 of 24 blocks, for a DM session and a room download. Both
  resume at block 8, the sender sends no lower block, and the OPFS file hashes
  to the offer root.

## Verified candidate evidence

See [candidate acceptance](acceptance/direct-file-default-candidate-2026-12-03.json)
for exact source/log hashes, artifact manifests and per-case results.

- Frontend: 4,011 passed, 70 optional skips, normal and shuffled seed 93714.
  Added 31 tests.
- Live gateway HTTP assets: seven passed, including one added .mjs MIME and ETag
  regression. Changed backend-file Ruff and whole-backend cold-name gate pass.
- All 37 required local browser cases pass in complete final group replays:
  UI 19, cross-gateway 8, three native tiers 1 each, pod-session 7.
- Actual unconfigured default UI passes files, real voice/GIF, forwarding,
  source loss, local-save failure, both endpoint reloads, missing-tail resume,
  explicit original-recipient recovery and metadata-only pod auditing.
- New pause journey checks no new offer/source, retained download, incoming
  acceptance, full-cache withholding, explicit cache removal and local-save
  retry, then restores direct mode without resetting local data.
- 390-pixel touch ACP full journey passes with 189 bounded signed/encrypted pod
  controls, no attachment payload resource writes and no application page errors.
- Additional complete browser/native legacy-media journey passes in both
  directions, including recorded voice, forwarding, exact retries and reload.
- Normal and paused real artifacts bind the implementation revision and verify
  every declared asset hash. Lint/i18n, contrast, spacing/type, inline-style/JS
  color checks, auth bundle, SDK policy, offline boot and whitespace checks pass.
- English/German/Spanish/French/Ukrainian and regenerated pseudo-locale retain
  key/parameter coverage. Eleven other drafts keep documented fallback warnings.

These are local candidate results, not public provider, physical-device or
separate-network acceptance. Baseline evidence remains
[recipient recovery](acceptance/direct-file-repair-2026-12-03.json).

## Failures retained and corrected

1. Initial forwarding unit fixture used the renamed prototype variable. Updated
   the actual source extraction dependencies and added paused Forward coverage.
2. Gateway/native UI initially could not import the .mjs module: the static map
   allowed .js only. Added executable MIME and live HTTP/ETag proof; complete
   gateway/native replay passes.
3. Offline fixture also lacked executable .mjs MIME. Added the fixture mapping,
   explicit offline import and service-worker cache-miss coverage; real offline
   boot and final full UI group pass.
4. New mode-reload UI inventory assertions took snapshots before account-owned
   card restoration. Both reloads now wait for successful restoration before
   comparing immutable inventories. Preserve the associated round 549 question.
5. Incoming paused-mode transfer met a cache with all ten slots full. It correctly
   retained its full checkpoint and withheld Saved/Delivered. The final test
   explicitly frees another completed copy and retries saving while still paused.

Raw files and their archive live under ignored `artifacts/direct-file-default/`.
The acceptance record preserves initial and pre-final failures and final replays.
Do not erase the failures, bypass capacity, weaken receipts or report them as
irrelevant timeouts.

## Round 549 findings (closed in round 567)

- "Recovery stopped" beside a delivered original: the reported mapping was
  already replaced in `73296ec` (stored `outcome` plus typed `repair-complete`
  evidence). Two remaining paths were reproduced and fixed. A reload after the
  requester committed the file but before its completion was sent left the row
  open and showed "interrupted" with a Stop button; the requester's own stored
  completion (pending or submitted) now proves restoration, Retry resends it
  after a reload, and a successful resend stores the `restored` outcome. Stop
  after a completed recovery set the phase to cancelled; it is now refused once
  restored or served. Remaining window: a reload between the file commit and
  the outbox persisting the completion control still reads as interrupted.
- DM opened before authenticated context readiness: the panel deferred the
  restore but nothing told it when the context became ready, so the view stayed
  empty until an unrelated change. `direct-files.js` now notifies once on the
  not-ready to ready transition (checked every second), which runs the deferred
  restore. A fake-timer test fails without the change.
- Caption and controls after exact source reselection: no defect. Storage
  already merged into the newest row (`dmhistory-direct-repair.test.js`); new
  rendering tests show the refreshed row replaces the unavailable card in place
  with the caption, a download link, an updated message map for forwarding and
  an audio player for voice notes.
- `smoke_direct_file_ui.mjs` ran axe while buttons were still fading out of
  their busy state (a 150 ms opacity transition), so `color-contrast` could
  measure a partly transparent enabled button. Round 567 made that likely in the
  recovery case (2 of 3 runs). The smoke now waits for the recovered row to be
  idle and for panel transitions to finish before each axe check; 3 of 3 runs
  pass.

## Ten-round batch (568-577)

The user asked for ten more rounds, committed locally and not pushed until all
ten are done. One line per finished round:

- 568, usable room stream downloads: a saved large room file can be downloaded
  from the room panel (it was stranded in OPFS); room Cancel stops only that
  transfer (it used to revoke the user from the whole room's downloads);
  completion markers survive reloads, so finished files show as saved and
  partial ones offer Resume; completed DM stream cursors no longer count toward
  the 16-cursor limit (a device that had received 16 large DM files could not
  start a 17th) and drop their block digests. (Round 571 removed a 64-marker
  cap added here: evicting a marker orphaned its saved file.)
- 569, room senders after a reload: a sender's own inline room offers are
  served again from the verified bytes already in its local message (they were
  refused as source_missing after any reload); large offers show "Locate
  original file", and only the original sender's exact bytes re-attach.
- 570, removing saved large files: received DM and room stream files (OPFS
  only, up to 2 TiB each) had no removal path at all. "Remove transfer copy"
  now deletes the OPFS file and its saved marker after the only-copy
  confirmation (the generic text wrongly promised a chat-history copy); the DM
  card then says the file is not on this device, and a room offer can be
  fetched again.
- 571, stream storage accounting: completion markers are no longer evicted;
  room downloads that cannot create a cursor are refused like DM ones; a
  once-per-session sweep removes `<uuid>-<name>` OPFS files that no cursor row
  (any account on the device) describes, and the worker only deletes a file
  after taking an exclusive handle, so files any tab is writing survive; the DM
  storage line reports large files on this device. Room completions from the
  unreleased rounds 564-567 had no marker and will be swept.
- 572, one storage path for DM large downloads: DM streams no longer open a
  save picker; they write in place to the OPFS name like rooms and the user
  saves a copy with Download. With the picker, a reload restarted at block 0,
  the resumed file landed in OPFS instead of the picked location, and
  Download/removal could not find it. A reloaded DM sender relocating its
  original large file is now covered by a test (it already worked).
- 573, native stream sinks: a closed gateway socket (any page reload) aborted
  its sinks and deleted their `.part` files while DM kept its cursor, so a
  resume wrote block N onward into a fresh sparse file that `finalize()`'s
  size check accepted. Disconnect now suspends (flush, fsync, keep the part);
  new owner-only `stream_sink_read` and `stream_sink_suspend` let the bridge
  sink offer `committed()` and `suspend()`, so native resume verifies its prefix
  like OPFS. Writes flush to the OS, and a failed write closes and removes its
  sink. Kept `.part` files stay in the downloads folder until resumed, aborted
  or finalized.

- 574, large-file storage in browsers: the app asks once for persistent
  storage before the first large download and warns when the browser refuses
  (best-effort storage can be cleared when the disk is low); a saved marker
  whose OPFS file is gone or the wrong size is dropped on restore and on Save,
  so DM cards and room rows stop offering a copy they cannot produce; running
  downloads reserve the bytes they still need, so two downloads can no longer
  both pass a free-space check only one fits; a file another tab is writing
  reports `stream_in_use` instead of failing through the writable fallback;
  saving a large copy streams through the save picker with progress.

- 575, native downloads and recovery: a finished native download takes a
  free name (`name (1).ext`) instead of replacing an existing file of the same
  name, and the directory is synced after the rename; `.part` files nobody
  resumed are removed after 14 days (`PROXION_STREAM_PART_MAX_AGE_DAYS`), never
  while a sink holds them; file-transfer log lines no longer carry file names
  or peer gateway addresses; a recovered DM file whose completion was lost to a
  reload is recognised from the restored file itself, the row closes as
  restored and the completion is sent while the grant is still live.

- 576, room copies and large-file forwarding: a member can share a saved
  room file ("Share my copy", off by default, per file, 30 minutes, ended by
  Stop sharing, leaving or room closure) after a confirmation that names what
  it reveals; nothing is announced. A stuck download can "Ask other members":
  one private `room-source-query` per member (at most every two minutes,
  never to blocked members), answered only by members sharing that exact
  offer with a lease addressed to the asker, after which the download moves
  to that member and keeps its verified prefix. Large DM and room files get a
  Forward button on their transfer row (they never become chat messages);
  forwarding re-offers the saved file under a new transfer.

- 577, batch close-out: a three-member browser case (`smoke_room_share.mjs`,
  in the `ui` group) shares a copy, fails over from an offline sender and
  forwards the copy; `smoke_stream_reload.mjs` takes a size knob and a Firefox
  recipient. A 512 MiB run resumed 504 MiB in 7.7 s with a 12.4 MiB recipient
  heap. The Firefox run found that awaiting `navigator.storage.persist()`
  stalled downloads behind Firefox's prompt; it is no longer awaited. Full
  `smoke:ci` (32) and `pod-session` (7) pass. Record:
  [streams acceptance](acceptance/direct-file-streams-2026-12-10.json).

## Post-quantum and safety rounds (578 onward)

- 578, post-quantum foundation: X-Wing hybrid KEM (ML-KEM-768 + X25519) in the
  browser (`pq-kem.js` over the pinned, provenance-checked `pq.bundle.js` from
  `@noble/post-quantum` 0.8.0) and the gateway (`pq_kem.py` on `cryptography`
  48+). Both reproduce the IETF X-Wing vectors and NIST ACVP ML-KEM-768 vectors
  (`web/test-vectors/pq-kem.json`) and agree with each other in a live test.
  Gateway TLS keeps OpenSSL's default groups (X25519MLKEM768 first from 3.5) via
  one `make_server_tls_context`; a real OpenSSL client limited to that group
  completes TLS 1.3. Older OpenSSL builds log that key exchange is classical.

- 579, post-quantum file channels: every direct transfer between devices that
  advertise `direct_file_pq_v: 1` (DM inline and streams, recipient recovery,
  rooms) runs through `pq-channel.js`: an X-Wing handshake inside the channel,
  then AES-256-GCM frames with per-direction keys and strict counters. A
  downloader refuses an unsealed channel from a device that advertised it, and
  that record is sticky (`pq-peers.js`), so suppressing a signer lookup cannot
  downgrade. Real Chromium runs the sealed room-share and reload smokes; the
  room downloader's answer path now survives a connection torn down mid-answer.
  A sealed 512 MiB Chromium run resumed 504 MiB in 7.6 s (7.7 s unsealed) with a
  10.6 MiB recipient heap; Firefox passes sealed. The first sealed 512 MiB attempt
  failed before any transfer: Chromium could not read the sender's 512 MiB
  in-memory test blob while hashing it (`NotReadableError`); the rerun passed.

- 580, post-quantum DM handshake: browser devices publish a static X-Wing key
  (`xwing_pub` next to the X25519 key; the seed is stored encrypted under the
  state key). Pod DM sessions, including direct-file controls, start with
  `kdfRk(0, dh || xwing_ss)`, the ciphertext rides as a signed `kem` field until
  the peer replies, and a pod-delivered first message without it is refused from
  a peer known to publish a key. The DM header shows `PQ` for such sessions.
  Gateway, native and per-device fanout DMs stay classical. The real signed-in
  UI smoke now asserts both post-quantum layers ran. Two failures in the first
  run, kept for the record: `smoke_direct_file_ui` cut chunks by patching the
  raw channel and lost one to the new handshake message (its instrumentation now
  reads plaintext frames, and every original index/byte assertion still holds);
  `native-reference-navigation` timed out once and passed on rerun. The new
  assertion also caught that direct-file controls used their own outbox without
  the handshake; fixed before commit.

- 581, post-quantum ratchet step: pod DM sessions advertise short-lived X-Wing
  keys (`pq_pub`), each new sending chain encapsulates to the peer's latest key
  (`pq_ct`, `pq_ref`) and mixes that secret into the root step; receivers rotate
  their key. Classical sessions upgrade after one exchange and later steps heal
  after compromise. Fields are signed when present; advertised keys are only
  learned from authenticated senders. The signed-in UI smoke asserts a ratchet
  step happened. In the `smoke:ci` run `smoke_media_context` timed out at its
  first step once and passed twice on rerun; pod-session passed 7 of 7.

- 582, log privacy: every gateway log record is rewritten when it is created
  (`log_privacy.py`, installed by `configure_logging`): URLs including WebIDs,
  `did:key` identifiers and non-loopback IP addresses become tags from a
  per-process HMAC key, in messages, exception text and the JSON formatter's
  structured fields, for our loggers and third-party ones. Room names were
  removed from two log lines. `PROXION_LOG_IDENTIFIERS=1` keeps identifiers for
  local debugging. The blocking audit found every DM and room path already
  enforcing blocks (entries, transport, room controls and authorization, live
  sessions); no change needed. Plan change (December 12): the stranger
  file-request inbox, per-sender offer limits and dangerous-file warnings are
  dropped; users of the platform are trusted.

- 583, file transfer route: Settings > Calls > File transfers offers direct
  only (default), direct then the user's own relay, or only the user's own relay
  (`file-route.js`). Relay-only uses `iceTransportPolicy: 'relay'` with no STUN,
  so the other device sees only the relay; the public call relay is never used
  for files. Without a saved relay, relay-only refuses to connect
  (`relay_required`) instead of falling back to a direct connection. DM, room and
  recovery sessions pick up changes for new connections (`setRoute`). The
  connection-failure text now points to the relay option.

- 584, photo metadata: `photo-metadata.js` removes EXIF, XMP, IPTC-style APP
  segments and comments from JPEG (keeping ICC colour profiles and writing back
  a non-default orientation alone), text/EXIF/time chunks from PNG, and EXIF/XMP
  chunks from WebP, without re-encoding. It runs before every composer send
  route (direct, room, gateway, native) and is a Privacy setting, on by default.
  HEIC/AVIF are left unchanged. `smoke_photo_metadata.mjs` (ui group) decodes
  stripped canvas-made JPEG, PNG and WebP in Chromium at the original size.

- 585, seized devices: "Reset local data" now also deletes Proxion's stream
  files from the origin private file system (it cleared IndexedDB and storage
  only, so every received large file and partial download survived a reset);
  other OPFS names on the origin are left alone. New stream files are named by
  transfer ID alone; `<id>-<name>` files are renamed in place where the browser
  supports `move()` and are still found where it does not. Also fixed (separate
  commit): room lease controls failed validation when the clock ticked between
  computing a lease's end and stamping it (`smoke_room_share` caught it once).

- 587, hybrid signatures: pod DM envelopes carry an ML-DSA-65 `pq_sig` next to
  Ed25519; devices publish `pq_signer` in their signer document, and a signer
  that has published one can never be accepted without a valid `pq_sig` again.
  Both implementations pass the NIST ML-DSA-65 vectors and verify each other.
  Signing is deterministic (FIPS 204's variant): `smoke_direct_file_dm` caught
  that randomized ML-DSA broke the exact-envelope retry after a lost
  acknowledgement; with deterministic signing the retry is byte-identical again.
  Round 586 (room offer privacy) waits on the room end-to-end encryption
  decision recorded in the plan.

- 588, desktop direct files (opt-in): Settings > Privacy > "Send files directly
  between devices" (desktop only, off by default) starts the cross-mode adapter
  (`crossmode-direct-file.js`) with the gateway stream bridge, the user's file
  route and the DM transfer panel; WebID DM file sends go device to device over
  the sealed channel, and the desktop signer document advertises direct and
  post-quantum file support while the opt-in is on. `smoke_desktop_direct_dm.mjs`
  (pod groups) sends a file from a real gateway desktop to a signed-in browser.
  It caught that the adapter never reported the peer's `direct_file_pq_v`, so a
  desktop opened unsealed channels that capable browsers correctly refused.
  Native received files land under their real names (the gateway never
  overwrites). Off by default because gateway delivery reaches offline
  recipients and direct transfers need both devices online: the default is a
  decision for the user (plan G47).

- 590, desktop rooms (same opt-in): the cross-room adapter
  (`crossroom-direct-file.js`) starts with the DM adapter; room offers arriving
  through cross-rooms reach it, room file controls from the signal inbox reach it
  (`crossmode.js` now passes `handleRoomFileControl`), the room panel and the
  composer route Solid room files device to device, and turning the opt-in on
  republishes the desktop signer document so peers see the new capabilities. The
  gateway pod bridge now lets a desktop read the signed member roster of a room
  it joined (`<owner>/rooms/<id>/voice.json`, GET/HEAD only); without it every
  room authority check failed as `not_member`. `smoke_cross_mode_rooms.mjs` adds
  a step where the desktop downloads a browser member's room file, sealed.
  Round 589 (desktop source selection) is covered by the in-page picker.

- 591, legacy re-share: your own older pod-stored attachments (room and DM)
  get "Share directly instead" in the message menu. It verifies and re-sends the
  same bytes as a direct transfer through `legacy-attachment-reshare.js`; the
  signed message is never changed, and the pod copy stays until removed in
  Settings > Storage. `smoke_legacy_reshare.mjs` (pod groups) uploads a real
  legacy DM attachment, re-shares it from the menu and checks Bob receives the
  exact bytes.

- 592, post-quantum desktop DMs over pods: a desktop DM to a WebID contact
  through the pod bridge now gets the X-Wing handshake, the post-quantum ratchet
  step and ML-DSA envelope signatures like browser DMs: the desktop publishes
  `xwing_pub` and `pq_signer`, its outbox requests the handshake for the
  cross-mode route, and it verifies `pq_sig` with the same sticky record.
  `smoke_desktop_direct_dm.mjs` asserts both sides' sessions began post-quantum.
  Native gateway-to-gateway DMs (Python ratchet, gateway relay) remain classical.

- 593-594, post-quantum gateway DMs: gateways check (`pq_fields`, exact
  lengths) and forward `kem`/`pq_pub`/`pq_ct`/`pq_ref` on DMs, relays, the
  offline queue and every sealed header (edits, reactions, file offers, native
  media, chunks, edits and references), and advertise `pq_dm_fields: 1` in
  `registered` and `/.well-known/proxion`. `pq_pub` goes to a peer gateway only
  once it is known to accept it. Browsers on such a gateway take the X-Wing
  ratchet step on gateway DMs (`pqSteps`, no pod handshake), and every message of
  a post-quantum chain names its step, so a sealed edit that arrives first still
  decrypts. Proof: `tests/test_pq_dm_fields.py` (live two-gateway relay),
  `e2e-pq.test.js`, `sealed-pq.test.js`, and the `post-quantum-step` assertion
  in `smoke_dm_history.mjs`.

- 595, no third-party STUN by default: Google's servers are an opt-in setting
  (Settings > Calls, `proxion_public_stun`). STUN comes from the user's gateway
  (`stun_server.py`, on when `PROXION_STUN_PORT` is set, advertised as
  `stun_urls` on `/turn-credentials`) and from the host of the user's own relay.
  `smoke_stun.mjs` (ui group) shows Chromium getting a server-reflexive
  candidate from the gateway's responder, with a closed-port control.

- 596, desktop direct only and self-deleting transfer metadata: desktop file
  sends to WebID contacts and Solid rooms go device to device by default
  (`proxion_desktop_direct_files` is now an opt-out, `'0'`); with direct on, a
  send that cannot start reports why instead of storing a pod copy. Settled
  transfers are forgotten after the retention setting (see
  DIRECT_FILE_RECOVERY.md, "Forgetting finished transfers").
  `smoke_desktop_direct_dm.mjs` runs with no setting changed and checks the file
  name is gone from both devices' stores; `smoke_cross_mode_dm.mjs` opts out to
  keep covering pod delivery.

- 597-598, native contacts go direct: desktop files, voice messages and
  forwards to a native contact on another gateway use a direct transfer
  (DIRECT_FILE_DM.md, "Native contacts on other gateways"); gateways only relay
  sealed controls and keep nothing. Files to a native contact without a key are
  refused. `smoke_native_forward.mjs` and the native tiers of
  `smoke_multidevice_dm.mjs` opt out to keep covering gateway custody.

- 599-601, encrypted Solid rooms: rooms kept in a pod are end-to-end
  encrypted by default (docs/ROOM_E2E.md). Room file offers and attachment
  details travel inside the sealed message text. Desktop room offers were also
  fixed (the writer threw before writing).

- 602, native device X-Wing keys: each native device signs its X-Wing key into
  the gateway roster, and `/devices` adds the gateway's cert chain so contacts
  on other gateways can verify it (docs/ROOM_E2E.md, "Native accounts").
  Groundwork for encrypted native rooms and post-quantum native DMs.

- 603-604, encrypted native rooms: gateway rooms are end-to-end encrypted by
  default, with keys carried in room messages (docs/ROOM_E2E.md). Files, voice
  messages, scheduling and forwarding are off in those rooms for now.

- 605, sealed call-inbox signals: call signals, room voice signals and room
  file controls written into a pod call inbox are sealed to the recipient's
  X-Wing key (docs/CALLS.md, "Signals stored on a pod"). The gateway pod bridge
  accepts a strictly shaped sealed drop into a call inbox.

- 606-608, app lock core and CNSA 2.0 hashing: the app lock vault and controller
  (not shown in the UI until stored data is sealed), and SHA-384 for every
  unreleased format (rooms, sealed drops, direct-file channels, app lock).
  docs/CRYPTO_INVENTORY.md lists every primitive and its post-quantum status.

## Exact next step

Follow the local round plan (`PLAN_ROUND_574.md`, ignored like every round
plan). It holds the full remaining-work inventory and round order and is updated
each round rather than replaced. The decisions G44, G45, G46, G47 and G15 were made on 2026-12-12 and are queued in the plan: linked-device safety (597), app lock (598-599), room end-to-end encryption (600+), and direct transfers for native contacts and room direct-file metadata expiry after that. Engineering still open: the gateway's Python ratchet carrying the post-quantum handshake (G38), HEIC/AVIF metadata, and the release path (G26).

## Commands and local tools

Standard commands from web: `npm test`,
`npx vitest run --sequence.shuffle --sequence.seed=93714`, `npm run lint`,
`npm run check:i18n`, `npm run smoke:ci`,
`node scripts/run-smokes.mjs pod-session`.
From root: `node web/scripts/build-web.mjs web /tmp/proxion-default-build`.

If PATH is incomplete, this workspace has Node `/usr/bin/node`, npm CLI
`/tmp/proxion-mvp-npm/package/bin/npm-cli.js`, Python
`/tmp/proxion-ui-venv/bin/python`, Chromium
`/snap/chromium/current/usr/lib/chromium-browser/chrome`, Firefox
`/snap/firefox/current/usr/lib/firefox/firefox`, CSS executable
`/tmp/proxion-mvp-css/node_modules/.bin/community-solid-server`.
Set `PATH=/usr/bin:/tmp/proxion-ui-venv/bin:$PATH`, `PROXION_CHROME`,
`PROXION_CSS_EXECUTABLE`, `PROXION_SMOKE_REQUIRED=1`.
Variants: `PROXION_CSS_ACP=1`, `PROXION_DIRECT_FILE_MOBILE=1`,
`PROXION_DIRECT_FILE_FIREFOX=<Firefox path>`.
Backend checks: `python -m pytest tests/test_static_asset_serving.py -q` from
core; `python scripts/check_cold_paths.py` from root with ruff on PATH.

Use only throwaway local Solid accounts and existing gateway/CSS harnesses.
No production accounts, messages or relay service were used or provisioned.
All local test processes for this checkpoint have finished; no pending process
needs to be resumed. Raw logs are copied under the ignored evidence directory.

## Still open

Physical iOS/macOS/Linux, live solidcommunity.net and separate-network/relay
acceptance; room/native direct distribution; release CI/deployment
verification. Preserve separate statuses and continue the
authorized independent implementation without asking the user to repeat context.
