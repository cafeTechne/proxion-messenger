# Round 200 — Pairing event correlation

2026-11-28. Authorized autonomous follow-up. Deployment and physical/provider
checks remain deferred; no production messages or invitations are required.

## Scope

Match pairing events to active roles/codes/start requests and echo correlation fields from the gateway while preserving legacy clients.

## Completion

- [x] Reproduce the bounded failure with meaningful regression evidence.
- [x] Implement and verify the fix.
- [x] Record full acceptance and evidence boundaries.

Targeted checks passed. Full acceptance and retained initial failures are recorded
by round 206 before completion.

Additional event-order regressions found during implementation: completed linking
is terminal to late submitted/cancelled/invalid/error frames. The intermediate
542d2c6 run is superseded; full acceptance must use the final revision.

Complete locally. See [closeout](docs/ROUND_197_206_CLOSEOUT.md) and the
frozen-candidate manifest for retained failures, passes and deferred checks.
