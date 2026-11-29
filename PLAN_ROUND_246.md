# Round 246 — Frozen candidate acceptance

2026-11-28. Authorized follow-up after plan cleanup and Ukrainian localization.

## Scope

Verify cleanup, full Ukrainian coverage, actual locale browser journey and all required MVP suites; retain evidence and deferred signoff.

## Completion

- [x] Freeze the implementation and retain before/after evidence.
- [x] Complete frozen candidate acceptance and record evidence.

Deployment and physical/provider signoff remain deferred.

Initial frozen candidate 66cf7bd failed ACP poll creation: deferred focus could
redirect typing from a selected option back to the question. A deterministic
browser reproduction confirmed focus stealing. Preserve that failed run, guard
current in-modal focus, and run full acceptance on the repaired revision.

Complete locally. See [closeout](docs/ROUND_237_246_CLOSEOUT.md) for verified results and deferred signoff.
