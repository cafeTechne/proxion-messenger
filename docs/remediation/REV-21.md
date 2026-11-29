# REV-21: Public capability wording still exceeds the verified browser surface

Status: planned. Created from the application review at `46d3ea2`.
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

Not started. Resume from the first unchecked step. External evidence is never
marked complete from local fixtures alone.
