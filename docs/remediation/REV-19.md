# REV-19: POST helpers buffer responses without the GET/request body caps

Status: planned. Created from the application review at `46d3ea2`.
Order: 19. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Stream and bound POST responses, avoid reading bodies for status-only operations, and use appropriate total deadlines.

## Evidence and starting points

- `proxion-messenger-core/src/proxion_messenger_core/network.py:295`
- `proxion-messenger-core/src/proxion_messenger_core/network.py:337`
- `proxion-messenger-core/src/proxion_messenger_core/network.py:378`

A small local POST response test returned 2 MiB successfully. Status-only helpers also use APIs that consume response bodies. Unlike other helpers, these paths do not expose or enforce a response byte limit.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Oversized and slow responses stop within configured budgets, release connections, and return a usable retry/failure outcome.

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
