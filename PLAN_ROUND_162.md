# Round 162 — Screen-share admission outcomes

Created 2026-11-27. Baseline `7e940d6`. Status: complete locally (2026-11-27).

## Source finding

Sender replacement errors are swallowed while the interface and peer signaling announce a successful share; old ended callbacks can stop a newer share.

## Bounded work

Only announce a share after sender admission; roll back admitted senders on failure and bind ended callbacks to their own stream.

## Acceptance and validation

Rejected sender, partial group admission, stale ended callback, and existing screen/camera restoration checks.

Record actual evidence before marking complete. No new delivery transport, limit increases, provider rollout, physical-platform certification, or expansion of closed rounds is included. Local work is authorized; the user handles pushes.

## Completion

Sender admission must succeed before the UI or signaling announces sharing. Partial admission rolls back to previous tracks; failed capture stops. Ended callbacks belong to their own stream/call, including group participant departure. Regression tests and the real cross-gateway call journey pass.

See [the batch closeout](docs/ROUND_161_165_CLOSEOUT.md) for counts, commands, retained initial failures and platform limits.
