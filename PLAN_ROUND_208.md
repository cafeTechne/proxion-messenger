# Round 208 — Owner removals

2026-11-28. Authorized autonomous browser MVP follow-up.

## Scope

Invalidate stale owner rows and self-removal confirmations after refresh or loss of rights.

## Completion

- [x] Reproduce and implement the bounded correction.
- [x] Verify regression coverage and final candidate acceptance.

No deployment, real-account messages or physical-device signoff is implied.

Stale self-removal and revoked-owner list regressions pass; real DOM covered.
See [closeout](docs/ROUND_207_216_CLOSEOUT.md).
