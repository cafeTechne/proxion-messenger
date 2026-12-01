# REV-22: Retained inbox entries can hide later deliveries

Status: committed_pending_final_acceptance. Created from follow-up inspection after locale completion.
Order: 34. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Keep per-read limits and malformed-resource preservation while ensuring repeated
reads reach later DM, call, room-join and friend-request entries. Scope read
progress to the current account and inbox.

## Starting point

`web/podio.js` always reads the first 200 listed resources. Unreadable resources
remain for retry and diagnostics, so a stable prefix can consume every read.
A bounded regression must establish whether a later valid entry is ever reached.

## Steps

- [ ] Reproduce the later-entry failure with bounded local tests.
- [ ] Implement fair bounded reads, preserving resources and account ownership.
- [ ] Cover listing changes, independent inboxes and account changes.
- [ ] Run focused tests and affected browser/provider journeys.
- [ ] Record results and commit before advancing to another finding.

## Checkpoint protocol

Record the current action before changes. Keep focused verification separate
from deployed/provider and physical-device signoff. Do not erase malformed
objects or reset identities, ratchets or prepared sends to obtain a passing test.

## Execution record

## Findings and implementation

Six cases failed before the fix: four shared drop-box kinds, standard Solid
invitation backlog progress, and standard invitation results crossing an account
switch. A seventh regression then caught the shared reader returning earlier
rows when its final item failed after the account changed.

Both readers now select a bounded window in stable URL order and reserve the
last URL for the next read. An anchor survives reordered listings and removed
prefixes; overlapping reads reserve different windows. Shared drop-box cursors
are scoped by account and inbox, while the standard notification cursor also
tracks its session. Final ownership checks discard an entire stale batch,
including when the last resource fails. Existing 200/100-item and body limits
remain. No retained resource is removed by the reader.

Regression coverage includes empty, malformed, denied, unavailable and oversized
items, changed listings, concurrent reads and account changes. Disposable WAC
and ACP servers both verified that a valid entry after 220 empty objects is
reached and the empty objects remain readable. The explicit live integration
command now includes these cases.

Not started. Resume from the first unchecked step.

- 2026-12-01T02:12:08.352986+00:00: start: Test whether repeated capped inbox reads ever reach a valid entry after retained empty resources. Cover DMs, call signals, joins and friend requests before changing implementation.

- 2026-12-01T02:15:09.398613+00:00: action: Four regression cases confirm later DM/call/join/friend entries remain unread across repeated bounded polls. Check the same first-page cap in standard Solid invitation notifications, then share a stable rotating selection while preserving account checks and resource caps.

- 2026-12-01T02:19:41.580496+00:00: action: Shared drop-box and standard invitation reads now rotate bounded URL windows. All six initially failing cases pass; expanded tests cover changed ordering, removed prefixes, independent inboxes, unavailable listings, overlapping reads and account switches. Validate real WAC/ACP backlogs and the full frontend/browser gates.

- 2026-12-01T02:20:57.866453+00:00: action: A new regression confirms a second read bug: if the final item fails after an account switch, earlier rows from the old account escape the shared reader. Add a final ownership check before returning any batch; keep the failing reproduction.

- 2026-12-01T02:22:48.382675+00:00: verify: Seven initially failing regression cases are now fixed: repeated-read starvation in four drop-box kinds and standard invitations, plus stale account results in standard and shared readers (including final-item failure). 87 focused checks and the full frontend suite passed (3311 passed, 66 optional skips); both real WAC/ACP backlog tests passed. Lint/i18n/build/whitespace passed. Complete required browser/provider regressions continue in the background and are not yet final acceptance. Evidence: artifacts/remediation/REV-22/.

- 2026-12-01T02:22:53.959776+00:00: commit: 226521b39d86c61f5226e9c550d2ee86aeb9726c
