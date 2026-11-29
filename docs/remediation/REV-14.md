# REV-14: Pages deployment is independent of successful application CI

Status: planned. Created from the application review at `46d3ea2`.
Order: 14. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Deploy the exact verified revision/artifact after required checks succeed. Preserve rollback and any configured approvals; record deployed source identity.

## Evidence and starting points

- `.github/workflows/pages.yml:30`
- `.github/workflows/ci.yml:1`

The Pages workflow builds and deploys directly on a matching main push. It does not depend on completion of the separate unit/browser CI workflow. Repository-side environment protection settings were not inspected.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

A deliberately failing check prevents deployment; the deployed revision and worker/assets match the tested revision. Evaluate actual environment protections rather than assuming their absence.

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
