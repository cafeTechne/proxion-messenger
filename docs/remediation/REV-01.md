# REV-01: Browser backup and recovery controls call unavailable gateway endpoints

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 4. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Choose a supported browser recovery design. Until implemented, gate gateway-only controls and explain the actual recovery/storage boundary without promising a downloadable kit.

## Evidence and starting points

- `web/transport.js:147`
- `web/index.html:808`
- `web/recovery.js:106`

Applying browser transport gating to the real page leaves Backup, Verify and Restore exposed. Their implementation calls /backup or /restore; the static browser deployment has neither endpoint.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Authenticated browser Settings must offer only working operations. Gateway backup/verify/restore must continue working; browser local-data recovery needs its own end-to-end acceptance.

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

- 2026-11-30T14:27:27.856937+00:00: start: Gate gateway backup and restore controls in the browser and explain browser recovery boundaries.

- 2026-11-30T14:28:22.478857+00:00: verify: 138 focused tests passed before the added host-disabled regression; gateway recovery remains covered. Browser controls/onboarding and reminder now require the recovery capability, and Settings explains the browser key/history boundary. Lint/whitespace passed. Browser key backup itself remains a product gap, not implemented by this gate. Evidence: artifacts/remediation/REV-01/.

- 2026-11-30T14:28:26.214780+00:00: commit: c7a3ed98ebb0facea55438d4cef0d2e1966f5633

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
