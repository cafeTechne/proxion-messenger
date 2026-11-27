# Round 165 — Account export/import lifecycle

Created 2026-11-27. Baseline `7e940d6`. Status: complete locally (2026-11-27).

## Source finding

Ticket pruning unpacks pairs although tickets store triples; browser export/import waits also lack request correlation and account guards.

## Bounded work

Repair ticket pruning; correlate ticket requests; bind file reads, fetches and UI completion to the initiating account/socket/gateway; remove unauthenticated fallback.

## Acceptance and validation

Repeated and expired tickets, import/export roundtrip, stale ticket/file/fetch results, busy-state cleanup and explicit failure outcomes.

Record actual evidence before marking complete. No new delivery transport, limit increases, provider rollout, physical-platform certification, or expansion of closed rounds is included. Local work is authorized; the user handles pushes.

## Completion

Ticket cleanup handles current triples and legacy pairs. Export/import use a correlated ticket with a five-second wait, capture the original gateway/account/socket and headers, and reject stale file/HTTP/blob/JSON completions. The ticketless fallback is removed. Controller, repeated-ticket, backend roundtrip and actual UI export/import checks pass.

See [the batch closeout](docs/ROUND_161_165_CLOSEOUT.md) for counts, commands, retained initial failures and platform limits.
