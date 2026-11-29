# GAP-07: Draft language completeness and human review

Status: planned. Created from the application review at `46d3ea2`.
Order: 28. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Complete key/placeholder coverage where promised and obtain human review. Exercise RTL and dynamic UI in a real browser.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

The current checker warns about 177 missing keys in each of 14 draft locales. Ukrainian has key parity but still needs native-language review; dynamic hardcoded text is a separate finding.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Complete key/placeholder coverage where promised and obtain human review. Exercise RTL and dynamic UI in a real browser.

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
