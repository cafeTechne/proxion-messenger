# Round 222 — Call configuration normalization

2026-11-28. Authorized autonomous browser MVP follow-up.

## Scope

Filter invalid URLs inside mixed raw ICE entries without mutating saved configuration.

## Completion

- [x] Reproduce and implement the bounded correction.
- [x] Verify regression coverage and frozen candidate acceptance.

Deployment, real-account interactions and physical/provider signoff remain deferred.

Mixed raw ICE normalization filters invalid schemes and preserves input values.
See [closeout](docs/ROUND_217_226_CLOSEOUT.md).
