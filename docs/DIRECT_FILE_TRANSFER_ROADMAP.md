# Direct file transfer with pod rendezvous

Status: in progress. Milestone 1 is complete locally. Milestone 2 has a working
[session controller](DIRECT_FILE_SESSION.md), [protected DM adapter](DIRECT_FILE_DM.md)
and opt-in [browser composer and offer UI](DIRECT_FILE_UI.md). Milestone 3 now
has local resume, retention, compaction, availability and recipient-approved
recovery; physical-device and separate-network acceptance remain open.
The [version 1 protocol](DIRECT_FILE_PROTOCOL.md) records schemas, custody,
source audit and the boundary to application integration. The current browser
deployed baseline and unsupported modes retain their existing attachment routes.
The browser-DM default candidate, hardening slices, v4 streaming tier, direct-GIF
local-only pod-sync guard, independent Solid room composer mode routing, and
zero-pod-upload room/DM direct attachment forwarding were completed in rounds
552-563, post-reload Solid room stream block-cursor resume in round 564, and
verified DM stream resume plus real-browser stream message sizing in round 565,
in-place OPFS stream writes with a real-browser reload smoke in round 566, and
the round 549 recipient-recovery findings in round 567,
under the [round 551](../PLAN_ROUND_551.md) contract; release/deployment state and follow-up gates
are tracked in the [rollout handoff](DIRECT_FILE_ROLLOUT_HANDOFF.md).

## Outcome and scope

Use Solid pods to exchange small, authenticated file offers, availability and
connection information. Transfer attachment bytes between authorized user devices
over encrypted WebRTC data channels. Cover documents, images, GIFs, recorded voice
notes and derived previews. Encoding a file as JSON, base64 or encrypted content
does not turn its payload into metadata.

Build a separate transfer service with resumable local state. Reuse verified
identity, receipt and connection primitives, keeping `main.js` as composition and
UI wiring. File delivery has an independent lifecycle from voice calls. The
existing text-message storage model is a separate concern.

## Current paths

| Path | Current behavior | Planned role |
| --- | --- | --- |
| `web/room-attachments.js`, `web/room-media.js` | Shared chunks are posted to the room owner's pod | Versioned room offers and direct device transfers |
| `web/dm-attachments.js`, `web/dm-media.js` | Encrypted chunks are stored on the sender's pod | Protected offer/key metadata and direct delivery |
| `web/filetransfer.js` | Bytes travel through gateway commands and relay routes | Compatibility adapter; audit each byte route before reuse |
| `web/native-media-*.js`, `web/dm-outbox.js` | Prepared bytes, gateway custody, receipts and recovery | Reuse proven ownership and receipt contracts where compatible |
| `web/voice.js`, `web/webcalls.js`, `web/callsec.js`, `web/connectivity.js` | WebRTC media, verified signaling and ICE configuration | Shared primitives for a separate data-only connection |
| `web/asset-inventory*.js`, `web/asset-cleanup.js` | Review and cleanup of stored room files | Legacy management during and after migration |

The completed storage meter and refusal handling remain useful for messages,
bounded control records and existing files. They do not implement direct delivery.

## Data placement contract

| Data | Location | Constraints |
| --- | --- | --- |
| Transfer ID, version, identities, recipient scope and expiry | Authenticated messages or pod rendezvous records | Bounded schemas, deduplication and expiration |
| Name, size, MIME, digest and file-key capability | Recipient-protected offer metadata | Document visibility; never put plaintext keys in public pod records |
| Connection negotiation and ICE candidates | Recipient-bound signaling | Short lifetime and bounded candidate count |
| Coarse source availability | Small, scoped availability leases | A hint to try a source, not proof of possession or delivery |
| File bytes, encrypted chunks, thumbnails and generated previews | Endpoint storage and the data channel | No pod payload resources in the new protocol |
| Detailed progress, verified chunk map and prepared ciphertext | Local transfer store | Account/device scoped; no per-chunk pod updates |
| Completion receipt | Local journal and bounded control metadata | Exact transfer, recipient and verified file identity |

Give typed control publication and byte transport separate APIs. The pod writer
must not accept arbitrary attachment bodies. Audit decoded control schemas and
network requests: a size limit alone cannot prove that an encrypted or small file
was not hidden inside a metadata envelope.

## Proposed flow

```mermaid
sequenceDiagram
    participant S as Sender device
    participant P as Solid pod rendezvous
    participant R as Recipient device
    S->>S: Retain source and prepare transfer identity
    S->>P: Publish bounded protected offer
    R->>P: Discover and accept offer
    S->>P: Exchange verified connection metadata
    R->>P: Exchange verified connection metadata
    S->>R: Encrypted chunks over WebRTC data channel
    R->>R: Verify and commit bytes and readable history
    R-->>S: Exact durable completion receipt
    S->>S: Apply source-retention policy
```

1. Freeze a transfer identity and retain its source or recoverable local handle
   before advertising it. Bind the offer to the conversation, account, sender
   device and recipients. Keep existing size limits until larger-file streaming
   has separate implementation and evidence.
2. Deliver a versioned offer through the authenticated message route. Acceptance
   follows an explicit action or documented per-contact policy. Receiving an
   offer does not imply accepting an unbounded download or serving it to others.
3. Establish a data-only `RTCPeerConnection` without requesting microphone or
   camera access. Bind its signaling and connection identity to the offer and
   accepted device. Transfers must coexist with calls and screen sharing.
4. Send bounded chunks with sequence identifiers, negotiated message limits and
   flow control using `bufferedAmount` and `bufferedAmountLowThreshold`. Bind
   verified chunks and the final digest to the protected manifest. Reuse reviewed
   encryption primitives with a documented key/nonce design.
5. Save verified progress locally and request only missing ranges after an
   interruption. Resume against the exact same source identity and preserve
   prepared keys/ciphertext and ratchet ownership.
6. Confirm delivery after the recipient verifies the complete file, durably
   commits bytes and readable history, and returns the matching receipt. Pod
   acceptance, an open channel and transport acknowledgements are distinct states.

## Availability without pod file hosting

Use a small source catalog. The sender, followed by recipient devices that
explicitly agree to retain and serve a verified copy, can advertise short-lived
leases. A downloader can try an authorized online source and resume from another
eligible source holding the same exact content.

- Start with the original sender. Add alternative sources after single-source
  custody and authorization pass their tests.
- Keep discovery private to the intended conversation. A content digest is an
  integrity identifier, not permission to fetch a file.
- Track progress and completion per recipient/device in rooms. One completed
  download does not establish delivery to every member.
- Retaining a received file and agreeing to serve it are distinct choices.
  Explain device storage use and removal of the last known source.
- If all devices with the bytes are offline, show **Waiting for a source**.
  If the only source is deleted or lost, show **Source unavailable** and allow
  exact-file reselection or a new transfer.
- Metadata and keys cannot recreate missing bytes. A closed or suspended browser
  must not be presented as an always-online source. An optional always-on
  user-owned device is a later source capability, not an assumed service.

Tie retention and recovery to [GAP-06](remediation/GAP-06.md). Keep complete
device-loss recovery open until its separate format and restore design is built.

## Network policy

Prefer a direct ICE candidate pair and inspect the selected route before labeling
a transfer **Direct**. Some networks require a relay to connect peers.

The initial policy is direct-only unless an explicit file-transfer relay policy
is configured. Optional TURN can forward live encrypted packets without providing
durable file hosting. Review its operator, bandwidth and configuration requirements
before enabling it. Label that path **Relayed**. Existing call relay settings are
inputs to review, not automatic permission to change file-transfer policy.

When no allowed route exists, preserve the transfer and explain that it is waiting
for a connection. The new protocol must not fall back to uploading file bytes to
a pod or a content-storing relay.

## Implementation sequence

### 1. Protocol and ownership contract

- [x] Inventory every payload path, including inline files, voice notes, GIFs,
  previews, history, export, retries and compatibility routes.
- [x] Specify versioned offers, acceptance, source leases, signaling, cancellation
  and receipts, with size/expiry limits and provider-visible information.
- [x] Define account/device/conversation binding and local retention ownership.
  Start with browser DM keys; specify room recipient/device key distribution.
- [x] Add executable invariants that reject payload bodies in the new pod control
  publisher, including encrypted/inline files and binary-derived previews.
- [x] Test state transitions and crash/replay behavior before changing composers.
  Preserve existing prepared sends and their exact ciphertext.

Exit: a reviewable protocol and executable metadata-only publication contract.

### 2. Browser DM direct-transfer prototype

- [x] Implement small modules for rendezvous, sessions, framing, state and local
  storage. Reuse verified signaling and ICE settings through explicit adapters.
- [x] Handle connection collisions, refused offers, timeouts and cancellation
  in the session controller. The sender is the sole offerer; duplicate acceptance
  preserves the existing connection and progress.
- [x] Transfer exact bytes between two signed-in browsers without an active call
  or microphone permission; exercise backpressure and receiver storage refusal.
- [x] Show waiting, connecting, transferring, verifying, saved, declined and failed
  states. Delivery completion follows the durable recipient receipt.

Exit: a real browser DM journey transfers exact bytes with only allowed metadata
on the pod. An incompatible peer receives a clear capability message.

The `PROXION_DIRECT_FILES=1` prototype now connects ready-client advertisement,
the file picker, offer acceptance, status, local history/download, voice notes,
GIFs and forwarding to the real protected DM adapter. Signed-in WAC and ACP UI
journeys audit pod writes and transfer exact bytes without pod payload resources.
Unsupported peers get a visible explanation with no automatic legacy upload.

Browser-DM default rollout build-policy, network, compatibility, release gates
and Tier 2 v4 streaming support are implemented, with direct-GIF pod-sync
guarding and independent Solid room composer mode routing continuing in
[round 562](../PLAN_ROUND_562.md). Room/native
migration remains independently specified in [551](../PLAN_ROUND_551.md).
Unaccepted offers and completed files survive
reload. Complete received checkpoints can finish saving locally; an interrupted
recipient can explicitly resume its retained prefix over a fresh connection.
Normal release builds retain existing composers, legacy reads and prepared sends.

### 3. Resume and source retention

The first local [source recovery and cache-retention checkpoint](DIRECT_FILE_RECOVERY.md)
implements verified history sources, exact-file reselection, explicit extra-copy
removal, scoped cache usage and atomic source/offer admission. Milestone 3 remains
in progress. Durable receive checkpoints also retain prefixes and fully received
files awaiting local save. Quotas, explicit discard and damaged-cursor cleanup
preserve separate control authority. Explicit authenticated reconnect now sends
only the missing tail while preserving the original offer and accepted session.
Explicit journal compaction now preserves completed authority, replay evidence,
prepared sends, checkpoints and local files. Original senders can explicitly
report verified source availability with a bounded 60-second lease. Reports
restore across reload, expire to unknown and never imply file acceptance or
continued browser uptime. Recipient-approved recovery now restores a missing
completed original over a separately versioned, revocable connection, preserving
its message and delivery. Separate-network and physical-device acceptance remain
open; room distribution and native migration keep their existing milestones.

- [x] Persist source ownership, verified receive prefixes and receipts. Define quota,
  eviction and file-reselection behavior for each supported browser.
- [x] Recover explicitly from reload, dropped connections and lost acknowledgements without
  repeating ratchet advancement or recording a second delivered attachment.
- [x] Resume a contiguous missing tail and refuse changed files or mismatched receipts.
- [x] Retire and compact bounded control journals while preserving pending prepared
  sends, ratchet recovery and replay evidence.
- [x] Add optional recovery from the original recipient after explicit consent,
  with bounded grants, connections and local retention controls.

Exit: interruption and failover preserve one verified file per recipient. Linked
metadata is never interpreted as a recoverable copy of absent bytes.

### 4. Solid room distribution

- [x] Bind sessions to signed room identity, sender, intended recipient and current
  membership authority. Resolve the room file-key distribution contract.
- [x] Add bounded fanout and authorized source selection. A slow member must not
  exhaust other participants' buffers or connections.
- [x] Define late-join/history eligibility and membership/expiry changes. Stop
  future serving when authorization ends; downloaded copies remain with recipients.
- [x] Verify joins, removals, room deletion and reload during file transfers,
  calls and screen sharing. Keep receipts per recipient/device.

Exit: room files transfer between authorized devices without room-owner pod payload
growth, including waiting recipients and disappearing sources.

### 5. Native compatibility and existing attachments

- [ ] Negotiate the transport with native and cross-mode peers. Audit gateway
  custody, ratchet holds, inline offers and linked-device behavior before mapping
  them to new receipts and ownership rules. The adapters
  (`crossmode-direct-file.js`, `crossroom-direct-file.js`,
  `gateway-stream-bridge.js`, `native-direct-file-policy.js`) and the gateway
  stream commands are built and unit tested, but desktop mode does not use them
  yet: gateway-mode DMs and rooms still take the existing native routes.
- [ ] Make the new route the supported default after its required modes pass.
  Unsupported peers must not trigger a hidden new legacy pod upload.
- [ ] Keep existing pod-backed files readable during migration. Provide explicit
  re-sharing and cleanup without automatic deletion or signed-history rewriting.
  Existing files stay readable; the re-share and cleanup module
  (`legacy-attachment-reshare.js`) is tested but has no menu entry yet.
- [x] Update capability descriptions, pending-send controls, storage guidance,
  locale keys, service-worker assets and availability wording.

Exit: current and legacy files have explicit behavior, existing prepared sends
remain recoverable, and new supported transfers meet the no-pod-payload contract.

### 6. Acceptance and rollout

- [x] Unit tests: schema limits, ownership, duplicate/out-of-order frames,
  integrity, backpressure, commit/receipt rules and metadata expiry.
- [x] Two-browser journeys: exact files, voice notes and GIFs; decline, cancellation,
  offline recipient, source disappearance, reload/resume and local storage failure.
- [x] Room journeys: multiple recipients, late joins, membership changes, source
  failover and concurrent voice/screen activity.
- [x] Compatibility: old/new clients, native/cross-mode delivery, linked devices,
  stored pod-backed history and existing restart/exact-ciphertext regressions.
- [x] Audit every pod-bound write. Attachment byte growth belongs to the data
  channel and endpoint stores; control records stay bounded and do not update
  once per file chunk.
- [ ] Automated Chromium/Firefox checks, followed by recorded physical iOS,
  macOS/Linux and separate-network evidence. Exercise direct success, direct-only
  connection failure and explicitly configured relay behavior.
- [ ] Ship modes with passing acceptance and publish actual availability,
  retention, compatibility and network behavior.

## Completion criteria

New supported attachments use metadata-only pod records and encrypted device
transfers. Interrupted work resumes from retained exact bytes. Unavailable sources
remain visibly unavailable, and every delivered indication has a durable recipient
receipt. Existing attachments remain readable until explicitly removed. Physical
device/network evidence and complete device-loss recovery keep separate statuses.

## Milestone 1 verification, December 2, 2026

The protocol, local custody, control outbox and completion model are checkpointed
in `d331f76`. Added 81 frontend regression tests. All 3,665 frontend tests pass in
normal and shuffled order, with 70 optional skips. All 29 required browser cases
pass: 18 UI, 8 cross-gateway and 3 native recovery cases.

The data-only interoperability probe passes between Chromium contexts and from
Chromium to Firefox. It exposed Firefox direction attributes rejected by the
initial codec. Reset tests also found omitted media databases and empty database
shells that prevented later initialization; both lifecycle issues are fixed.

This probe does not exercise the application's protected DM route. Milestone 2
must connect the session controller and DM adapter, then prove a real signed-in
file journey uses no pod payload writes. Evidence, hashes and remaining limits:
[local acceptance record](acceptance/direct-file-protocol-2026-12-02.json).

## Milestone 2 session checkpoint, December 2, 2026

The session controller, framing and controlled browser journeys are verified
locally through `6b3ce10`. Added 47 frontend regression tests. All 3,712 frontend
tests pass in normal and shuffled order, with 70 optional skips. All 30 required
browser cases pass: 19 UI, 8 cross-gateway and 3 native recovery cases.

Chromium and Chromium-to-Firefox journeys cover the full 2 MiB file limit,
measured send buffering within 64 KiB, local storage refusal/retry, empty files,
decline, established-connection cancellation and lost receipt/cancellation
acknowledgements. The room-membership fixture's settling-layout pointer failure
was reproduced, corrected with interactive-control waits and keyboard activation,
and verified against ten fresh gateways.

Milestone 2 remains in progress. The control bridge is a transport double;
protected application DM publication, capability negotiation, offer/status/history
UI and composer routing still require implementation. Current attachment routes
continue to use their existing storage behavior. Evidence and source hashes:
[local session acceptance](acceptance/direct-file-session-2026-12-02.json).

## Milestone 2 protected transport checkpoint, December 2, 2026

The protected DM adapter and additive inbox migration are verified through
`d3a0409`. Added 33 frontend tests. All 3,745 frontend tests pass in normal and
shuffled order, with 70 optional skips. All 36 required browser cases pass,
including the six signed-in Solid session cases and three native recovery tiers.

The new route passes real Solid transport journeys in Chromium, Chromium-to-Firefox
and ACP runs: exact encrypted retries after lost acknowledgement and sender reload,
2 MiB device transfers, local history refusal/retry, recipient reload and bounded
metadata without attachment-resource writes. Firefox's local-provider diagnostics
are retained separately from application exceptions. Evidence and source hashes:
[protected route acceptance](acceptance/direct-file-dm-2026-12-02.json).

The production file picker and offer cards remain the next integration step.
Capability advertisement stays off in ordinary clients until those controls are
ready. Existing stored files and prepared legacy sends retain their current routes.

## Milestone 2 composer checkpoint, December 2, 2026

The opt-in composer and offer UI are verified through `e74653e`. Added 29 frontend
tests; all 3,774 pass in normal and shuffled order, with 70 optional skips. All
37 required browser cases passed after repairing the temporary gateway environment
and replaying its first-run version check. Desktop, 390-pixel touch and ACP UI
journeys each audit 92 bounded encrypted controls with no attachment-resource
writes, including when text archiving is enabled. The protected transport also
passes the Chromium-to-Firefox journey.

The actual controls cover files, voice recording/playback, local GIF tray sends,
file/voice forwarding, decline/cancel, unaccepted-offer reload, completed history,
local save refusal/retry and capability withdrawal. Fixes include missing/late
receipt recovery, unavailable-action visibility, focus ownership, opening Privacy
settings and bypassing cached capability documents. Evidence and limits:
[composer acceptance](acceptance/direct-file-ui-2026-12-02.json).

Milestone 2 is complete as a local prototype. Normal release builds keep the
existing file route. Continue with milestone 3: accepted-session/range resume,
source retention, quota/reselection and explicit availability. Room/native routing
and physical-device/separate-network signoff remain their existing later stages.

## Milestone 3 local source checkpoint, December 2, 2026

The first source-recovery substep is verified through `0384edd`. Added 23 frontend
tests; all 3,797 pass in normal and shuffled order, with 70 optional skips. All
37 required browser cases passed through the groups and corrected-case replays.
Desktop, mobile-width and ACP UI journeys preserve exact history after cache
removal, restore missing sources, reject substitutions and recover a full cache
without pod attachment uploads.

The checkpoint also fixes orphan source admission, damaged-byte replacement and
the reload-time Forward availability race. Confirmation, account/view changes,
pending acknowledgements and concurrent cleanup/cancellation have executable
guards. Evidence: [local source acceptance](acceptance/direct-file-recovery-2026-12-02.json).
Milestone 3 remained in progress at that checkpoint. The received-progress substep
is recorded below; reconnect generations, journal compaction and explicit source
availability remain open.

## Milestone 3 received-progress checkpoint, December 3, 2026

Durable receive checkpoints and local save recovery are verified through
`49631af`. Added 42 frontend tests; all 3,839 pass in normal and shuffled order,
with 70 optional skips. All 37 required browser cases have passing results through
the groups and corrected full-case replays. Final desktop, 390-pixel touch and ACP
UI journeys each audit 115 bounded encrypted controls with no attachment uploads
or application page errors. Chromium-to-Firefox and ACP protected transport probes
also use the durable store and pass.

Chunks and progress commit together. A complete verified download can finish
saving after local storage refusal and reload, then acknowledge the original
session without retransmission. Partial bytes remain visibly unfinished.
Confirmed discard preserves controls and saved files, including when a cursor is
damaged. This fixes conversation restoration being suppressed by one invalid
cursor and cleanup relying on that same damaged data. Checkpoints have separate
per-contact and account/device limits; schema 3 preserves earlier journals.

The acceptance record retains original failures, fixture corrections, exact
source hashes and the raw-log archive:
[received-progress acceptance](acceptance/direct-file-checkpoints-2026-12-03.json).
Milestone 3 remains in progress. Next are authenticated reconnect generations,
missing-range transfer resume and bounded journal compaction. The v1 wire schema
and normal release route remain unchanged.

## Milestone 3 explicit resume checkpoint, December 3, 2026

Explicit missing-tail resume is implemented in `c49986b`, with the final ownership
guard in `667af88`. Added 43 frontend tests; all 3,880 pass in normal and shuffled order, with 70 optional skips. All 37 required
browser cases have passing results through the groups and complete native replay.
The actual composer interrupts one 2 MiB file twice, reloads both endpoints and
resumes from chunk indices 4 and 7. It verifies exactly the missing byte count,
one offer/acceptance, one saved message and the original accepted-session receipt.
Chromium-to-Firefox and ACP protected transport probes also resume after both
endpoint reloads without pod attachment writes.

Version-2 reconnect controls bind a journaled monotone attempt and two fresh event
identities. The original v1 offer, acceptance and receipt schemas stay fixed.
Schema 4 retains consumed connection identities so old SDP cannot reopen a
connection after restart. Source/prefix mismatch returns authenticated feedback.
Expired known metadata completes durable receive recovery without entering a live
session. Pending cancellation/receipt owners survive cleanup, and presentation
callbacks cannot take ownership away from the transfer.

The initial browser run caught reconnect signaling using the longer receipt TTL;
the lifetime and controller regression are fixed. A final unavailable-action
regression also found a pending reconnect being disposed before phase validation.
The guard now validates first; a real offline-sender UI journey preserves its
acknowledgement owner and subsequently resumes. The combined native fixture
also assumed an old message would remain in the current rendered window after
adding 550 newer local rows. Its complete replay now verifies one exact retained
plaintext record, opens it through real search and checks message focus.

Milestone 3 remains in progress. Next are bounded control-journal retirement and
compaction, followed by source availability and optional failover. The composer
remains opt-in. Sparse ranges, room/native direct-file migration and physical
device/network acceptance retain their separate boundaries.

Evidence and source hashes:
[explicit resume acceptance](acceptance/direct-file-resume-2026-12-03.json).

## Milestone 3 recipient recovery checkpoint, December 3, 2026

Completed files can be recovered from the original recipient after explicit
per-request consent. New version-3 request/grant identities keep the completed
original journal closed. Durable consent is consumed before opening a connection,
and both endpoint reloads require fresh permission. Recovery resumes the retained
ordered prefix and preserves the original message, author, current caption,
edits and delivery record.

Added 43 frontend tests; all 3,980 pass in normal and shuffled order with 70
optional skips. All 37 required browser cases pass. The signed-in UI journey
recovers an archived 2 MiB original, cancels an approval dialog, interrupts after
four chunks, reloads both endpoints and resumes from chunk four under new
permission. Desktop, mobile-width and ACP journeys each audit 180 signed and
encrypted controls with no attachment uploads or application page errors.
Firefox serves a verified copy back to Chromium through the protected transport
under both local WAC and ACP policies.

The acceptance record includes schema-5 upgrade preservation, atomic capacity
and consent races, exact encrypted retry, late permission after Stop, failed-save
checkpoints, deletion fences and recovery owners outside the recent-card window:
[recipient recovery acceptance](acceptance/direct-file-repair-2026-12-03.json).

The composer remains opt-in. Physical devices, live-provider and separate-network
acceptance, room distribution and native migration keep their existing gates.

## References

- [WebRTC data-channel API and flow control](https://www.w3.org/TR/webrtc/#rtcdatachannel)
- [RFC 8831: WebRTC data channels](https://www.rfc-editor.org/rfc/rfc8831.html)
- [RFC 8656: TURN and networks that require a relay](https://www.rfc-editor.org/rfc/rfc8656.html)
- [Current capabilities](CAPABILITIES.md)
- [Completed storage work](POD_STORAGE_PLAN.md)
- [Remaining custody/recovery design](remediation/GAP-06.md)
