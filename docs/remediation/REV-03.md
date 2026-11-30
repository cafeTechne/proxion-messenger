# REV-03: Malformed saved preferences can prevent application startup

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 1. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Introduce bounded, type-checked preference readers with safe defaults and a recoverable notice. Repair only the corrupt preference, preserving account data and identity.

## Evidence and starting points

- `web/main.js:544`
- `web/main.js:2125`

A clean page has no uncaught errors. Malformed muted-thread JSON produces an uncaught parse error; an object stored for hidden DMs produces a non-iterable Set error. Both occur during main initialization.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Reload with invalid JSON, null, objects, oversized lists and denied preference reads. Core navigation/sign-in remains available and unrelated history/keys remain intact.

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

- 2026-11-30T14:21:45.958719+00:00: start: Implement bounded sidebar preference decoding, preserving identity and unrelated data.

- 2026-11-30T14:22:26.067314+00:00: verify: Focused frontend tests passed; three real Chromium startup cases reached sign-in without uncaught errors, preserving unrelated storage. Lint and whitespace passed. Evidence: artifacts/remediation/REV-03/.

- 2026-11-30T14:22:38.081399+00:00: commit: 8c83ce88315e16c022d6f3db515861dd23d018f8

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
