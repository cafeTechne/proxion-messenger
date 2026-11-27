# Round 168 — Contact-profile response ownership

Created 2026-11-27. Baseline `c9d1561`. Status: complete locally (2026-11-27).

## Source finding

Profile fetches match only DID, so older requests for the same contact can overwrite newer data, including after account replacement or panel close.

## Bounded work

Bind profile reads and actions to an account/socket/gateway scope and request revision; reset on teardown and honor current live presence.

## Acceptance and validation

Same-DID response ordering, closed/reopened panel, account/socket replacement, and fresh presence.

Record actual results before marking complete. No new delivery transport, feature expansion, limit increase or platform certification is included. Completed earlier rounds remain closed. The user handles pushes.

## Completion

Account/socket/gateway scope and request revisions fence stale profile metadata and actions. Close invalidates the request and action target; metadata respects current presence. Same-DID ordering, scope replacement, close and fresh-presence regressions pass.

See [the batch closeout](docs/ROUND_166_170_CLOSEOUT.md) for actual results, retained initial failures, corrected fixture waits and platform limits.
