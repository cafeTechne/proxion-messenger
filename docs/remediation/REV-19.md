# REV-19: POST helpers buffer responses without the GET/request body caps

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 19. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Stream and bound POST responses, avoid reading bodies for status-only operations, and use appropriate total deadlines.

## Evidence and starting points

- `proxion-messenger-core/src/proxion_messenger_core/network.py:295`
- `proxion-messenger-core/src/proxion_messenger_core/network.py:337`
- `proxion-messenger-core/src/proxion_messenger_core/network.py:378`

A small local POST response test returned 2 MiB successfully. Status-only helpers also use APIs that consume response bodies. Unlike other helpers, these paths do not expose or enforce a response byte limit.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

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

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:44:53.399814+00:00: start: Stream bounded POST content, return status without consuming a body, and enforce response deadlines.

- 2026-11-30T14:46:39.859297+00:00: verify: 110 focused backend tests passed. Sync/async content responses enforce byte caps and close on failure; status/bool POSTs never iterate a response body; async request deadlines cancel slow reads and close connections. Signed webhooks now use the shared status-only path. Sync body deadlines are checked between reads with finite per-read timeouts; OS sync DNS is not preemptible. Cold-path/whitespace passed. Evidence: artifacts/remediation/REV-19/.

- 2026-11-30T14:46:44.302551+00:00: commit: 1979fae8eaacc6643fce0d4ec6704cbc098b8255

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
