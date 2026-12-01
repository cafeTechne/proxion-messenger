# REV-30: Call preview can join after its conversation changes

Status: completed_local. Created from follow-up monolith and lifecycle inspection.
Order: 43. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

A ready camera/microphone preview belongs to the account and conversation that
opened it. Changing context must close it and release capture; clicking Join must
never place a call in a replacement conversation. Extract preview capture, device
selection, metering and dialog lifecycle from main.js into an importable unit.

## Steps

- [x] Reproduce a ready preview joining after account or conversation changes.
- [x] Extract a controller with explicit context and capture ownership.
- [x] Verify cancellation, replacement, device changes and late completion through imported tests and an actual browser journey.
- [x] Run frontend and required shared regressions, record evidence and commit.

## Execution record

Execution events below preserve reproductions and verification checkpoints.

- 2026-12-01T20:22:41.912491+00:00: start: Reproduce stale ready-preview admission before extracting the dialog controller; retain a failing unit/browser checkpoint.

- 2026-12-01T20:27:51.015861+00:00: verify: Two ready-preview admission tests failed before the fix, and the actual navigation journey left camera/microphone tracks live before timing out. Preview capture, device lists, meter and dialog events now live in an importable controller; the host closes it on view navigation and admission rechecks account/view ownership. Twenty controller cases and 159 focused checks pass; full frontend passed 3429 tests with 70 optional skips, lint passed, and the real cross-gateway video/preview journey passed. main.js is 116 lines shorter. Evidence: artifacts/remediation/REV-30/. Broad required regressions remain pending.

- 2026-12-01T20:27:54.600684+00:00: commit: 7f05a746ae28af50c5884c0ad99623046eea5d34

- 2026-12-01T20:59:39.495550+00:00: final_acceptance: Final local acceptance: 3454 frontend tests with 70 optional skips, 22 live Solid tests and passing results for all 45 current required browser cases across recorded checkpoints. Final-source capture paths, WAC/ACP room voice, current UI, real-app offline bootstrap and Firefox sign-in/reload pass. Record: docs/acceptance/preview-extraction-5b697be.json. Physical/provider and native release evidence remain separate.
