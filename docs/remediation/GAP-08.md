# GAP-08: Unclean asynchronous teardown

Status: planned. Created from the application review at `46d3ea2`.
Order: 29. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Attribute warnings to fixtures versus production task ownership; await cleanup and add a regression budget for new unraisable/unawaited warnings.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

The fresh backend run passes with 223 warnings, including unawaited coroutines and unraisable HTTP-server cleanup exceptions. Production failure is not established by those test warnings.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Attribute warnings to fixtures versus production task ownership; await cleanup and add a regression budget for new unraisable/unawaited warnings.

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
