# REV-11: GIF favorites keep database upgrades blocked

Status: planned. Created from the application review at `46d3ea2`.
Order: 11. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Retire cached GIF connections on version change and handle blocked opens explicitly, with retry behavior and account ownership preserved.

## Evidence and starting points

- `web/gifs.js:27`

After saving a favorite, a version-change request for its real database is blocked because the cached connection does not close on versionchange.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

An upgrade/delete completes with an old connection open; a later favorite operation reopens the correct account database.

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
