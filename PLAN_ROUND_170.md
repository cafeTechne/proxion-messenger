# Round 170 — Typing indicator lifecycle

Created 2026-11-27. Baseline `c9d1561`. Status: complete locally (2026-11-27).

## Source finding

Outgoing throttle is global across conversations, attach duplicates timers/listeners, and socket send races can escape an input handler.

## Bounded work

Scope throttle and incoming indicators to their account/socket/view, add reset/disposal, and make attachment idempotent and best effort.

## Acceptance and validation

Rapid conversation switch, account reuse of an ID, duplicate attach, disposal and socket send failure.

Record actual results before marking complete. No new delivery transport, feature expansion, limit increase or platform certification is included. Completed earlier rounds remain closed. The user handles pushes.

## Completion

Incoming indicators and throttle are scoped to their account/socket/view; attach is idempotent and reset/dispose own their resources. Socket races remain best effort. Lifecycle tests and actual typing across a rapid room switch pass.

See [the batch closeout](docs/ROUND_166_170_CLOSEOUT.md) for actual results, retained initial failures, corrected fixture waits and platform limits.
