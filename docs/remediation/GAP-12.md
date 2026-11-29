# GAP-12: Monolithic host and incomplete proof of absence

Status: planned. Created from the application review at `46d3ea2`.
Order: 33. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Prioritize reproduced findings, then extract bounded integration seams and strengthen actual-page error-path tests. Keep independent protocol/cryptographic review distinct from unit-test counts.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

main.js remains 10,277 lines and gateway.py 4,813 lines despite helper extraction. Shared host state and hand-written DOM fixtures leave integration gaps. This review is broad but is not line-by-line proof that every possible bug or cryptographic flaw is absent.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Prioritize reproduced findings, then extract bounded integration seams and strengthen actual-page error-path tests. Keep independent protocol/cryptographic review distinct from unit-test counts.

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
