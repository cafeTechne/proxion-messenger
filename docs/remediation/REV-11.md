# REV-11: GIF favorites keep database upgrades blocked

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 11. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Retire cached GIF connections on version change and handle blocked opens explicitly, with retry behavior and account ownership preserved.

## Evidence and starting points

- `web/gifs.js:27`

After saving a favorite, a version-change request for its real database is blocked because the cached connection does not close on versionchange.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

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

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:32:15.246619+00:00: start: Retire cached GIF database connections on version change and handle blocked opens.

- 2026-11-30T14:32:45.837191+00:00: verify: 28 focused tests passed. A live cached favorites connection releases on database deletion and the same module opens a fresh tray afterwards. Blocked opens reject and late handles close; account-change handles also close. Lint/whitespace passed. Evidence: artifacts/remediation/REV-11/.

- 2026-11-30T14:32:48.588472+00:00: commit: 91ca69164a22c88077c7ffb8b4668b46dda61943

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
