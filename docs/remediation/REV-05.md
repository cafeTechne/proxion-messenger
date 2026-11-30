# REV-05: Reset all local data wipes unrelated same-origin storage

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 3. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Define and enforce Proxion-owned key/database namespaces. State whether the operation covers one account or all Proxion accounts, and preserve unrelated origin data.

## Evidence and starting points

- `web/main.js:9231`

The unchanged reset function was executed in an isolated context with session/UI hooks stubbed. It removed an unrelated preference and an unrelated IndexedDB database because it clears all origin storage and enumerates every database.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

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

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:23:53.033161+00:00: start: Replace origin-wide reset with explicit Proxion storage ownership while preserving unrelated origin data.

- 2026-11-30T14:27:23.449225+00:00: verify: 40 focused tests passed, covering live owned databases, another account, unrelated and similarly named databases, unrelated OIDC keys, denied storage and incomplete enumeration. Lint/whitespace passed. Reset now clears committed owned rows rather than deleting every origin database. Evidence: artifacts/remediation/REV-05/.

- 2026-11-30T14:27:27.825633+00:00: commit: f7c9cb23e6730e2519131feb5c191712b5cd94fa

- 2026-11-30T14:56:30.643759+00:00: start: Ensure a blocked local reset cannot clear data through a late open after failure; update and verify the scoped reset contract.

- 2026-11-30T14:56:52.032373+00:00: verify: 23 focused tests passed for scoped reset, reset caller ordering and late blocked opens. Late successful handles now close without clearing stores after failure; lint/whitespace passed. The full-suite reset contract was also updated to assert scoped reset rather than origin-wide clear. Evidence: artifacts/remediation/REV-05/late-open.log.

- 2026-11-30T14:56:54.820175+00:00: commit: 6909c7f43692a1142ea490a9f44de09db73a57df

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
