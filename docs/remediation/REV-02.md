# REV-02: Import Data escapes browser feature gating

Status: planned. Created from the application review at `46d3ea2`.
Order: 5. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Update gating against actual markup and validate gated identifiers using the real page. Decide whether to hide the entire gateway data-transfer group.

## Evidence and starting points

- `web/transport.js:152`
- `web/index.html:803`
- `web/main.js:9307`

The gate targets import-data-label, but the real markup now uses import-data-btn. The existing unit fixtures repeat the obsolete label.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Browser Import Data is unavailable unless implemented; gateway import remains keyboard accessible. A browser test must inspect actual Settings DOM rather than a hand-made label fixture.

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
