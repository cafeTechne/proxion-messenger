# REV-07: Failed tab takeover leaves Use here permanently disabled

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 7. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Handle false/rejected results in the host and notice, restore the action when appropriate, and preserve the one-active-tab invariant.

## Evidence and starting points

- `web/tablock.js:267`
- `web/main.js:9765`

When the takeover callback returns false, the button stays disabled with the switching label. A second click cannot retry. The host also ignores the takeover result.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Refused/failed lock acquisition shows a retryable notice; successful takeover still waits for handoff and never runs two ratchets concurrently.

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

- 2026-11-30T14:29:44.267459+00:00: start: Make unsuccessful tab takeover retryable without allowing a second active app.

- 2026-11-30T14:30:21.450654+00:00: verify: 34 focused tests passed: false/rejected takeover re-enables retry, successful retry stays busy until leadership boot, and existing lock handoff tests preserve one leader. Lint/whitespace passed. Browser smoke retained for final batch. Evidence: artifacts/remediation/REV-07/.

- 2026-11-30T14:30:23.917171+00:00: commit: 4dca7663303c390adfde0d7312cb5ef5c7489a60

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
