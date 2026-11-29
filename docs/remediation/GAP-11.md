# GAP-11: Static OIDC configuration

Status: planned. Created from the application review at `46d3ea2`.
Order: 32. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Document and test per-host client ID/redirect configuration if arbitrary static hosting is claimed.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

The checked-in client identifier document names the project's canonical GitHub Pages host. Both app/ and app/index.html redirect URIs are present, so that suspected mismatch was dismissed. Other static hosts require a matching client document/configuration.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Document and test per-host client ID/redirect configuration if arbitrary static hosting is claimed.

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
