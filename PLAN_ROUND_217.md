# Round 217 — Connection-bound control replay

2026-11-28. Authorized autonomous browser MVP follow-up.

## Scope

Do not replay owner, gateway-review, export-ticket or composer schedule intents after their socket is replaced.

## Completion

- [x] Reproduce and implement the bounded correction.
- [x] Verify regression coverage and frozen candidate acceptance.

Deployment, real-account interactions and physical/provider signoff remain deferred.

Transport regression covers all six control commands and preserved message recovery.
See [closeout](docs/ROUND_217_226_CLOSEOUT.md).
