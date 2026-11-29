# REV-04: Clear DM history reports success after a failed clear

Status: planned. Created from the application review at `46d3ea2`.
Order: 2. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Return a confirmed transaction outcome, treat abort/error as failure, and only show success after commit. Keep the action retryable and distinguish local cache from remote data.

## Evidence and starting points

- `web/dmhistory.js:396`
- `web/main.js:2239`

The actual history clear function swallows a transaction failure and resolves normally while the saved record remains. The Settings handler always displays historyCleared afterward.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Inject open failure, transaction error/abort and normal success. Failure never displays a success toast; success verifies the intended stores are empty without deleting protocol recovery state.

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
