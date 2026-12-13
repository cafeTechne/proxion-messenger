# Local file recovery and retained download progress

These are local substeps of direct-transfer milestone 3. They extend the
[browser composer](DIRECT_FILE_UI.md). Source recovery and durable receive
checkpoints are implemented. Explicit reconnect now resumes the missing tail of
a retained prefix. Completed files can also be recovered from the original
recipient with explicit permission. Normal release attachment routes are unchanged.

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
accepted interrupted connection can use **Resume download** from the recipient's
device when both peers advertise reconnect support. **Send again** remains an
explicit new-transfer action.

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
copies does not compact that journal. **Compact transfer journal** explicitly
retires settled metadata under the rules below; it never clears cryptographic
state to bypass a limit.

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
nor a delivery confirmation. The recipient can explicitly resume from this prefix
or discard it. The sender can also explicitly send a fresh offer.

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
encrypted sends and ratchet state. Pending receipt/cancellation controls retain
their session owner until confirmation and exclude cleanup. Discarding a partial
file means its bytes must be transferred again; a later Resume can start from
zero under the original offer. Late confirmation after navigation or account
change cannot delete the old view's data.

Damaged chunk bytes or cursor fields remain visible as damaged progress; they do
not suppress other transfer cards or become downloadable files. Confirmed discard
uses the independently retained authenticated offer and unique own acceptance,
so cleanup does not depend on trusting a broken cursor. Missing or conflicting
authority still refuses deletion.

The database name remains `proxion-direct-files-v1`; its additive schema version
is now 6. `checkpoints` and `checkpoint_chunks` are separate from `sources`,
`controls` and `inbox`. `reconnects` retains consumed connection identities and
attempt ordering. `archives` and `replays` retain completed authority and bounded
transient-control fingerprints. Earlier upgrades preserve sources, checkpoints and
prepared/authenticated controls. Explicit full local-data reset clears these
tables too. Browser eviction and device loss can still remove endpoint bytes;
pods contain no backup of them.

## Resume a partial download

After reload or connection failure, the recipient can choose **Resume download**.
Both peers must advertise `direct_file_v: 1` and `direct_file_resume_v: 1` for their
current exact devices. The action verifies the retained prefix, keeps the original
offer and accepted session, and journals a new request before publication. If
progress was explicitly discarded, the original acceptance can reserve a new
empty checkpoint, subject to its ordinary quota.

The sender verifies its entire source against the original manifest and compares
the requested prefix digest with those exact bytes. A missing source or mismatched
prefix produces authenticated refusal feedback without cancelling the original
offer or confirming delivery. Exact source reselection and explicit progress
discard remain available for repair.

The request's event ID and the source acknowledgement's independently fresh event
ID bind a new connection. A bounded monotone attempt journal marks each connection
consumed before opening it. Reload never reopens an already consumed SDP/ICE
exchange. The next explicit Resume creates a fresh attempt, including after both
endpoints reload. Stale version-1 signals and earlier reconnect signals cannot
authorize or change the current connection.

Only the source creates the new offer description. The fresh data channel's
protocol is `proxion-direct-file-v2`; its label also binds the source acknowledgement
ID. The sender starts at the retained global chunk index. The recipient's assembler
starts with a snapshot of the prefix, appends only missing sequential chunks and
requires a generation-bound end frame. The complete reconstructed file must still
pass its full digest/signature checks, source/history commit and original-session
receipt. If every byte survived but the end did not, the fresh channel sends only
a new end frame.

There are at most four reconnect attempts per transfer, subject to the existing
control-journal limit. Negotiation controls expire within two minutes and cannot
outlive the original offer. A pending metadata submission can Retry its exact
control while its page owner is still alive. A page restart or expired request
needs a fresh attempt. Limits leave sources and checkpoints intact and explain
when a new offer is needed.

Old prepared control frames and ratchet recovery jobs remain retained. They are
never re-encrypted under an old event ID, reused as fresh signaling or silently
deleted. Control-journal capacity can refuse another attempt even before the
per-transfer limit. Explicit compaction can reclaim settled transfers only. This
substep implements a contiguous missing tail, not sparse range negotiation,
alternative sources, automatic reconnect loops or device-loss recovery.

Authenticated known controls that expired while offline still cross the durable
receive/ratchet boundary and are then consumed as historical metadata. They never
enter a new live session. This prevents expired SDP from stranding receive
recovery while preserving pending encrypted send jobs.

## Compact completed transfer records

The panel shows the selected contact's outgoing control count, this account/device's
incoming count and completed-summary usage. The outgoing limit remains 128 per
exact device pair; the incoming limit remains 256 per account/device.
**Compact transfer journal** requires confirmation and acts on this contact only,
including earlier peer devices. It preserves source files, local history and
unfinished work. It reports a no-op when there is nothing eligible.

A transfer must be cancelled, declined, completed by an exact accepted-session
receipt, or expired. Every own control must be submitted and every incoming control
applied. Any retained checkpoint, pending encrypted job or unfinished cryptographic
preparation excludes the whole transfer. Active transfers, history saves and
pending receipts/cancellations refuse peer maintenance. New sends and actions are
fenced while maintenance owns the peer; late confirmation after view/account
replacement cannot start deletion.

The transport first releases only already confirmed encrypted jobs whose exact
typed submission committed. Remaining frozen jobs and raw preparation IDs protect
their transfers. The final IndexedDB transaction rechecks the complete typed
snapshot and checkpoint ownership. Summary creation, live replay fingerprints,
hot-row deletion and reconnect-row retirement commit together. A changed row or
failed write preserves the original journal. Sources and history are separate
stores and are never deleted by compaction.

Completed summaries retain the original offer, acceptance and completion/end
controls, up to 16 anchors per transfer and 1,024 summaries per account/device.
Transient SDP, ICE, lease and reconnect bodies are replaced with canonical-text
SHA-256 fingerprints until their expiry, up to 4,096 live fingerprints per owner.
Expired fingerprints can be pruned during subsequent compaction. Anchor event IDs
remain immutable. Archived transfer IDs remain closed even after transient
fingerprints expire: authenticated replay completes receive recovery without
creating another offer or connection. Admission checks and retirement share the
same database transaction boundary.

## Forgetting finished transfers

Settings > Calls > **Forget finished transfers after** (1 hour, 1 day by default,
1 week; `proxion_transfer_retention`) runs the same compaction for every contact
with live journal rows, a minute after start and every ten minutes. Archived
transfers whose offer is older than the setting then lose their summary: the
offer text (file name, size, digest), the anchor records and the sender's cached
copy for Send again are deleted. Files saved in a chat stay. Until the original
offer expires, a tombstone with only the offer event ID, conversation ID and
expiry keeps a re-delivered control from reviving the transfer; after expiry the
decoder refuses such a control and the tombstone is deleted. Unexpired recovery
(repair) summaries wait for their own expiry. `direct-file-journal.test.js`,
`direct-files.test.js` and the `forget-finished` step of
`smoke_desktop_direct_dm.mjs` check that the name is gone from IndexedDB.

Reload restores up to 64 recent completed cards for the selected contact, plus
older archived transfers that still own a retained cache copy. Those older cards
keep occupied source slots reviewable and removable. Forward
loads older authority by exact transfer ID on demand and still verifies the full
local source/history bytes. Summary metadata alone never establishes current file
custody. Archive or replay capacity refuses cleanup without evicting pending work
or older authority; removing a transfer copy does not erase replay evidence.

## Report original-source availability

Before an unfinished offer completes, the original sender can choose **Update
source availability**. The service verifies a full matching cache or readable
history copy before reporting availability. A failed or missing verification
reports that this device could not verify the source; it does not cancel the
offer or erase bytes. History-only verification consumes no new cache slot.

Reports use the existing version-1 `lease` schema, with the exact original offer,
transfer, conversation and device principals. Each expires within 60 seconds of
creation and cannot outlive its offer. An available report is a recent observation,
not a delivery receipt or a promise that a device remains online. Expiry becomes
unknown. Receiving or checking a report never opens a connection, accepts a file,
consumes a reconnect attempt or changes a pending receipt/cancellation owner.

Both clients advertise `direct_file_availability_v: 1` alongside enabled
`direct_file_v: 1`. Before checking bytes or admitting a report, the sender freshly
verifies the exact peer device's capability. The protected transport rechecks it
before encryption. Older clients keep ordinary offers and transfers but do not
receive new reports: their partial lease UI could otherwise retain an expired
waiting-source state. A capability advertises software support, not online status.

The action is explicit. There is no timer-driven publication or background source
catalog. Repeated checks with an unchanged fresh report reuse it without another
control. Changed reports get monotone timestamps and fresh event IDs; stale replay
cannot replace a newer observation. There are at most 16 reports per exact
transfer/device-pair scope, enforced by the control-store transaction, so availability
alone cannot consume the 128-control journal. Existing acceptance, cancellation,
receipt and reconnect controls retain their own admission rules.

**Retry source update** preserves the original event and encrypted envelope after
a lost acknowledgement or reload. An expired pending report is never rewritten,
re-encrypted under its old ID or cleared from cryptographic recovery; a later
explicit check uses a fresh report within the same budget. Reports restore from
submitted outgoing controls or authenticated ready/applied incoming controls.
Unknown pending incoming metadata never establishes source availability.

Account, device, contact and initiating view own publication. The checked source
is verified again before positive publication, including when the bytes are in
history rather than the extra transfer cache. Active transfers, history saves,
pending end/receipt controls, reconnect negotiation and journal maintenance exclude
the action. Completed, archived, expired or cancelled offers cannot advertise new
version-1 leases. The UI preserves an already submitted offer's status after a
missing-source reload and shows previous resume failures as previous attempts.

## Source availability work sequence

1. **Implemented:** connect the existing version-1 sender lease to verified local sources and the
   offer cards. Use an explicit action, a maximum 60-second report and no periodic
   pod writes. A report is an observation, not delivery, authorization to serve
   someone else, or a promise that a browser remains online.
2. **Implemented:** preserve exact pending publication identity, restore authenticated reports
   across reload and show expiry as unknown. Keep byte-session state independent
   so checking availability cannot consume a reconnect attempt or replace a
   pending receipt/cancellation owner. Verify history-only sources without
   allocating another cache slot.
3. **Implemented locally:** recipient serving uses an explicit, revocable grant bound to
   the original offer, verified manifest, source device and intended downloader.
   A digest alone cannot authorize a third party. Define a versioned request and
   connection identity and durable consent/revocation before serving bytes.
   Archived offers remain closed; new serving authority must not reopen an old
   session or change an original completion receipt.
   Start with recovery by the other original DM participant. Require a saved
   original receipt and matching local bytes, then explicit source-device consent
   for one requester. Persist a new request/grant identity outside the closed
   transfer journal before advertising it. Use bounded grant lifetime, serving
   slots and fresh connection generations. Revocation, expiry or account change
   stops future serving. Restoring bytes must preserve the original message ID,
   author, edits and completion receipt. Third-party/room eligibility remains in
   the room membership milestone.
4. Exercise alternate-source recovery with exact retained prefixes, source loss,
   consent withdrawal and both endpoint reloads before completing milestone 3.
   Keep room membership and native migration in their existing milestones.

## Remaining sequence

### Recipient-approved recovery

The original sender can choose **Recover file** when a completed file has lost
its verified local copies. The original recipient sees a request on that file's
card. **Allow recovery** asks for explicit confirmation; **Decline** refuses it.
Each request is restricted to the two original devices and the exact original
offer, manifest and completion receipt. The confirmation carries the displayed
request identity, so an older dialog cannot approve a replacement request.

Recovery negotiates `direct_file_recovery_v: 1` alongside `direct_file_v: 1`.
Version-3 controls use a fresh request/transfer identity and a fresh grant. They
travel through the existing signed, encrypted DM outbox, with exact frozen retry
after a lost acknowledgement. The completed original journal stays closed.
No replacement original offer, acceptance, chat message or delivery receipt is
published. The existing resumed data-channel controller handles a reversed
internal session; only version-3 recovery controls appear on the wire.

Permission lasts at most two minutes. Each original file/device pair permits
four requests. Each account/device permits two active recovery slots, eight
retained recovery checkpoints and 4,096 bounded request descriptors. Requests,
consent and slot reservation commit atomically with their pending controls.
Source consent requires authenticated original completion evidence and an exact
verified source copy. Missing or changed bytes produce a refusal without opening
a connection. **Locate original file** is also available to an eligible recipient
who needs to reselect the exact source.

A granted connection is durably consumed before it opens. Reload never
automatically reopens it or reapproves serving. An interrupted recovery requires
a new request and permission, retaining its verified ordered prefix. Only the
missing tail crosses the new data channel. **Stop recovery**, permission expiry,
account change or local history invalidation stops future serving. Stop does not
erase pending encrypted send ownership. **Discard recovery progress** requires
confirmation and removes only recovery bytes after stopping the request.

The receiver verifies the complete file before a history transaction attaches
its bytes to the latest original record. That transaction preserves the message
ID, author, current caption, edits, delivery and other record fields. It rejects
foreign manifests and ownership, deletion tombstones, clear, history opt-out,
and account changes. Actions and delayed confirmations are fenced to their
initiating view; an established transfer can continue across conversation
navigation. A full verified checkpoint survives
history failure; **Finish saving recovered file** can save it locally after the
grant expires without sending expired metadata.

Schema 6 adds separate recovery descriptors, checkpoints and chunks, and an
original-reference index for recovery archives. Earlier sources, pending controls,
checkpoints and completion archives remain intact. Compaction retains all
unfinished recovery owners and archives settled recovery controls only after
expiry. Recovery summaries do not displace original file cards in the recent
window. Hot recovery references keep an older original card reachable for review
and cleanup even outside that window.

1. **Completed locally:** verified history sources, exact-file reselection,
   explicit extra-copy removal, scoped cache usage and atomic admission.
2. **Completed locally:** durable receive prefixes, full-file save recovery after
   reload, separate checkpoint quotas and confirmed damaged-progress cleanup.
3. **Implemented:** authenticated bounded reconnect generations and explicit
   missing-tail resume with one original offer, acceptance and saved file.
4. **Implemented:** bounded control-journal retirement/compaction that preserves unfinished
   prepared sends, ratchet ownership and durable replay evidence.
5. **Implemented:** explicit original-sender availability, bounded reports and
   expiry.
6. **Implemented locally:** explicit recipient recovery, durable per-request
   consent, revocation, missing-tail resume and preservation of original history.
   Physical-device and separate-network acceptance,
   room distribution and native migration retain their existing roadmap gates.

The version-1 offer/acceptance/receipt schemas are unchanged. Reconnect uses a
separately versioned metadata extension. Original-sender leases are implemented;
recipient grants use the separate version-3 exchange. Sparse ranges remain open,
and browser-default release progress is tracked in the
[rollout handoff](DIRECT_FILE_ROLLOUT_HANDOFF.md).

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

The reconnect journey interrupts the same accepted file twice and reloads both
endpoints each time. It verifies fresh connection identities, first transmitted
indices 4 and 7, exactly the missing payload size, one offer/acceptance, one saved
message and the original session receipt. The protected transport probe also
reloads both endpoints and resumes retained bytes in Chromium and Firefox.

The [December 2 local acceptance](acceptance/direct-file-recovery-2026-12-02.json)
records source hashes, all completed checks, corrected-case replays and remaining
milestone boundaries.

The [December 3 received-progress acceptance](acceptance/direct-file-checkpoints-2026-12-03.json)
records the checkpoint implementation at `49631af`: 42 added tests, 3,839 passing
frontend tests in normal and shuffled order, all 37 required browser cases with
passing results, and final desktop/mobile-width/ACP UI plus Firefox protected
transport evidence. It retains the original failures and their full-case replays.

The [explicit resume acceptance](acceptance/direct-file-resume-2026-12-03.json)
records `c49986b` and its final ownership guard `667af88`: 41 further tests and
3,880 passing frontend tests in both orders.
All 37 required browser cases pass through the groups and complete native replay.
Final composer variants and protected Firefox transport verify missing-tail resume
after both endpoints reload. That checkpoint left journal compaction and
alternative sources open.

The [journal cleanup acceptance](acceptance/direct-file-journal-2026-12-03.json)
records the next substep, with 28 further tests and 3,908 passing frontend tests.
The journal tests fill capacity, protect prepared sends and checkpoints, inject a
later write failure to prove complete rollback, reject changed event identities
and restore older forwarding authority on demand. Signed-in UI journeys confirm
cleanup, hold maintenance to verify action disabling, reload both endpoints and
forward a saved voice note. Alternative sources remain the next milestone 3 task.

The [source-availability acceptance](acceptance/direct-file-availability-2026-12-03.json)
records 29 further tests and 3,937 passing frontend tests. It covers participant
and capability checks, monotone observations, expiry, exact pending retry,
history-only verification, caller-view changes and concurrent report-budget
admission. Signed-in browser journeys check real 60-second expiry without losing
Accept focus, missing-source reload/reselection and exact encrypted source-report
retry after sender reload. Recipient serving and alternate-source recovery remain
the next implementation step.

The recipient-recovery acceptance extends the same signed-in UI journey: remove
the sender's file bytes from an archived original, cancel the first confirmation,
approve recovery, interrupt after four chunks, reload both endpoints, request
fresh permission and resume at chunk four. It checks exact bytes, the edited
caption, original author and delivery, one original message, accessible cards and
metadata-only pod writes. The protected transport probe also exercises reverse
recovery with Firefox as the serving recipient. Unit tests cover atomic consent,
last-slot races, upgrades from schema 5, exact encrypted retry, late permission
after Stop, corrupted prefixes, local save failure and older recovery owners
outside the recent-card window.

The [recipient recovery acceptance](acceptance/direct-file-repair-2026-12-03.json)
records 43 added tests, 3,980 passing frontend tests in both orders, all 37
required browser cases, desktop/mobile-width/ACP UI recovery and Firefox reverse
transport under WAC and ACP. It preserves the initial reload-wait fixture failure
and the successful complete replay. The opt-in rollout and physical-device,
provider and separate-network gates remain unchanged.

Finish saving is immediately available after recovery history storage refusal.
A live grant retries local commit and then its recovery confirmation; an expired
grant saves only locally. The browser journey injects an actual file-store quota
refusal and finishes saving before the grant expires.
