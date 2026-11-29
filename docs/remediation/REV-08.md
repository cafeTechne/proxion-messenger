# REV-08: Required prompts accept empty submissions

Status: planned. Created from the application review at `46d3ea2`.
Order: 8. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Validate in the shared submit path, preserve the prompt on invalid input, and expose an accessible field error. Keep Cancel distinct from an empty value.

## Evidence and starting points

- `web/dialogs.js:121`

The real required input is invalid, but requestSubmit resolves the prompt with an empty string. The form is novalidate and the submit handler does not check validity.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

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

Not started. Resume from the first unchecked step. External evidence is never
marked complete from local fixtures alone.
