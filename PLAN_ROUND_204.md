# Round 204 — Foreground notification safety

2026-11-28. Authorized autonomous follow-up. Deployment and physical/provider
checks remain deferred; no production messages or invitations are required.

## Scope

Contain unsupported/throwing Notification APIs, scope click navigation and close stale notifications on teardown.

## Completion

- [x] Reproduce the bounded failure with meaningful regression evidence.
- [x] Implement and verify the fix.
- [x] Record full acceptance and evidence boundaries.

Targeted checks passed. Full acceptance and retained initial failures are recorded
by round 206 before completion.

Complete locally. See [closeout](docs/ROUND_197_206_CLOSEOUT.md) and the
frozen-candidate manifest for retained failures, passes and deferred checks.
