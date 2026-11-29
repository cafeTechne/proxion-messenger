# REV-20: Locked dependencies have unresolved advisory entries

Status: planned. Created from the application review at `46d3ea2`.
Order: 20. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Triage exact affected APIs and execution conditions; update compatible versions, lock and rebuild shipped artifacts, then rerun functional gates. Do not blindly apply force fixes or suggested SDK downgrades.

## Evidence and starting points

- `web/package.json:81`
- `web/package-lock.json:1`

The full npm audit reports 25 affected dependency entries: 2 critical, 16 high, 6 moderate, 1 low. Production-only audit reports four entries: three moderate and one low, with no high/critical production entries in that scan. The critical entries are development/test tooling.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Document each advisory's applicability and resolution. No unresolved applicable critical/high toolchain issue remains without an explicit decision; the audited dependency graph must match shipped bundles.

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
