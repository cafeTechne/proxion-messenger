# REV-01: Browser backup and recovery controls call unavailable gateway endpoints

Status: planned. Created from the application review at `46d3ea2`.
Order: 4. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Choose a supported browser recovery design. Until implemented, gate gateway-only controls and explain the actual recovery/storage boundary without promising a downloadable kit.

## Evidence and starting points

- `web/transport.js:147`
- `web/index.html:808`
- `web/recovery.js:106`

Applying browser transport gating to the real page leaves Backup, Verify and Restore exposed. Their implementation calls /backup or /restore; the static browser deployment has neither endpoint.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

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

Not started. Resume from the first unchecked step. External evidence is never
marked complete from local fixtures alone.
