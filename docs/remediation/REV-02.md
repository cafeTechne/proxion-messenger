# REV-02: Import Data escapes browser feature gating

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 5. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Update gating against actual markup and validate gated identifiers using the real page. Decide whether to hide the entire gateway data-transfer group.

## Evidence and starting points

- `web/transport.js:152`
- `web/index.html:803`
- `web/main.js:9307`

The gate targets import-data-label, but the real markup now uses import-data-btn. The existing unit fixtures repeat the obsolete label.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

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

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:28:26.253201+00:00: start: Align import gating with the real page and validate every gated control identifier against markup.

- 2026-11-30T14:28:47.626752+00:00: verify: 140 focused tests passed, including actual index.html control-ID coverage and disabled-host recovery. Import now targets the real button. Lint/whitespace passed. Evidence: artifacts/remediation/REV-02/.

- 2026-11-30T14:29:08.107239+00:00: commit: a23c9d3c787c3d4e655b4fa93b19cae4710da9a6

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
