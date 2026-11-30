# REV-04: Clear DM history reports success after a failed clear

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 2. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Return a confirmed transaction outcome, treat abort/error as failure, and only show success after commit. Keep the action retryable and distinguish local cache from remote data.

## Evidence and starting points

- `web/dmhistory.js:396`
- `web/main.js:2239`

The actual history clear function swallows a transaction failure and resolves normally while the saved record remains. The Settings handler always displays historyCleared afterward.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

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

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:22:38.112569+00:00: start: Make local history clearing acknowledge a committed transaction and preserve retry on storage failure.

- 2026-11-30T14:23:50.004615+00:00: verify: 67 focused tests passed, including refused transaction and rollback of an earlier clear when the second store fails. Caller checks account/view scope before acting and before feedback. Lint/whitespace passed. Evidence: artifacts/remediation/REV-04/.

- 2026-11-30T14:23:53.003003+00:00: commit: 23ed184e1adecf9f3e819270c6706c545de39289

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
