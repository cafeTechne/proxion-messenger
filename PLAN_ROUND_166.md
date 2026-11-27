# Round 166 — Pin-panel failure and access recovery

Created 2026-11-27. Baseline `c9d1561`. Status: complete locally (2026-11-27).

## Source finding

Synchronous adapter failures escape panel/save handling; pending reads do not retire the panel when read access changes.

## Bounded work

Handle thrown reads/saves as explicit failures, retain retry, stop unreadable panels, refuse stale-thread unpin actions, and offer Retry when the gateway pin panel opens offline.

## Acceptance and validation

Thrown read/save, retry, revoked access during read, and existing mixed pin adapters.

Record actual results before marking complete. No new delivery transport, feature expansion, limit increase or platform certification is included. Completed earlier rounds remain closed. The user handles pushes.

## Completion

Thrown reads/saves and offline gateway reads now fail explicitly and remain retryable. Access loss closes and clears the panel, releases its resources, and stale-thread Unpin is refused. Final unit coverage and native/WAC/ACP browser pin flows pass.

See [the batch closeout](docs/ROUND_166_170_CLOSEOUT.md) for actual results, retained initial failures, corrected fixture waits and platform limits.
