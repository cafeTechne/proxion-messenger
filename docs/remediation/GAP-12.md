# GAP-12: Monolithic host and incomplete proof of absence

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 33. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Prioritize reproduced findings, then extract bounded integration seams and strengthen actual-page error-path tests. Keep independent protocol/cryptographic review distinct from unit-test counts.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

main.js remains 10,277 lines and gateway.py 4,813 lines despite helper extraction. Shared host state and hand-written DOM fixtures leave integration gaps. This review is broad but is not line-by-line proof that every possible bug or cryptographic flaw is absent.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Prioritize reproduced findings, then extract bounded integration seams and strengthen actual-page error-path tests. Keep independent protocol/cryptographic review distinct from unit-test counts.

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

- 2026-11-30T15:22:00.369095+00:00: start: Extract a bounded local-history settings seam, add host lifecycle tests and remove the test-config format warning; retain independent protocol review as a separate limitation.

## Bounded extraction and evidence limits

Local-history confirmation/storage feedback now has its own settings module and
host lifecycle tests. They exercise failure/retry, replacement account, delayed
completion and duplicate confirmation callbacks. The composition root only wires
the control. Actual-page startup tests (REV-03), real markup gate identifiers
(REV-02), local provider journeys and the final required browser groups complement
these tests. The earlier preview/webhook and local-data extractions also remove
duplicate host behavior. This does not complete a wholesale main/gateway rewrite.

The Vitest config uses an explicit ESM extension, and browser build inputs have
canonical LF checkout rules so provenance is stable across checkouts. Independent
protocol/cryptographic review and physical/provider acceptance remain separate;
passing tests do not prove that every possible bug is absent.

- 2026-11-30T15:23:51.691079+00:00: verify: 65 focused history/host/SW tests passed; lint, i18n, authentication provenance and 17 static-build tests passed. Extracted scoped history confirmation/feedback with failure, retry and stale-completion tests. Explicit ESM test config removes the Vite warning; LF rules cover hashed browser inputs. Broader monolith reduction and independent protocol review remain ongoing engineering work, not a proof of no defects. Evidence: artifacts/remediation/GAP-12/.

- 2026-11-30T15:23:54.182720+00:00: commit: 772a09c47aefbf955a5eef144c7273eafcfa3f16

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
