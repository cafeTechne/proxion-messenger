# REV-18: Async outbound helpers perform blocking DNS work on the event loop

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 18. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Move resolution to a bounded async/thread path with explicit deadlines, cancellation and concurrency limits while preserving destination checks.

## Evidence and starting points

- `proxion-messenger-core/src/proxion_messenger_core/network.py:73`
- `proxion-messenger-core/src/proxion_messenger_core/network.py:262`

A controlled slow resolver delayed an independent event-loop task by about 200 ms. Async helper paths call the synchronous resolver directly.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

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

- 2026-11-30T15:32:08.394930+00:00: start: Extend bounded background DNS to the remaining synchronous validators called by async gateway handlers, preserving existing validation predicates and mocks.

## Async handler validation follow-up

Final source inspection found 15 synchronous URL-validation calls in asynchronous
friend, invite, room, registration, discovery and pod-connect handlers. They now
run their existing predicates through the same globally bounded worker/admission
path as the HTTP helpers. Existing URL policy and test predicates are preserved.
A heartbeat regression verifies a slow predicate leaves the caller loop runnable;
56 focused network/gateway/friend/invite/discovery tests pass. The earlier
772a09c acceptance run was explicitly superseded and its disposable process trees
stopped before changing source. Final acceptance restarts on the new revision.

- 2026-11-30T15:34:50.434594+00:00: verify: 56 focused DNS/gateway/friend/invite/discovery tests passed. All 15 identified URL-validation calls in async gateway handlers now run existing predicates within bounded background DNS admission/deadlines; source AST check finds no direct calls remaining. Cold/whitespace passed. Preserved earlier final-candidate results as superseded, not final acceptance. Evidence: artifacts/remediation/REV-18/callers-focused-recheck.log.

- 2026-11-30T15:34:53.062337+00:00: commit: 06c4bf3e26ba2e82be7ec17a9f5b9edccdd69f49

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
