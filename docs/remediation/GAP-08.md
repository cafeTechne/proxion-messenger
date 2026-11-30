# GAP-08: Unclean asynchronous teardown

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 29. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Attribute warnings to fixtures versus production task ownership; await cleanup and add a regression budget for new unraisable/unawaited warnings.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

The fresh backend run passes with 223 warnings, including unawaited coroutines and unraisable HTTP-server cleanup exceptions. Production failure is not established by those test warnings.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Attribute warnings to fixtures versus production task ownership; await cleanup and add a regression budget for new unraisable/unawaited warnings.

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

- 2026-11-30T15:03:02.438663+00:00: start: Attribute full-suite asynchronous teardown warnings before changing cleanup ownership or warning budgets.

- 2026-11-30T15:08:00.474655+00:00: action: Fresh baseline passed 4969 tests with 226 warnings: 204 async header-mock calls, 11 captured task coroutines and 11 unawaited HTTP-server cleanup exceptions. Fix these owners and enforce zero new runtime/unraisable warnings.

## Attributed cleanup owners

The fresh pre-fix backend run passed 4,969 tests with 15 optional skips and 226
warnings. Allocation tracing attributed 204 to synchronous handshake checks
calling an async mock header getter, 11 to test-captured task coroutines that
were never closed, and 11 to HTTP server coroutines abandoned by the test harness.
These fixture observations do not establish a production server task leak.

The handshake check now rejects an async header adapter without calling it;
normal synchronous mappings retain their behavior. Captured coroutine fixtures
close their owned work, including exceptional assertion exits. The gateway
harness awaits HTTP cancellation, drains remaining tasks/async generators and
reports a thread that fails to stop. A regression checks asynchronous HTTP cleanup
actually completed before shutdown returned. Runtime/unraisable warnings now fail
the suite rather than being hidden. Final full-suite counts are recorded below.

- 2026-11-30T15:13:17.879481+00:00: action: First strict full run had zero warnings but exposed one room-restart fixture exceeding its stop deadline. Bound the fixture WebSocket close handshake, then rerun that restart and the complete strict suite; retain the failed run.

- 2026-11-30T15:14:02.527136+00:00: verify: Fresh baseline: 4969 passed/15 skipped/226 warnings. Cleanup-focused 75 tests and the explicit 32-test shutdown/header contract passed with warnings as errors. First strict full run: zero warnings, 4969 passed and one fixture stop timeout; its synchronous client-loop/close-handshake cause was fixed. All 12 multi-gateway restart/harness tests then passed. Final full-suite acceptance must rerun this correction; the failed run is retained. Cold-path/whitespace passed. Evidence: artifacts/remediation/GAP-08/.

- 2026-11-30T15:14:05.881294+00:00: commit: 96e4709b94616297f09c3d0df57a1db0f365a4e9

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.

- Final candidate `06c4bf3`: 4,971 backend tests passed, 15 optional skips, zero warnings. The full run includes the bounded close-handshake correction and the later DNS handler fix.
