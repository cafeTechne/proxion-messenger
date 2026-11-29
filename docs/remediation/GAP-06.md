# GAP-06: Native media and local-history portability

Status: planned. Created from the application review at `46d3ea2`.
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

Not started. Resume from the first unchecked step. External evidence is never
marked complete from local fixtures alone.
