# Round 163 — Scheduled-message request correlation

Created 2026-11-27. Baseline `7e940d6`. Status: complete locally (2026-11-27).

## Source finding

Matching only thread and time permits an old acknowledgement to confirm a retry and clear its draft.

## Bounded work

Add per-submission request IDs echoed by the gateway; bind pending composer state to the account and socket scope.

## Acceptance and validation

Same-time retry with a late prior acknowledgement, account replacement, rejection, timeout, and backend acknowledgement compatibility.

Record actual evidence before marking complete. No new delivery transport, limit increases, provider rollout, physical-platform certification, or expansion of closed rounds is included. Local work is authorized; the user handles pushes.

## Completion

Each submission carries a unique request ID. Success and handler rejection echo it, while legacy callers retain their old response shape. Account/socket replacement resets transient state. Same-time retry, old-account acknowledgement, draft preservation, timeout, gateway and actual UI scheduling checks pass.

See [the batch closeout](docs/ROUND_161_165_CLOSEOUT.md) for counts, commands, retained initial failures and platform limits.
