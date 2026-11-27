# Round 167 — Saved-message storage failure recovery

Created 2026-11-27. Baseline `c9d1561`. Status: complete locally (2026-11-27).

## Source finding

A failed database open remains cached, and Remove mirrors a pod deletion even when the local deletion failed.

## Bounded work

Allow retry after a failed open and mirror removal only after a committed local transaction; report errors without losing the reference.

## Acceptance and validation

Failed-open retry and failed local deletion with no pod removal, followed by successful retry.

Record actual results before marking complete. No new delivery transport, feature expansion, limit increase or platform certification is included. Completed earlier rounds remain closed. The user handles pushes.

## Completion

Failed database opens can retry. Failed local Remove leaves the bookmark and pod mirror intact; committed changes mirror for the same account even after panel close. Storage-failure/retry and transaction-close tests pass, as does the actual browser failure/retry journey.

See [the batch closeout](docs/ROUND_166_170_CLOSEOUT.md) for actual results, retained initial failures, corrected fixture waits and platform limits.
