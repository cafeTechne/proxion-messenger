# REV-13: Visible profile and pairing states still bypass translations

Status: planned. Created from the application review at `46d3ea2`.
Order: 13. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Move user-facing labels to existing/new translation keys and review dynamic text, not just data-i18n attributes or JSON completeness.

## Evidence and starting points

- `web/profile.js:78`
- `web/pairing.js:51`

Profile presence renders the raw protocol status, and several pairing progress labels are literal English strings instead of translation keys. JSON key parity cannot detect these strings.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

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

Not started. Resume from the first unchecked step. External evidence is never
marked complete from local fixtures alone.
