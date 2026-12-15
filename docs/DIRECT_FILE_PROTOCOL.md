# Direct-file control protocol, version 1

Status: foundation, [protected DM adapter](DIRECT_FILE_DM.md), opt-in
[browser composer](DIRECT_FILE_UI.md) and [local recovery](DIRECT_FILE_RECOVERY.md)
implemented. The version-1 wire schema remains unchanged; explicit missing-tail
resume uses the version-2 extension below. Normal release builds still use the
legacy byte routes. Confirmed journal compaction is implemented in local recovery;
original-sender availability uses the existing lease schema. Recipient serving
and alternate sources remain milestone 3 of the [roadmap](DIRECT_FILE_TRANSFER_ROADMAP.md).

Source updates additionally require the peer's advertised
`direct_file_availability_v: 1`, accepted only with `direct_file_v: 1`. The flag
keeps partial older lease UIs from receiving reports they cannot expire correctly.
It does not change the version-1 control schema or imply source availability.

## Payload route audit

| Producer or consumer | Current byte path | Migration requirement |
| --- | --- | --- |
| [Room attachments](../web/room-attachments.js), [room drafts](../web/room-media.js) | JSON/base64 chunks posted to the room owner's pod | Replace new uploads with retained sources and device transfers |
| [WebID DM attachments](../web/dm-attachments.js), [DM drafts](../web/dm-media.js) | Prepared encrypted chunks PUT on the sender's pod; protected manifest sent as a DM | Keep offer metadata protected and move all ciphertext/file chunks off pods |
| [Legacy file send](../web/main.js), [file transport](../web/filetransfer.js) | Inline or chunked gateway commands; local-room sends can also call `podUploadFile` | Remove the additional pod copy when the new route is enabled; do not select this as a hidden fallback |
| [Native inline sender](../web/native-media-send.js) | Prepared encrypted bytes submitted through gateway commands | Preserve source identity, key holds and exact prepared envelopes while negotiating a new route |
| [Native chunk sender](../web/native-media-chunks-send.js), [receiver](../web/native-media-chunks-receive.js) | Durable gateway ciphertext and per-chunk custody; final client verification/history | Gateway custody is distinct from recipient commit; transport migration must preserve this boundary |
| [GIF favorite synchronization](../web/pod.js), [GIF tray](../web/gifs.js) | `podSyncGifFavorite` PUTs image bytes plus a metadata pointer for legacy favorites; direct DM (`_directHash`) and direct room (`_roomDirectId`) favorites persist with `localOnly: true` | Guarded: `localOnly: true` favorites stay in local IndexedDB and skip `podSyncGifFavorite`, `pushAllGifsToPod`, and `podSyncRemoveGifFavorite` |
| [Profile storage](../web/pod.js) | `podWriteProfile` can PUT an avatar image | Separate existing binary producer. Resolve profile-media policy before claiming globally binary-free pod traffic |
| [Local DM history](../web/dmhistory.js), [media drafts](../web/native-media-drafts.js) | IndexedDB blobs or local byte records | Retain endpoint custody; linked descriptions and metadata are not copies of bytes |
| [Transcript export](../web/history-settings.js) | Local plaintext text/descriptions, with no attachment bytes | Preserve the distinction between transcript portability and file backup |
| [Legacy file cleanup](../web/asset-cleanup.js) | Selected pod file downloaded to the device, then optionally removed | Preserve old file reads and explicit cleanup during migration |

Files, voice notes, GIFs, forwarding and derived previews must all use the same
new byte boundary when enabled. Source inspection and protocol invariants do not
yet prove that every current application route is metadata-only.

## Wire envelope

The serialized prefix is `[proxion-direct-file:v1]`, followed by canonical JSON.
Objects have explicit field lists. Arrays, blobs, typed arrays, inherited fields,
accessors, hidden serializers and unknown fields are rejected. Keys are sorted
for stable retries; the validated snapshot is detached and immutable.

Every control includes:

| Field | Meaning |
| --- | --- |
| `v`, `kind` | Version 1 and one of the control kinds below |
| `eventId` | Immutable UUIDv4 for this exact control body |
| `transferId` | UUIDv4 identifying the retained file/offer lifecycle |
| `conversationId` | SHA-256 of the domain-separated, sorted pair of WebIDs |
| `from`, `to` | Exact `{webId, deviceId}` principals; device IDs use Ed25519 `did:key` form |
| `createdAt`, `expiresAt` | Integer Unix milliseconds, bounded lifetime and 30-second future-clock tolerance |

V1 is for two distinct WebID accounts. Conversation identity is symmetric; local
storage scope additionally binds the direction and both device keys. Same-account
linked-device transfer and room distribution require later adapters and admission
rules rather than reusing this DM scope by assumption.

| Kind | Additional fields | Maximum lifetime |
| --- | --- | --- |
| `offer` | `file` | 7 days |
| `accept` | `offerEventId`, `sessionId` | 7 days |
| `decline`, `cancel` | `offerEventId`, enumerated `reason` | 7 days |
| `lease` | `offerEventId`, `available`, `leaseUntil` | 60 seconds |
| `signal` | `offerEventId`, `sessionId`, typed `signal` | 2 minutes |
| `receipt` | `offerEventId`, `sessionId`, exact `digest`, `size`, `status: committed` | 7 days |

An available lease must still be live. Expired records can be inspected locally
but cannot be retried as live outgoing controls. Source leases are hints and do
not interrupt a working channel or establish possession/delivery.

The manifest contains `name`, `mime`, `size`, plaintext SHA-256 `digest`, `kind`
and `spoiler`; voice notes also require `durationMs`. It preserves the existing
2 MiB browser file cap and MIME/filename rules. Voice duration is 500 to 60,000 ms.
There is no file data, ciphertext body, preview, chunk list, data URL or file key
field. The planned byte transport uses authenticated DTLS; a separate file
encryption/key format is not introduced by this control codec.

All encoded control text is capped at 16 KiB. Data-only SDP is capped at 8 KiB,
uses one application media line and one distinct SHA-256 DTLS fingerprint, and
permits only the supported connection attributes. Candidates have a typed,
bounded schema. There is no arbitrary application-content attribute in SDP.

## Version-2 reconnect extension

The prefix `[proxion-direct-file:v2]` is reserved for reconnect controls referencing
an existing v1 offer and accepted session. A v2 offer, acceptance or receipt is
invalid. A v1 envelope cannot carry a reconnect control. Every common principal,
conversation, event, lifetime and metadata-size rule still applies. Both devices
must explicitly advertise `direct_file_resume_v: 1` alongside file version 1.

| Kind | Additional fields beyond the common envelope | Lifetime |
| --- | --- | --- |
| `resume` | `offerEventId`, `sessionId`, `attempt`, `bytes`, `prefixDigest` | At most 2 minutes and original offer expiry |
| `resume-accept` | Same session/attempt/prefix, plus `resumeEventId` | At most the request's expiry |
| `resume-refuse` | Same session/attempt, `resumeEventId`, enumerated `reason` | At most the request's expiry |
| `resume-signal` | `offerEventId`, `sessionId`, `resumeEventId`, `ackEventId`, typed `signal` | At most 2 minutes |

Only the original recipient requests resume. Its retained size must be aligned to
the 16,372-byte payload boundary or equal the entire file size. `prefixDigest` is
SHA-256 over that prefix; the original full manifest remains authoritative. The
source independently verifies its complete file and requested prefix before
acknowledging. Refusal reasons are `source_missing`, `prefix_changed`, `unsupported`
and `storage_full`; refusal is neither cancellation nor delivery.

`attempt` is an integer from 1 through 4. Durable per-transfer journals refuse
duplicate-attempt substitutions and lower generations. The request event ID and
source acknowledgement event ID are separate fresh challenges. Both appear in
signaling and the v2 end frame. The channel label binds the acknowledgement ID too.
The source remains the sole offerer. The receiver freezes old checkpoint writes
when reserving a request and binds future writes to the authenticated pair before
opening a connection. A consumed pair cannot be reopened after reload.

The v1 completion receipt still binds the original accepted session and full file.
Prepared controls retain exact ciphertext across retry. Obsolete controls cannot
authorize a fresh connection. Pending cryptographic jobs exclude their whole
transfer from the [journal retirement](DIRECT_FILE_RECOVERY.md) transaction.

## Identity and confidentiality boundary

The codec checks structure and bindings; it does not prove that a device speaks
for a WebID. The application adapter must verify the current published signer,
authenticate and decrypt incoming DM envelopes, and pass the independently
verified principal into the transfer model. A claim in an appendable pod record
does not satisfy that requirement.

The outgoing adapter must use the existing protected DM transport and be
idempotent by event ID and exact control text. If an acknowledgement is lost,
it must retain/reuse the original encrypted envelope without advancing the ratchet
again. The new outbox's injected adapter contract is tested with controlled
doubles; production encryption/signaling integration remains milestone 2.

Require an explicit peer protocol version before publishing an offer. Host
readiness also requires the current identity, permission and conversation context.
Session-specific controls default to denied until the host supplies an admission
decision. Verify SDP/candidates against the accepted session before feeding them
to a peer connection. An unconfigured adapter has no raw HTTP or legacy fallback.

For room distribution, use per-recipient protected controls and independently
authenticated DTLS sessions. This avoids putting a shared file key on the pod.
Admission must bind each recipient to the signed room identity, current membership
revision, sender device and transfer. Recheck future serving when membership
changes; friendship alone is neither sufficient nor required. The actual room
admission adapter, key discovery and late-join policy remain milestone 4 work.

## Local custody and publication ordering

[The local store](../web/direct-file-store.js) separates `sources` and `controls`
in `proxion-direct-files-v1`, with additive receive checkpoint tables in schema
version 4, including the reconnect attempt journal. The source store verifies actual size, digest and
existing file-signature restrictions before its IndexedDB transaction commits.
Source manifests are immutable per transfer ID; exact reselection can repair
damaged cached bytes. Each transfer also binds one immutable
offer event; competing offer IDs are refused atomically. Metadata has its own
immutable event ID. Admission reads use a scope index rather than loading other
accounts or conversations.

[The outbox](../web/direct-file-outbox.js) follows this order:

1. Capture exact account/device/peer/epoch ownership and peer protocol support.
2. Require a committed local source for an offer or live source advertisement.
3. Persist the canonical pending control before handing it to the protected route.
4. Accept only the matching event acknowledgement. Persist `submitted` afterwards.
5. Retain pending metadata after refusal or a failed status write. Retry the same
   event and exact text; stop after account, device, epoch or capability changes.

`submitted` means metadata transport submission only. It is not a file receipt.
The initial limits are 10 retained sources and 128 controls per local scope.
Original-sender availability has an additional 16-report limit per transfer,
enforced atomically before control admission. An unchanged fresh report coalesces;
lease expiry never renews itself.
Admission is atomic and refuses new records at the limit without evicting old
pending work. The prototype supports confirmed source-copy removal, exact-file
reselection and visible quota refusals. Receive checkpoints reserve at most two
slots per scope and eight per account/device. Partial bytes are not verified files;
full-file save recovery still requires the original accepted session and complete
digest verification. Confirmed progress removal preserves control records.
Explicit missing-tail resume preserves the same file identity. Confirmed journal
reclamation archives settled authority without touching pending work or file
bytes. Sparse-range negotiation remains open.

Full local reset now includes the new store and the previously omitted room/DM
media-draft databases. It avoids creating absent databases and removes existing empty owned shells so
first-use schema initialization can run. It preserves other applications on the
same origin. It is
intentional erasure, not a recovery action. Browser eviction and device loss remain
the separate [GAP-06](OPEN_GAPS.md#gap-06) design boundary.

## Completion state model

[The pure model](../web/direct-file-state.js) separates metadata submission,
acceptance, channel opening, byte progress, verification, local storage failure,
recipient commit and sender delivery. An authenticated receipt must match the
accepted session, offer, transfer, conversation, recipient device, digest and size.

Only the endpoint persistence/history adapter may produce a local receive-commit
event, after verifying and committing the complete file. That event is not a wire
control and cannot be decoded from pod metadata. The model itself performs no
storage or authentication effects; integration must maintain this trust boundary.
Cancelled/declined/completed work cannot be revived by delayed controls. Accepted
session identity and duplicate-event tracking survive serialized state restoration.

## Evidence and remaining integration

The protocol/store/outbox/model tests cover file-body rejection, bounded metadata,
identity/time checks, account changes, local quota/refusal, exact retries,
transaction admission, source substitution, acknowledgement mismatch, missing
sources, completion rules and full local reset with real IndexedDB behavior.

`npm run smoke:direct-file-protocol` is a real two-context browser interoperability
probe. It validates browser-generated SDP/candidates with this codec and transfers
an exact file over a data-only channel into local IndexedDB, without capture or
HTTP attachment writes. It is not the application's authenticated DM/file journey.

The [per-transfer session controller](DIRECT_FILE_SESSION.md) now implements
bounded framing, explicit acceptance, byte verification and receipt ordering.
The protected DM transport and opt-in composer have signed-in Solid journeys
without pod payload writes, including explicit missing-tail resume after both
endpoints reload, confirmed journal compaction and archived replay suppression.
Explicit original-sender availability is implemented; recipient serving and
alternate-source recovery remain open.

For a Chrome-to-Firefox probe, set `PROXION_DIRECT_FILE_FIREFOX` to the Firefox
executable before running the smoke. Firefox data-only `sendrecv` SDP attributes
are supported; audio/video media lines remain refused.

Milestone 1 local verification is recorded in the
December 2 acceptance record (archived under the `docs-archive-2026-12-13` tag),
including source hashes, final test counts, both browser probe variants and the
remaining application integration boundaries.

## Version 4 streaming extension (`[proxion-direct-file:v4]`)

Files larger than `DIRECT_FILE_BYTES` (2 MiB) up to `DIRECT_STREAM_MAX_BYTES`
(2 TiB) use version 4 controls and a dedicated `proxion-direct-file-v4`
data channel (`web/direct-file-stream.js`) over the shared session controller
(`web/direct-file-session.js`), negotiated when both peers publish
`direct_file_stream_v: 1` in `signer.json`:

- Controls: `stream-offer` (carries `{ name, mime, size, blockSize, blockCount, rootDigest, kind, spoiler }`),
  `stream-accept` (`startBlock: 0`), `stream-resume` (`startBlock`, `attempt`),
  `stream-signal`, `stream-complete` (`rootDigest`, `size`), and `stream-cancel`.
- Block verification: 1 MiB blocks up to 2 GiB and 4 MiB blocks above 2 GiB up
  to 2 TiB, hashed with domain-separated SHA-256 (`0x00 || block` leaves,
  `0x01 || left || right` internal nodes) into `rootDigest`.
- Wire frames: `PXFM` (`0x5058464d`) transmits packed 32-byte block digests
  verified against `rootDigest` before any data frame is accepted; `PXFS`
  (`0x50584653`) transmits `(blockIndex, offsetInBlock, payloadLength)` slices.
  Senders send messages of at most 64 KiB whatever SCTP `maxMessageSize` the
  peer advertises (Chromium stalls on a stream of 256 KiB messages); receivers
  accept frames up to 256 KiB. Optional final-frame padding (`padToBytes`)
  applies on the direct path; `stream-end` JSON confirms completion.
- Custody: sender streams directly from `File.slice` or `NativeStreamSource`
  (`stream_source_*`) without copying file bytes into IndexedDB. Browser
  recipients write verified blocks to the OPFS file `<transferId>-<name>` after
  an upfront `navigator.storage.estimate()` headroom check: in place through a
  worker-held `FileSystemSyncAccessHandle` where available, otherwise through a
  writable. The user saves a copy with Download. Native recipients use the
  owner-gated 64-bit disk sink (`stream_sink_*` via
  `web/gateway-stream-bridge.js`). IndexedDB schema v6 retains only compact
  block cursors and completion markers (`store.streams`).

## Solid room direct-transfer extension (`[proxion-room-direct-file:v1]`)

Solid room offers and per-device sessions use a separate protocol domain
(`web/room-direct-file.js`, `web/room-direct-files.js`, `web/room-direct-file-io.js`)
so browser DM schemas and recovery tables stay immutable:

- Long Chat messages carry only validated `room-offer` metadata (`inline` up to
  2 MiB or `stream` above 2 MiB up to 2 TiB). Legacy `[proxion-attachment:v1]`
  room manifests remain readable without rewriting signed messages.
- Ephemeral peer controls (`room-request`, `room-grant`, `room-refuse`,
  `room-signal`, `room-complete`, `room-revoke`) use Ed25519 proofs under domain
  `proxion-room-direct-file-v1`, verified against each member's live published
  pod signer DID and the room owner's signed roster resource outside the
  append-writable chat container.
- Fair per-member fanout bounds concurrent sender uploads (default 3) and tracks
  verified completion per recipient device; one member's receipt never implies
  whole-room delivery. Mode-scoped routing and gateway-vs-recipient custody
  boundaries are enforced by `web/native-direct-file-policy.js`.

### Native gateway rooms

Native rooms use the same offers and controls with the gateway as the room
authority (`web/native-room-direct-io.js`, `_gateway_room_direct.py`):

- The offer is an ordinary room message, sealed with the room key in an
  encrypted room, so the gateway sees neither the file nor its name.
- Controls travel as the `room_direct_control` command. The gateway checks that
  sender and target are room members, stamps the sender's account and device,
  and passes the control to that one device: directly, or through the room's
  host to the target's gateway. It stores and queues nothing.
- Each control carries an Ed25519 proof by the sending device over a
  `native_room_direct_control` envelope; the receiver accepts it only when the
  signer is the device the gateway named, and only from a current member.
- Gateways advertise support with `room_direct_v: 1` in `registered`.

## Post-quantum channel layer (`+pq1`)

WebRTC encrypts data channels with DTLS, whose key exchange the browser chooses
and which is classical today. Recorded transfers would become readable once
large quantum computers exist. Devices that advertise `direct_file_pq_v: 1` in
their signer document therefore add a second key agreement inside the channel
(`pq-channel.js`), used by DM (inline and v4 streams), recipient recovery and
room transfers alike.

- **Negotiation.** The device holding the file creates the channel with the
  usual protocol plus the suffix `+pq1` when the downloading device has
  advertised the capability. A downloader always accepts a sealed channel and
  refuses an unsealed one from a device that has advertised it. The record of
  which devices advertised it (`pq-peers.js`) is sticky, so a failed or
  suppressed signer lookup cannot downgrade a later transfer.
- **Handshake.** The downloader sends `PXQ1 || pk` with a fresh `MLKEM1024-P384`
  (ML-KEM-1024 + P-384, 1665 B) public key; the holder answers `PXQ2 || ct` (1665 B).
  Both derive two AES-256-GCM keys, one per direction, with HKDF-SHA-384 over the
  `MLKEM1024-P384` shared secret, salted with SHA-384(channel label and protocol || pk || ct).
- **Frames.** Every existing frame (chunks, manifests, end frames, text) is
  sent as `PXE1 || AES-GCM(type || data)`, nonce = a 64-bit per-direction
  counter, associated data = the direction. Frames must arrive in counter order;
  any failure (tamper, replay, reorder, wrong binding) closes the channel, and
  the session fails as it would for a broken connection. Block verification
  against the Merkle root still runs on the decrypted frames.
- **What it covers.** File contents and frame metadata are unreadable to a
  recording of the channel unless ML-KEM-1024 and P-384 are both broken. IP addresses,
  timing and sizes remain visible to the network, as before. Signaling and
  offers travel in the existing protected controls.

The `MLKEM1024-P384` implementation (browser `pq-kem.js` over the pinned `pq.bundle.js`,
plus `proxion_messenger_core/pq_kem.py`) matches cross-language vectors and NIST ML-KEM
vectors in `web/test-vectors/pq-kem.json`.
