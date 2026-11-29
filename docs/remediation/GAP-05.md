# GAP-05: Room administration and voice parity

Status: planned. Created from the application review at `46d3ea2`.
Order: 26. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Choose explicit MVP scope and implement only required parity with authorization and cross-device acceptance.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

Pod-room scheduling/disappearing and room voice are gated; broader bans/ownership transfer are not general pod-room features.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Choose explicit MVP scope and implement only required parity with authorization and cross-device acceptance.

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
