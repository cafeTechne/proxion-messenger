# Local file recovery and retained download progress

These are local substeps of direct-transfer milestone 3. They extend the opt-in
[browser composer](DIRECT_FILE_UI.md). Source recovery and durable receive
checkpoints are implemented. Reconnecting a partial download and missing-range
resume remain open; normal release attachment routes are unchanged.

## Restore a missing source

The service first checks this account/device's transfer copy. If it is missing or
damaged, the service can use the file already retained in local chat history.
History must match the exact offer, author, conversation, filename, type, size,
digest and voice metadata. The helper decodes bounded canonical base64, rejects
blocked file signatures and verifies the complete SHA-256 digest. A history marker
without its verified bytes is not a usable source.

Download and explicit Forward can use that verified history copy without adding
another cache entry. Completed recipient cards remain Saved after an extra copy
is removed and the browser reloads. Forward loads the authoritative transfer
record when selected, including when history appears before the transfer panel
finishes restoring. This avoids an intermittently missing Forward action after
reload while retaining full source verification before sending.

If a sender has neither copy, **Locate original file** opens a file picker for
that transfer. The selected contents must match the original size and digest;
renaming the file is allowed. The original manifest and control IDs stay fixed.
Reselection neither publishes another offer nor establishes delivery. A waiting,
unaccepted offer can subsequently complete under its original identity. An
accepted interrupted connection still needs an explicit fresh **Send again**.

File selection is owned by the initiating account, device, conversation and view.
Late picker results after navigation or account replacement do not retain or send
the chosen file. Exact reselection can repair damaged cache bytes while preserving
the immutable manifest and existing control submission state.

## Review and remove extra copies

The transfer panel shows the count and logical file size of this device's transfer
cache for the selected contact. The limit is ten retained sources per exact
account/device/peer-device scope, with the existing 2 MiB file limit. The displayed
total can include earlier primary devices of the same contact; the limit applies
separately to each scope. Other accounts, devices and contacts are excluded.

**Remove transfer copy** requires confirmation. It removes the extra source-store
entry and frees its admission slot. It does not erase the chat attachment, delete
other people's copies or touch control records and prepared encrypted sends.
Completed files require a verified readable history copy before cache removal.
The service rechecks that copy after confirmation. For an ended transfer without
history, confirmation explains that the source may be the last local copy and
offers the opportunity to download it first.

Active transfers, pending local history saves and unconfirmed receipt/cancellation
controls cannot be cleaned up. Failed removal preserves the source. No automatic
eviction policy removes accepted or pending work. Logical cache size is not a
measurement of physical disk space reclaimed: history retains its own file, and
browser Blob storage can share backing data.

## Admission and capacity

Source retention and immutable offer retention now commit in one IndexedDB
transaction. A full metadata journal cannot consume an orphan source slot, and a
full source cache cannot leave a new offer. A colliding transfer ID preserves the
original source rather than deleting it as rollback. Exact offer replay preserves
its submitted state.

A full source cache points to explicit removal of an unused transfer copy. A full
control journal has its own message and preserves existing work. Clearing file
copies does not compact that journal. Bounded control retention/compaction remains
part of milestone 3; do not clear cryptographic state to bypass its limit.

## Retain received progress

Before publishing acceptance, the recipient stores the original session ID,
immutable offer and pending acceptance in one IndexedDB transaction. This requires
an exact authenticated incoming offer whose protected receive state is ready or
applied. A changed offer, account, device, conversation or acceptance cannot claim
an existing checkpoint.

Each ordered data-channel chunk commits with its progress cursor in the same
transaction. Progress advances only after that transaction succeeds. A failed
write interrupts the transfer and cannot produce a receipt. Chunk bytes are
snapshotted before asynchronous hashing and storage. A repeated identical chunk
does not count twice; changed replay, gaps and different sessions are refused.
Local chunk hashes detect damaged retained bytes. They do not authenticate a
partial file against the complete offer's digest.

Reload reconstructs the accepted session from this device's control journal and
shows the retained byte count. A partial checkpoint is neither a saved attachment
nor a delivery confirmation. This substep does not reconnect or request missing
ranges. The sender can explicitly send a fresh offer. The old checkpoint remains
available for review and explicit cleanup.

After the exact end frame arrives, the complete retained file must match the
manifest size, digest and existing file-signature restrictions. Only then is the
checkpoint marked complete. If the subsequent source/history save fails, the
complete checkpoint survives reload. **Finish saving** verifies those bytes again,
commits the source and readable local history, then publishes a receipt bound to
the original offer and accepted session. No new offer or retransmission is needed.
An existing pending receipt is retried with its original event identity. A fully
received file can finish saving after offer expiry, but no expired receipt is
published. Cancelled or declined transfers cannot be revived by this action.

Temporary checkpoint bytes are removed after the source and history commit. A
cleanup failure retains the temporary work without undoing actual file custody.
Restoration can finish that cleanup when the verified saved file is readable.
Account replacement, disabled history or cancellation fences late writes and
receipt creation. Disposing a live session preserves its checkpoint presentation.

## Checkpoint capacity and explicit discard

At most two unfinished downloads are retained per exact account/device/peer-device
scope, and eight across all contacts for one account/device. Each is bounded by
the existing 2 MiB file limit. The panel shows this count separately from the
ten-source transfer cache. Admission reserves the acceptance and checkpoint
atomically; a losing concurrent admission leaves neither a checkpoint nor an
acceptance. Full checkpoint storage has its own visible explanation. It does not
silently evict pending work.

**Discard retained progress** requires confirmation and is unavailable during a
live receive or save. It removes only that checkpoint's header and chunks. It
preserves saved chat files, sources, offers, acceptance, receipts, prepared
encrypted sends and ratchet state. Discarding a partial file means it must be
sent again until missing-range resume is implemented. Late confirmation after
navigation or account change cannot delete the old view's data.

Damaged chunk bytes or cursor fields remain visible as damaged progress; they do
not suppress other transfer cards or become downloadable files. Confirmed discard
uses the independently retained authenticated offer and unique own acceptance,
so cleanup does not depend on trusting a broken cursor. Missing or conflicting
authority still refuses deletion.

The database name remains `proxion-direct-files-v1`; its additive schema version
is now 3. `checkpoints` and `checkpoint_chunks` are separate from `sources`,
`controls` and `inbox`. Version 1 and 2 upgrades preserve existing sources and
prepared/authenticated controls. Explicit full local-data reset also clears the
new stores. Browser eviction and device loss can still remove endpoint bytes;
pods contain no backup of them.

## Remaining sequence

1. **Completed locally:** verified history sources, exact-file reselection,
   explicit extra-copy removal, scoped cache usage and atomic admission.
2. **Completed locally:** durable receive prefixes, full-file save recovery after
   reload, separate checkpoint quotas and confirmed damaged-progress cleanup.
3. **Next:** introduce authenticated, bounded reconnect generations bound to the
   original offer and accepted device.
   Reject stale signaling, changed files and mismatched ranges/receipts. Keep exact
   prepared control retries and one delivered history record. Retention/compaction
   must preserve unfinished controls and durable replay evidence.
4. **Later in this milestone:** explicit source availability and optional recipient
   serving/failover consent. Physical-device and separate-network acceptance,
   room distribution and native migration retain their existing roadmap gates.

The current version-1 control schema is unchanged. There is no implementation of
partial range resume, new negotiation generations or source leases yet. A new
negotiation generation must bind a fresh connection identity and retire obsolete
prepared signaling safely; replaying an old SDP is not a resume protocol. These
require separate protocol tests and interruption journeys before enabling another
route.

## Verification

The source-store tests cover atomic admission under capacity and concurrent last
slot pressure, immutable collisions, exact byte repair and scoped inventories.
Application tests cover history substitution, cleanup refusal, account/view
changes, reselection and receipt/save protection. Forwarding adapter tests hold
restoration and verify that a stale view or changed manifest cannot supply bytes.
Checkpoint tests use real IndexedDB transactions for atomic acceptance/chunk
admission, abort rollback, last-slot races, additive migration, ownership, replay,
corruption, expiry, complete-file verification and reset. Controller tests hold
chunk/end commits and cancel or change the account before releasing them.

`npm run smoke:direct-file-ui` exercises the real removal confirmation and file
picker, preserves download/forward/reload from history, rejects a same-size wrong
file, restores a missing unaccepted source without a duplicate offer, fills the
cache and recovers a slot. It retains the file, voice, GIF, receipt and metadata-only
pod audit. It also interrupts a real data channel, reloads with an exact retained
prefix, damages that cursor and confirms scoped cleanup. A separate history
refusal/reload journey uses Finish saving and verifies the original session's
receipt. Run with `PROXION_CSS_ACP=1` or `PROXION_DIRECT_FILE_MOBILE=1` for the
other local browser variants. Acceptance evidence is recorded separately from
physical device and live-provider signoff.

The [December 2 local acceptance](acceptance/direct-file-recovery-2026-12-02.json)
records source hashes, all completed checks, corrected-case replays and remaining
milestone boundaries.

The [December 3 received-progress acceptance](acceptance/direct-file-checkpoints-2026-12-03.json)
records the checkpoint implementation at `49631af`: 42 added tests, 3,839 passing
frontend tests in normal and shuffled order, all 37 required browser cases with
passing results, and final desktop/mobile-width/ACP UI plus Firefox protected
transport evidence. It retains the original failures and their full-case replays.
