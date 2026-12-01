# REV-30: Call preview can join after its conversation changes

Status: committed_pending_final_acceptance. Created from follow-up monolith and lifecycle inspection.
Order: 43. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

A ready camera/microphone preview belongs to the account and conversation that
opened it. Changing context must close it and release capture; clicking Join must
never place a call in a replacement conversation. Extract preview capture, device
selection, metering and dialog lifecycle from main.js into an importable unit.

## Steps

- [ ] Reproduce a ready preview joining after account or conversation changes.
- [ ] Extract a controller with explicit context and capture ownership.
- [ ] Verify cancellation, replacement, device changes and late completion through imported tests and an actual browser journey.
- [ ] Run frontend and required shared regressions, record evidence and commit.

## Execution record

Not started. Resume from the first unchecked step.

- 2026-12-01T20:22:41.912491+00:00: start: Reproduce stale ready-preview admission before extracting the dialog controller; retain a failing unit/browser checkpoint.

- 2026-12-01T20:27:51.015861+00:00: verify: Two ready-preview admission tests failed before the fix, and the actual navigation journey left camera/microphone tracks live before timing out. Preview capture, device lists, meter and dialog events now live in an importable controller; the host closes it on view navigation and admission rechecks account/view ownership. Twenty controller cases and 159 focused checks pass; full frontend passed 3429 tests with 70 optional skips, lint passed, and the real cross-gateway video/preview journey passed. main.js is 116 lines shorter. Evidence: artifacts/remediation/REV-30/. Broad required regressions remain pending.

- 2026-12-01T20:27:54.600684+00:00: commit: 7f05a746ae28af50c5884c0ad99623046eea5d34
