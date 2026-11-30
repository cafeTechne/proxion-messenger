# REV-18: Async outbound helpers perform blocking DNS work on the event loop

Status: committed_pending_final_acceptance. Created from the application review at `46d3ea2`.
Order: 18. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Move resolution to a bounded async/thread path with explicit deadlines, cancellation and concurrency limits while preserving destination checks.

## Evidence and starting points

- `proxion-messenger-core/src/proxion_messenger_core/network.py:73`
- `proxion-messenger-core/src/proxion_messenger_core/network.py:262`

A controlled slow resolver delayed an independent event-loop task by about 200 ms. Async helper paths call the synchronous resolver directly.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

During slow/failed resolution, independent message and call tasks continue within their latency budget; cancellation does not leak unbounded resolver work.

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

- 2026-11-30T14:42:08.223124+00:00: start: Move asynchronous helper DNS resolution off the event loop with bounded workers, admission and deadlines.

- 2026-11-30T14:43:29.073265+00:00: verify: 64 focused tests passed. Controlled slow resolution leaves independent tasks running; deadlines and cancellation retain admission slots until workers finish, preventing an unbounded queue. Six async helper paths now await the bounded resolver. Cold-path/whitespace passed. Evidence: artifacts/remediation/REV-18/. Two separate preview/webhook request paths still need the shared TLS behavior under REV-16.

- 2026-11-30T14:43:32.996062+00:00: commit: f7cf14761c1d9faabdca07d7da19bc56037546b8
