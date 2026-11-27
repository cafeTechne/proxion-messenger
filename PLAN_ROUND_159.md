# Round 159 — Notification completion outcomes

Created 2026-11-27. Baseline `655d913`. Status: complete (2026-11-27).

## Problem and evidence

Account-tag hashing may settle after intent expiry. Navigation currently treats a returned refusal as success, and malformed destination objects are insufficiently constrained.
The reproductions and acceptance results are recorded in
[the batch closeout](docs/ROUND_156_160_CLOSEOUT.md). Historical 151–155 evidence
is unchanged.

## Bounded work

- [x] Reproduce expiry during delayed account validation and destination refusal.
- [x] Recheck lifetime and account after asynchronous validation; validate a real listed destination and report refusal explicitly.
- [x] Preserve existing scoped warm/cold links, contact aliases, consumed URLs and legacy review.

## Acceptance

An expired or refused intent never navigates silently or selects another account; valid slow startup still succeeds.

## Validation

Intent lifecycle regression tests; actual worker/subpath/peer/cold-link journey.

No new calling/messaging protocol, media fanout, prepared-source cancellation,
limit increases, provider rollout or physical-platform certification is included.
Record actual results and remaining limitations before marking this round complete.
Local commits are authorized; the user handles pushes.

Completion: implemented and verified in the bounded cases above. See the
[156–160 closeout](docs/ROUND_156_160_CLOSEOUT.md) for actual commands/results,
initial fixture failures and retained platform limitations.
