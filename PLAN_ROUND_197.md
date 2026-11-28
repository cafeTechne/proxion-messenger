# Round 197 — Pairing connection and cancellation lifecycle

2026-11-28. Authorized autonomous follow-up. Deployment and physical/provider
checks remain deferred; no production messages or invitations are required.

## Scope

Reject unavailable transports; bind pairing state to account/socket/identity, cancel safely and reset on teardown.

## Completion

- [x] Reproduce the bounded failure with meaningful regression evidence.
- [x] Implement and verify the fix.
- [x] Record full acceptance and evidence boundaries.

Targeted checks passed. Full acceptance and retained initial failures are recorded
by round 206 before completion.

Complete locally. See [closeout](docs/ROUND_197_206_CLOSEOUT.md) and the
frozen-candidate manifest for retained failures, passes and deferred checks.
