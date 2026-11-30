# REV-13: Visible profile and pairing states still bypass translations

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 13. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Move user-facing labels to existing/new translation keys and review dynamic text, not just data-i18n attributes or JSON completeness.

## Evidence and starting points

- `web/profile.js:78`
- `web/pairing.js:51`

Profile presence renders the raw protocol status, and several pairing progress labels are literal English strings instead of translation keys. JSON key parity cannot detect these strings.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Select Ukrainian and an RTL locale, exercise profile presence and applicable pairing states, and confirm translated labels and layout while preserving wire status values.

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

- 2026-11-30T14:33:02.991129+00:00: start: Localize dynamic profile presence and device pairing progress.

- 2026-11-30T14:34:04.171187+00:00: action: Fix a shared error-key mismatch exposed by i18n validation, then validate translated dynamic labels and pseudo-locale freshness.

- 2026-11-30T14:34:09.418878+00:00: verify: 48 focused tests passed; profile presence uses translated labels and seven pairing progress states use English/Ukrainian keys. i18n and pseudo-locale checks passed (14 existing draft-locale gap warnings), lint/whitespace passed. Corrected a shared error-key mismatch found by i18n. Evidence: artifacts/remediation/REV-13/.

- 2026-11-30T14:34:11.461704+00:00: commit: 73da5cfc15cf0909b763fcbd2b7f3d0b2c3140d2

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
