# REV-14: Pages deployment is independent of successful application CI

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 14. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Deploy the exact verified revision/artifact after required checks succeed. Preserve rollback and any configured approvals; record deployed source identity.

## Evidence and starting points

- `.github/workflows/pages.yml:30`
- `.github/workflows/ci.yml:1`

The Pages workflow builds and deploys directly on a matching main push. It does not depend on completion of the separate unit/browser CI workflow. Repository-side environment protection settings were not inspected.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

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

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:34:11.494069+00:00: start: Gate Pages deployment on successful CI for the exact revision and check out that verified revision.

- 2026-11-30T14:35:06.580938+00:00: verify: Workflow YAML parsed; only completed CI push runs on main from this repository can deploy, checkout uses the successful run head_sha, and superseded revisions skip every publish step. Static build tests passed 11/11 after allowing their local child process. No deployment executed; GitHub environment/branch protections and a real workflow run remain external evidence. Reference: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run. Evidence: artifacts/remediation/REV-14/.

- 2026-11-30T14:35:09.959749+00:00: commit: d1be06aea7b795d1441377729ba33e701a965daa

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
