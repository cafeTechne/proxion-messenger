# REV-09: Reentrant confirmation replacement can orphan a caller

Status: committed_pending_final_acceptance. Created from the application review at `46d3ea2`.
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

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:31:24.421857+00:00: start: Keep the most recently requested confirmation during reentrant replacement and settle every displaced caller.

- 2026-11-30T14:31:36.516442+00:00: verify: 41 focused tests passed. Synchronous nested replacement remains visible, old and displaced outer callers cancel exactly once, and captured old handlers cannot run actions or dismiss the new owner. Lint/whitespace passed. Evidence: artifacts/remediation/REV-09/.

- 2026-11-30T14:31:38.706279+00:00: commit: de4b83c5f93397a61ba6f90a68b0170cb57ea6a1
