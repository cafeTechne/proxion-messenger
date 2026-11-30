# GAP-06: Native media and local-history portability

Status: needs_design. Created from the application review at `46d3ea2`.
Order: 27. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Document retention/custody and browser recovery, then test storage eviction, device loss and restore without resetting prepared sends or ratchets.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

Native attachment bytes are retained on original primaries; linked devices may only have unavailable metadata. Device history, drafts and Saved snapshots are not automatically durable cross-device pod archives.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Document retention/custody and browser recovery, then test storage eviction, device loss and restore without resetting prepared sends or ratchets.

## Checkpoint protocol

Record task ID, current action and evidence path before each substantive action.
Ordinary functional tests and defensive remediation are in scope. Do not repeat
security demonstrations that were withheld by platform safeguards. A platform
restriction is distinct from a failed application test; record it without trying
to bypass it, finish independent work, and keep unfinished acceptance explicit.
No deployment, production messages, identity resets, prepared-send deletion or
physical/provider signoff is inferred from a local passing test.

## Execution record

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:59:59.966223+00:00: start: Document the supported custody/retention contract and verify clearing history does not erase prepared-send or protocol state; keep full device-loss recovery open.

## Supported custody contract and remaining design

The browser MVP keeps keys, prepared media and some decrypted history on the
original browser/device. Pod room discovery is recoverable from the pod; this
does not recover lost DM keys or media. Linked metadata is not a second file copy.
Clearing displayed DM history removes its cached text/files but retains protocol
tombstones and separate prepared-media records. Full local reset intentionally
removes all Proxion local account data; it cannot be used as a recovery step.

A new regression checks the clear-history boundary with real IndexedDB stores.
Existing native draft, ratchet-state and receipt coverage checks interruption,
reopen and account/device ownership. These are not a complete device-loss restore.
Browser key backup, custody transfer, retained-source export and restoration of
prepared sends require a versioned recovery format and product retention choices.
This gap remains needs_design after the local boundary checks; no crypto state
was reset, exported or replaced to manufacture a successful recovery result.

- 2026-11-30T15:01:22.218554+00:00: verify: 61 focused history/native-draft/ratchet-state tests passed. Added a real IndexedDB regression showing local history clear preserves protocol tombstones and separate prepared media. Documented original-primary custody and loss boundaries. Full browser key/media backup and device-loss restore remain unimplemented and require a recovery-format/retention design; no parity is claimed. Evidence: artifacts/remediation/GAP-06/.

- 2026-11-30T15:01:24.729644+00:00: commit: a1aaf70f5f1b522117d57c3f59999157473d7785

- 2026-11-30T15:01:24.762473+00:00: defer: Browser key/media backup, portable custody and complete device-loss restore need a versioned recovery design. Existing cache-clear preservation is verified; this does not implement restore.
