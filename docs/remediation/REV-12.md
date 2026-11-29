# REV-12: npm check:solid-sdk points to a nonexistent file

Status: planned. Created from the application review at `46d3ea2`.
Order: 12. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Correct the npm script and test public build/test commands from their documented working directories.

## Evidence and starting points

- `web/package.json:10`
- `scripts/check_solid_sdk_versions.mjs:1`

The npm command fails with MODULE_NOT_FOUND under web/scripts. The checker exists under the root scripts directory and passes when run using that path.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

npm run check:solid-sdk from web succeeds and emits the same policy report as CI.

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
