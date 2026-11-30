# REV-08: Required prompts accept empty submissions

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 8. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Validate in the shared submit path, preserve the prompt on invalid input, and expose an accessible field error. Keep Cancel distinct from an empty value.

## Evidence and starting points

- `web/dialogs.js:121`

The real required input is invalid, but requestSubmit resolves the prompt with an empty string. The form is novalidate and the submit handler does not check validity.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Required empty prompts remain open with focus/error feedback; valid submission and explicit cancellation each settle once.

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

- 2026-11-30T14:30:23.950763+00:00: start: Validate required prompt submissions and retain the prompt with an accessible error.

- 2026-11-30T14:31:22.314401+00:00: verify: 40 focused tests passed. Required empty submission keeps the prompt open with a role=alert error and focus, corrected submission resolves, optional empty remains distinct from Cancel, and stale handlers stay inert. Native validity is checked in the shared submit path. Lint/whitespace passed. Evidence: artifacts/remediation/REV-08/.

- 2026-11-30T14:31:24.390485+00:00: commit: 3359c93c451b481f78d2a01420cfca1b78b78f39

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
