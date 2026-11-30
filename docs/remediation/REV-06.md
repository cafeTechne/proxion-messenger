# REV-06: Denied preference storage can interrupt message rendering

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 6. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Separate optional display/read-marker preferences from essential rendering and handle storage failures without abandoning the row.

## Evidence and starting points

- `web/rendering.js:740`
- `web/rendering.js:632`

With a controlled preference read failure, the real renderer throws before the message is visible. Additional seen-marker reads/writes are also unguarded.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Fault preference reads/writes while receiving, changing threads and restoring history. Text still renders; durable-send and encryption failure behavior remains explicit.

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

- 2026-11-30T14:29:08.138264+00:00: start: Isolate optional storage failures from essential message rendering.

- 2026-11-30T14:29:42.071191+00:00: verify: 103 focused tests passed. Incoming rows remain visible when preference reads or writes throw; message buffering and content are preserved. Lint/whitespace passed. Evidence: artifacts/remediation/REV-06/.

- 2026-11-30T14:29:44.237168+00:00: commit: 05f9ba9b47916d4bf657363ac6a1f0ebf4e799ae

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
