# Direct file transfer protocol

Every file transfer in Proxion Messenger (WebID DMs, Solid rooms, native gateway
DMs and native gateway rooms) moves attachment bytes device to device over a
data-only WebRTC `RTCPeerConnection`. Solid pods and gateways carry only bounded
control metadata, never file bytes. Because no server or pod holds a copy,
downloading a file requires the sender or a room member who holds a copy to be
online.

## Design choices

- **No pod or gateway payload copy.** Control metadata is bounded to 16 KiB and
  validated against strict field lists. Failures explain the reason and keep
  local state intact instead of falling back to pod or gateway uploads.
  Previously received pod-backed files remain readable and downloadable; legacy
  unsent draft databases (`proxion-dm-media-v1`, `proxion-room-media-v1`) are
  deleted on startup.
- **Opt-in serving by members with a copy.** In rooms, a member who downloaded a
  file can opt in to serve it for 30 minutes; availability is pull-based
  (`room-source-query`), never broadcast, so neither the room nor pod hosts
  learn who holds a file unless a member asks. In DMs, a sender who lost local
  bytes can request explicit, per-request recovery from the original recipient
  under a two-minute grant.
- **Paused mode as operator kill switch.** Setting `PROXION_DIRECT_FILES=0` or
  `PROXION_ROOM_DIRECT_FILES=0` at build time pauses new outgoing offers
  (including Forward and Send again) without re-enabling pod uploads. Incoming
  offers, downloads, admitted metadata retries and local save recovery keep
  working. Absent or malformed runtime markers fail closed to paused.
- **Two transfer tiers.** Files up to 2 MiB (`DIRECT_FILE_BYTES`) use inline
  transfers (v1 to v3) backed by IndexedDB. Files above 2 MiB up to 2 TiB
  (`DIRECT_STREAM_MAX_BYTES`) use v4 streaming disk to disk with Merkle block
  verification and O(blockSize) memory.
- **Direct-only networking by default.** File transfers reuse `connectivity.js`
  and stay isolated from default call TURN relays. Relay candidates require
  explicit file relay permission. Selected-route labels (`direct`, `relayed`,
  `unknown`) come from generation-fenced `getStats()`.

## Wire envelope (v1 to v4)

Controls are serialized as a version prefix followed by canonical sorted-key
JSON (`web/direct-file-protocol.js`):

- `[proxion-direct-file:v1]`: base offer, acceptance, signaling, leases, receipt
- `[proxion-direct-file:v2]`: missing-tail reconnect for an accepted v1 transfer
- `[proxion-direct-file:v3]`: recipient-approved recovery of a completed v1 file
- `[proxion-direct-file:v4]`: large-file streaming (above 2 MiB up to 2 TiB)

All encoded controls are capped at 16 KiB (`DIRECT_CONTROL_BYTES`). Plain
objects with explicit field lists are enforced; unknown fields, inherited
properties, blobs and typed arrays are rejected.

Every DM control carries:

| Field | Meaning |
| --- | --- |
| `v`, `kind` | Protocol version (1 to 4) and control kind |
| `eventId` | Immutable UUIDv4 for this control body |
| `transferId` | UUIDv4 identifying the transfer or repair request lifecycle |
| `conversationId` | SHA-256 of `["proxion-direct-file-dm-v1", sorted(a.webId, b.webId)]` |
| `from`, `to` | `{webId, deviceId}` principals (`webId` is a Solid WebID or gateway `did:key`; `deviceId` is an Ed25519 `did:key`) |
| `createdAt`, `expiresAt` | Integer Unix milliseconds with 30-second future-clock tolerance |

### Inline v1 controls

| Kind | Additional fields | Maximum lifetime |
| --- | --- | --- |
| `offer` | `file` | 7 days |
| `accept` | `offerEventId`, `sessionId` | 7 days |
| `decline`, `cancel` | `offerEventId`, `reason` | 7 days |
| `lease` | `offerEventId`, `available`, `leaseUntil` | 60 seconds |
| `signal` | `offerEventId`, `sessionId`, `signal` | 2 minutes |
| `receipt` | `offerEventId`, `sessionId`, `digest`, `size`, `status: "committed"` | 7 days |

An inline `file` manifest carries `name`, `mime`, `size` (0 to 2 MiB), plaintext
SHA-256 `digest`, `kind` (`file` or `voice`) and `spoiler`; voice notes require
`mime: "audio/webm"`, non-zero size and `durationMs` between 500 and 60,000 ms.
There is no file data, preview or chunk list in the control envelope.

Data-only SDP descriptions are capped at 8 KiB, allow one `m=application` media
line and one distinct SHA-256 DTLS fingerprint, and permit only whitelisted
session and connection attributes. ICE candidates are bounded to 1 KiB with a
typed schema.

### Reconnect extension (v2)

When both devices advertise `direct_file_resume_v: 1` alongside
`direct_file_v: 1`, the original recipient can request a fresh connection for
the missing tail of an accepted v1 transfer:

- Kinds: `resume`, `resume-accept`, `resume-refuse`, `resume-signal` (2-minute
  maximum lifetime, capped by the original offer expiry).
- `bytes` must align to the 16,372-byte chunk boundary or equal the full file
  size; `prefixDigest` is SHA-256 over that retained prefix.
- Up to 32 attempts per transfer (`DIRECT_RESUME_ATTEMPTS`). The request event ID
  and acknowledgement event ID act as fresh challenges bound into signaling, the
  channel label and the v2 end frame. Consumed attempts cannot be reopened after
  reload.
- Completion still emits a v1 `receipt` bound to the original accepted session
  and full-file digest.

### Recipient recovery extension (v3)

When both devices advertise `direct_file_recovery_v: 1` alongside
`direct_file_v: 1`, the original sender of a completed file whose local copies
are missing can request bytes back from the original recipient:

- Kinds: `repair-request`, `repair-grant`, `repair-refuse`, `repair-cancel`,
  `repair-signal`, `repair-complete` (2-minute maximum lifetime).
- Each request uses a fresh `transferId` and binds `originalTransferId`,
  `offerEventId` and `receiptEventId`. The completed original journal stays
  closed, and no replacement offer or chat message is created.
- Up to 4 requests per original file/device pair (`DIRECT_RECOVERY_ATTEMPTS`).
  Permission requires explicit confirmation on the recipient device, expires
  within two minutes, and is consumed before the connection opens. Interrupted
  recovery keeps its verified prefix and resumes the missing tail under a new
  request and grant.

### Streaming extension (v4)

Files above 2 MiB up to 2 TiB use v4 controls and the `proxion-direct-file-v4`
data channel (`web/direct-file-stream.js`), negotiated when both peers publish
`direct_file_stream_v: 1`:

- Controls: `stream-offer` (`{name, mime, size, blockSize, blockCount, rootDigest, kind, spoiler}`),
  `stream-accept` (`startBlock`), `stream-resume` (`startBlock`, `attempt`),
  `stream-signal`, `stream-complete` (`rootDigest`, `size`) and `stream-cancel`.
- Block verification: 1 MiB blocks up to 2 GiB and 4 MiB blocks above 2 GiB up
  to 2 TiB, hashed with domain-separated SHA-256 (`0x00 || block` leaves,
  `0x01 || left || right` internal nodes) into `rootDigest`.
- Wire frames: `PXFM` (`0x5058464d`) sends packed 32-byte block digests verified
  against `rootDigest` before any data frame is accepted; `PXFS` (`0x50584653`)
  sends `(blockIndex, offsetInBlock, payloadLength)` slices. Senders cap each
  SCTP message at 64 KiB (`DIRECT_STREAM_SEND_MESSAGE_BYTES`); receivers accept
  up to 256 KiB. `stream-end` JSON confirms completion.
- Custody: senders stream from `File.slice` or `NativeStreamSource`
  (`stream_source_*`) without copying bytes into IndexedDB. Browser recipients
  write verified blocks to OPFS after a `navigator.storage.estimate()` headroom
  check (in place via a worker `FileSystemSyncAccessHandle` where supported,
  otherwise via a writable) with per-file AES-256-GCM 64 KiB chunk encryption
  (`proxion-opfs-chunk-v1`). Native recipients use the owner-gated 64-bit disk
  sink (`stream_sink_*` via `web/gateway-stream-bridge.js`).

## Data channel and post-quantum layer

`web/direct-file-session.js` owns one offer, one accepted recipient device and
one ordered, reliable data-only `RTCPeerConnection`. The sender creates the SDP
offer; the recipient creates the answer. Transfers never call capture APIs or
share a voice/video peer connection.

Inline transfers (`web/direct-file-frames.js`) use 16,384-byte frames (`PXF1`
magic `0x50584631`, 4-byte sequence index, 4-byte length, up to 16,372 bytes of
payload) on `proxion-direct-file-v1` (or `proxion-direct-file-v2` on resume),
followed by a JSON end frame binding the transfer, session, size, digest and
(for v2) reconnect IDs. Bounds: 64 KiB send buffer ceiling (`DIRECT_BUFFER_BYTES`),
32 ICE candidates per side (`DIRECT_CANDIDATE_LIMIT`), and 64 queued session
actions (`DIRECT_SESSION_QUEUE_LIMIT`). Recipients verify size, blocked file
signatures and full SHA-256 before committing locally and emitting a receipt.

### Post-quantum channel layer (`+pq1`)

WebRTC DTLS uses a browser-chosen classical key exchange. Devices advertising
`direct_file_pq_v: 1` add a second key agreement inside the data channel
(`web/pq-channel.js`), used across DM inline, v4 stream, recovery and room
transfers:

- **Negotiation.** The file holder appends `+pq1` to the channel protocol when
  the downloader has advertised `direct_file_pq_v: 1`. A downloader always
  accepts a sealed channel and refuses an unsealed one from a peer recorded in
  `pq-peers.js` (sticky, preventing downgrade from a failed lookup).
- **Handshake.** The downloader sends `PXQ1 || pk` with a fresh
  `MLKEM1024-P384` public key (1,665 B); the holder answers `PXQ2 || ct`
  (1,665 B). Both derive per-direction AES-256-GCM keys via HKDF-SHA-384 over
  the shared secret, salted with `SHA-384(binding || pk || ct)`.
- **Frames.** Every inner frame is sent as `PXE1 || AES-GCM(type || data)` with
  a 64-bit per-direction counter nonce and direction AAD. Out-of-order,
  tampered or replayed frames close the channel.

The `MLKEM1024-P384` implementation (`web/pq-kem.js` and
`proxion_messenger_core/pq_kem.py`) matches the NIST ML-KEM-1024 and hybrid
vectors in `web/test-vectors/pq-kem.json`.

## DM transports

### Solid WebID DMs

`web/podio.js` publishes capability flags on the owner's `signer.json`:
`direct_file_v: 1` plus optional `direct_file_resume_v: 1`,
`direct_file_availability_v: 1`, `direct_file_recovery_v: 1`,
`direct_file_stream_v: 1` and `direct_file_pq_v: 1`. Capability reads bypass
the HTTP cache (`cache: "no-store"`).

`web/direct-file-dm.js` sends controls through `createDmOutbox` in a dedicated
account/device scope. Only signed, encrypted control envelopes enter the pod DM
inbox, with frozen ciphertext across retries and lost acknowledgements.
`createWebDm` reserves the direct-file namespace so controls never appear as
chat messages, history or notifications. Incoming controls pass through three
local journal stages: Pending (durable authenticated metadata), Ready (exact
envelope receipt and ratchet recovery committed) and Applied (processed by the
transfer owner).

### Native gateway DMs and same-gateway transfers

Desktop clients register `native_direct_v: 1`, query `native_media_capability`
and exchange ratchet-encrypted controls via `native_direct_control`
(`web/native-direct-files.js`, `_gateway_native_media.py`). Gateways relay
controls only to the named opted-in device and store or queue nothing; offline
devices trigger sender outbox retries. Native contacts without a published key
are refused (`native_unkeyed`).

When both accounts (or linked devices) share a gateway,
`native_media_capability_result` sets `same_gateway: true` and the gateway
forwards `native_direct_control` directly to the target's active socket without
external HTTP federation.

## Room transfers

Room transfers use a separate protocol domain with prefix
`[proxion-room-direct-file:v1]` (`web/room-direct-file.js`,
`web/room-direct-files.js`) so DM schemas and recovery tables stay independent.

Controls: `room-offer` (inline up to 2 MiB or stream up to 2 TiB, with optional
`paddedSize`, `offerSalt` and `offerCommitment`), `room-request`, `room-grant`,
`room-refuse`, `room-signal`, `room-complete`, `room-revoke`,
`room-source-lease` and `room-source-query`.

- **Solid pod rooms (`web/room-direct-file-io.js`).** Long Chat messages carry
  only validated `room-offer` metadata (older `[proxion-attachment:v1]` room
  manifests remain readable). Ephemeral peer controls carry Ed25519 proofs under
  domain `proxion-room-direct-file-v1`, verified against each member's live pod
  signer DID and the room owner's signed roster.
- **Native gateway rooms (`web/native-room-direct-io.js`, `_gateway_room_direct.py`).**
  The offer is an ordinary room message, sealed with the room key in encrypted
  rooms. Controls travel as `room_direct_control` with Ed25519 proofs over a
  `native_room_direct_control` envelope. Gateways verify membership, stamp
  sender identity and relay without storing or queuing. Gateways advertise
  support with `room_direct_v: 1` in `registered`.
- **Fanout and member sharing.** Fair per-member fanout bounds concurrent sender
  uploads to 3 (`MAX_ROOM_UPLOAD_FANOUT`), 2 queued per member
  (`MAX_ROOM_QUEUE_PER_MEMBER`) and 32 total queued (`MAX_ROOM_TOTAL_QUEUED`).
  Completion is tracked per recipient device. A member who downloaded a file can
  opt in to share that copy for 30 minutes (`shareCopy`); peers discover shared
  copies privately via `room-source-query` (blocked members are never asked).

## Local storage, recovery and retention

`web/direct-file-db.js` maintains `proxion-direct-files-v1` (IndexedDB schema
version 6) with object stores `sources`, `controls`, `inbox`, `checkpoints`,
`checkpoint_chunks`, `reconnects`, `archives`, `replays`, `repairs`,
`repair_checkpoints` and `repair_chunks`. Admission is atomic and refuses new
work at capacity rather than silently evicting pending transfers:

| Resource | Limit |
| --- | --- |
| Retained inline sources | 10 per device-pair scope |
| Outgoing controls | 128 per device-pair scope (at most 16 `lease` reports per transfer) |
| Incoming controls | 256 per account/device |
| Receive checkpoints | 2 per device-pair scope, 8 per account/device |
| Stream cursors | 4 per scope, 16 per account/device |
| Archived summaries / replay fingerprints | 1,024 summaries / 4,096 live fingerprints per account/device |
| Recipient recovery | 2 active slots, 8 checkpoints, 4,096 descriptors per account/device |

### Recovery actions

- **Verified history reuse.** Download and Forward can read verified bytes from
  local DM history without allocating an extra source-cache slot.
- **Locate original file.** Re-selects a missing or damaged source file by
  matching exact size and SHA-256 digest without publishing a new offer.
- **Finish saving.** Commits a complete verified checkpoint to local history
  and sends the original session's receipt after a reload or storage failure.
- **Resume download.** Starts a v2 missing-tail reconnect (inline) or
  block-aligned `stream-resume` (v4) from retained verified progress.
- **Update source availability.** Sends an explicit 60-second v1 `lease` after
  re-verifying local bytes; expiry returns status to unknown.
- **Recover file / Allow recovery.** Runs v3 recipient-approved recovery and
  restores bytes onto the original message record while preserving its ID,
  author, caption and edits.
- **Cleanup.** **Remove transfer copy**, **Discard retained progress** and
  **Compact transfer journal** each require confirmation and preserve pending
  sends, active transfers and cryptographic state.

### Retention and reset

Settings > Calls > **Forget finished transfers after**
(`proxion_transfer_retention`: 1 hour, 1 day default, 1 week) periodically
compacts settled transfers and deletes archived offer metadata, anchors and
sender cache copies older than the setting. Saved chat files stay. Until the
original offer expires, a minimal tombstone (offer event ID, conversation ID
and expiry) blocks replayed controls from reviving the transfer.

Full local reset clears `proxion-direct-files-v1` and other owned Proxion
databases while preserving unrelated applications on the same origin.

## Build switch and user flow

Static browser builds (`web/scripts/build-web.mjs`, `web/browser-dm-file-policy.mjs`)
read `PROXION_DIRECT_FILES` and `PROXION_ROOM_DIRECT_FILES`:

- Unset or `1`: `direct` mode (emits `proxion-direct-files=1` and
  `proxion-room-direct-files=1` meta tags).
- `0`: `paused` mode (pauses new outgoing offers while keeping receive, download,
  retry and save recovery active).
- Any other value fails the build. `build-info.json` records the active modes
  and policy version.

The file picker, voice recorder, local GIF tray and message forwarding all route
through direct offers. Direct DM (`_directHash`) and direct room
(`_roomDirectId`) GIF favorites save with `localOnly: true` in local IndexedDB
and skip pod GIF sync.

## Not done

- Sparse-range negotiation (resume currently transfers contiguous missing tails
  for inline files and block-aligned restarts for v4 streams).
- Complete device-loss recovery and browser key/media backup
  ([GAP-06](OPEN_GAPS.md#gap-06)).
- Physical iOS, macOS and Linux browser checks and separate-network direct/relay
  sign-off ([GAP-02](OPEN_GAPS.md#gap-02), [GAP-03](OPEN_GAPS.md#gap-03)).
- Profile avatar uploads (`podWriteProfile` in `web/pod.js`) and legacy GIF
  favorite sync remain separate pod binary writers outside this protocol.
