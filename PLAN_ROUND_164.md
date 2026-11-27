# Round 164 — Legacy file-transfer lifecycle

Created 2026-11-27. Baseline `7e940d6`. Status: complete locally (2026-11-27).

## Source finding

Offer timeouts are never cleared, outgoing records lack account context, and failed sends can leave waits pending.

## Bounded work

Own phase timers, stop in-memory transfers on account/page teardown, guard outgoing events by context, and settle failed sends. Preserve native durable transfers and existing limits.

## Acceptance and validation

Offer/ack/receipt cancellation, successful timer cleanup, stale acceptance, send failures and existing integrity tests.

Record actual evidence before marking complete. No new delivery transport, limit increases, provider rollout, physical-platform certification, or expansion of closed rounds is included. Local work is authorized; the user handles pushes.

## Completion

Outgoing records retain their context; stale events settle old waits quietly. Offer timers are cleared, reset wakes every transfer phase, failed sends settle, and reset prevents late incoming persistence from rendering or acknowledging. All 37 file-transfer tests pass; native durable media and transfer limits are unchanged.

See [the batch closeout](docs/ROUND_161_165_CLOSEOUT.md) for counts, commands, retained initial failures and platform limits.
