# REV-05: Reset all local data wipes unrelated same-origin storage

Status: planned. Created from the application review at `46d3ea2`.
Order: 3. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Define and enforce Proxion-owned key/database namespaces. State whether the operation covers one account or all Proxion accounts, and preserve unrelated origin data.

## Evidence and starting points

- `web/main.js:9231`

The unchanged reset function was executed in an isolated context with session/UI hooks stubbed. It removed an unrelated preference and an unrelated IndexedDB database because it clears all origin storage and enumerates every database.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Seed unrelated app keys/databases plus two Proxion accounts. Reset affects exactly the documented Proxion scope and reports failed deletions honestly.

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
