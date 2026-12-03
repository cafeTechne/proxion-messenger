# Local source recovery and transfer-cache retention

This is the first local checkpoint of direct-transfer milestone 3. It extends
the opt-in [browser composer](DIRECT_FILE_UI.md). Accepted-connection and partial
range resume remain open; normal release attachment routes are unchanged.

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

## Remaining sequence

1. **Completed locally:** verified history sources, exact-file reselection,
   explicit extra-copy removal, scoped cache usage and atomic admission.
2. **Next:** persist partial receive checkpoints and introduce authenticated,
   bounded reconnect generations bound to the original offer and accepted device.
   Reject stale signaling, changed files and mismatched ranges/receipts. Keep exact
   prepared control retries and one delivered history record. Retention/compaction
   must preserve unfinished controls and durable replay evidence.
3. **Later in this milestone:** explicit source availability and optional recipient
   serving/failover consent. Physical-device and separate-network acceptance,
   room distribution and native migration retain their existing roadmap gates.

The current version-1 control schema is unchanged. There is no implementation of
partial range resume, new negotiation generations or source leases in this
checkpoint. Those require their own protocol tests and browser interruption
journeys before enabling another route.

## Verification

The source-store tests cover atomic admission under capacity and concurrent last
slot pressure, immutable collisions, exact byte repair and scoped inventories.
Application tests cover history substitution, cleanup refusal, account/view
changes, reselection and receipt/save protection. Forwarding adapter tests hold
restoration and verify that a stale view or changed manifest cannot supply bytes.

`npm run smoke:direct-file-ui` exercises the real removal confirmation and file
picker, preserves download/forward/reload from history, rejects a same-size wrong
file, restores a missing unaccepted source without a duplicate offer, fills the
cache and recovers a slot. It retains the file, voice, GIF, receipt and metadata-only
pod audit. Run with `PROXION_CSS_ACP=1` or `PROXION_DIRECT_FILE_MOBILE=1` for the
other local browser variants. Acceptance evidence is recorded separately from
physical device and live-provider signoff.

The [December 2 local acceptance](acceptance/direct-file-recovery-2026-12-02.json)
records source hashes, all completed checks, corrected-case replays and remaining
milestone boundaries.
