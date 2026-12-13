# Browser DM direct transfers

The browser default candidate connects the file picker, voice recorder, local
GIF tray and private forwarding to protected offers and WebRTC data channels.
Pods carry bounded encrypted control records. Files remain in device storage and
travel over the data channel. Release and deployed status are recorded in the
[rollout handoff](DIRECT_FILE_ROLLOUT_HANDOFF.md); a candidate build is not proof
of production promotion.

## Build and outgoing pause

A normal static build enables direct browser DM transfers without an environment
opt-in. Existing `PROXION_DIRECT_FILES=1` build commands remain compatible.

```sh
PROXION_PUBLIC_APP_URL=https://your-test-host/app/ \
  node web/scripts/build-web.mjs web /tmp/proxion-direct-build
```

`PROXION_DIRECT_FILES=0` pauses new outgoing offers. It preserves the receive
protocol, existing transfer cards, verified downloads, admitted metadata retries
and local save recovery. It does not switch new attachments to pod uploads.
Any other setting fails the build. Absent, conflicting or malformed runtime
markers also pause new offers. `build-info.json` records the mode and policy
version. Desktop/gateway attachment migration remains a separate contract.

Use primary Solid browser accounts, local DM history and a browser with WebRTC,
IndexedDB and the required cryptography. A ready client publishes version 1 on
its owner-controlled signer document. Disabling local history withdraws that
advertisement. A new send checks the peer's published version and exact device.
Source updates separately require `direct_file_availability_v: 1` on the peer's
current exact device. An older client's ordinary offer/transfer flow remains
available without source reports. Recipient recovery separately requires
`direct_file_recovery_v: 1` from the peer’s current exact device.
For a completed file with missing local bytes, **Recover file** requests permission
from the original recipient. **Allow recovery** requires confirmation and expires
within two minutes. Reload requires a fresh request and permission; retained
progress resumes under the new connection. **Stop recovery** withdraws the request
or permission. Restoring bytes preserves the original message, caption and
delivery. **Finish saving recovered file** retries a complete local save without
requiring the other person to retransmit.
An unsupported peer gets an explanation; the browser default does not fall back to
uploading the new file to a pod.

## User journey

1. Open a WebID DM and select a file, record a voice note or send an existing
   local GIF. The sender retains verified source bytes and an immutable offer
   before publishing control metadata. The current limit is 2 MiB.
2. The recipient sees an offer card, including when the conversation did not yet
   exist in their sidebar. Accept starts the connection; Decline refuses it.
   A normal document transfer requests no microphone or camera access.
3. Cards distinguish waiting, connecting, transferring, verifying, saved,
   delivered, declined, cancelled, expired and interrupted states. Cancel remains
   available while local save work is pending. Metadata publication is not delivery.
4. The recipient verifies and retains the complete file and readable local
   history before returning its exact completion receipt. A refused local save
   offers Retry and withholds the receipt; after reload, a complete retained
   download offers Finish saving. A sender history failure can be retried
   separately after delivery, without sending the bytes again.
5. Download reads verified local bytes. Forward from the message menu reads that
   local source and creates a fresh recipient-bound transfer. Voice-note forwards
   retain their audio kind and duration.
6. On an unfinished original-sender offer, **Update source availability** checks
   exact local bytes and reports a recent observation to the recipient. A lost
   acknowledgement offers **Retry source update** with the same encrypted event.
   Reports expire after at most 60 seconds, becoming unknown. The action neither
   accepts the file nor starts or resumes a connection. The sender can locate a
   missing source and report again. There are at most 16 reports per transfer;
   fresh unchanged reports coalesce without another journal row.

Cards use keyed DOM rows, plain-text filenames, named groups and live status.
Progress updates preserve focused controls. When an action disappears, focus moves
to that card's status. Unavailable actions stay hidden under the shared button
styles. Mobile users open the composer actions disclosure to select an attachment.

## Reload and custody boundary

The service reconstructs cards from this account/device's authenticated journals,
verified source and matching local history. A published, unaccepted offer can be
accepted after a sender reload without creating a second offer. Completed files
and voice playback survive reload on both sides. Late exact receipts update an
interrupted sender without requiring another reload. A saved recipient can retry
confirmation after a crash between local history commit and receipt creation.

After reload, the card says Interrupted and shows retained progress. Partial bytes
never become Saved. A complete verified checkpoint can Finish saving without
retransmission. **Resume download** on the recipient device requests a fresh
authenticated connection for the missing tail under the original offer and
accepted session. Both current devices must advertise resume support. The sender
can also explicitly Send again with a fresh transfer identity. Discard retained
progress requires confirmation and preserves control and saved-file records.
[Local source recovery](DIRECT_FILE_RECOVERY.md) now supports verified history
copies, exact-file reselection, extra transfer-copy removal, scoped cache usage
and bounded receive checkpoints.
Resume allows at most four attempts per transfer within the existing journal
limits. Reload never reopens a consumed negotiation; another explicit action
creates new connection identities. **Compact transfer journal** confirms explicit
retirement of settled metadata, preserving pending sends, checkpoints, saved files
and replay evidence. Reload restores recent completed cards; forwarding loads older
authority on demand. Explicit original-sender availability is implemented;
original-recipient recovery uses separately negotiated explicit per-request
consent and fresh connection identities. Room/native source eligibility remains
a separate milestone.
Bounds refuse further admission when full; they do not silently
evict retained sources. Device storage is not a pod backup.

## Verification

`npm run smoke:direct-file-ui` builds the unconfigured production default and signs two accounts into a
temporary Solid server. It uses the actual picker, keyboard acceptance, message
menu, recorder and GIF tray. It covers exact 2 MiB bytes, decline, cancellation,
reload, local storage refusal/retry, retained partial bytes, full-file save after
reload, damaged-progress cleanup, two repeated interruptions with both endpoints
reloading and only missing chunks retransferred, confirmed journal cleanup,
completed-card reload and forwarding after cleanup, file and voice forwarding, playable audio,
GIF rendering, capability withdrawal, unsupported-peer UX and scoped accessibility
checks. It also verifies availability after reload with missing source bytes,
exact reselection, real lease expiry, unchanged Accept focus and no implicit
download. It audits pod writes, including with text archiving enabled, and checks
that hidden controls remain absent from layout. The
December 2 local acceptance (archived under the `docs-archive-2026-12-13` tag) records
source hashes, completed checks, fixture repairs and remaining limits.
The later journal cleanup acceptance (archived under the `docs-archive-2026-12-13` tag)
records confirmed compaction, held-maintenance action checks and forwarding after
both endpoints reload.
The source-availability acceptance (archived under the `docs-archive-2026-12-13` tag)
adds exact-device capability negotiation, source repair, real report expiry and
encrypted report retry in Chromium and Firefox.

Run with `PROXION_CSS_ACP=1` for ACP and `PROXION_DIRECT_FILE_MOBILE=1` for a
390-pixel touch viewport. This journey is included in the required pod-session,
pod-required and ACP groups. See the acceptance record for exact completed checks.

The normal static build is also tested without the flag. Existing pod-backed
attachments, prepared sends, rooms, native DMs and legacy GIF-library sync retain
their existing behavior. Physical iOS/macOS/Linux and separate-network direct or
relay acceptance remain open. Room and native direct-file distribution follow
their separate roadmap milestones.

## References

- [Direct-transfer roadmap](DIRECT_FILE_TRANSFER_ROADMAP.md)
- [Control protocol and source store](DIRECT_FILE_PROTOCOL.md)
- [Data-only session controller](DIRECT_FILE_SESSION.md)
- [Protected DM control adapter](DIRECT_FILE_DM.md)
