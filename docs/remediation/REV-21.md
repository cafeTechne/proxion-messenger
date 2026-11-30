# REV-21: Public capability wording still exceeds the verified browser surface

Status: committed_pending_final_acceptance. Created from the application review at `46d3ea2`.
Order: 21. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Use one maintained capability/storage matrix and align public copy and draft translations with browser, gateway and optional-service distinctions.

## Evidence and starting points

- `README.md:96`
- `web/push.js:45`

The README promises notifications reaching users when the app is closed, while browser-mode UI explicitly describes foreground-only notification support. Some translated descriptions also describe broad desktop capabilities without the browser boundary.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Every public claim maps to a supported mode and concrete evidence; background delivery is never implied solely by permission or a public origin.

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

- 2026-11-30T14:53:49.708163+00:00: start: Align public feature and notification claims with browser, gateway and conversation capabilities.

- 2026-11-30T14:56:26.552659+00:00: verify: 105 focused capability/notification tests passed; lint, i18n and whitespace passed. Added the maintained mode/storage matrix and linked canonical/browser/Ukrainian copy; 14 translated READMEs now identify gateway scope and browser notification/privacy limits. Removed unconditional closed-app promises from the README and landing page and clarified browser reset/recovery text. Draft native-language review remains GAP-07. Evidence: artifacts/remediation/REV-21/.

- 2026-11-30T14:56:30.612099+00:00: commit: fdf8bd7ae383e3254e76f32f109086bd109df3d5
