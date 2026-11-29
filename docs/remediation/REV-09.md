# REV-09: Reentrant confirmation replacement can orphan a caller

Status: planned. Created from the application review at `46d3ea2`.
Order: 9. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Make replacement reentrancy-safe and define which request wins. Settle every displaced owner exactly once without clearing a newer owner's handlers.

## Evidence and starting points

- `web/dialogs.js:34`

If the displaced confirmation's cancellation callback opens another confirmation, an outer replacement can overwrite that new owner without settling it. The nested caller is neither confirmed nor cancelled.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Exercise replacement during onCancel/onConfirm, nested prompts and captured stale handlers. No owner remains pending after its dialog is replaced.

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
