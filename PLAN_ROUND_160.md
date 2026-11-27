# Round 160 — DM reconciliation when notifications are silent

Created 2026-11-27. Baseline `655d913`. Status: complete (2026-11-27).

## Problem and evidence

DM startup reads once and then depends on resource callbacks. A missed event or failed deletion with unchanged inbox metadata has no independent client reconciliation tick. The earlier intermittent ACP cleanup assertion did not establish its cause.
The reproductions and acceptance results are recorded in
[the batch closeout](docs/ROUND_156_160_CLOSEOUT.md). Historical 151–155 evidence
is unchanged.

## Bounded work

- [x] Reproduce a new drop and pending acknowledgement with a silent resource watcher.
- [x] Add a bounded account/generation-scoped reconciliation timer, coalesced through the existing durable reader; stop it on teardown.
- [x] Verify automatic receipt/deletion recovery without forced drains and preserve replay, account and sibling-device protections.

## Acceptance

A silent watcher cannot indefinitely strand supported DM delivery or acknowledgement; stopped/replaced sessions do not poll or mutate former accounts.

## Validation

Silent-watcher/receipt lifecycle tests, real browser and mixed-mode DM recovery, WAC/ACP checks as applicable.

No new calling/messaging protocol, media fanout, prepared-source cancellation,
limit increases, provider rollout or physical-platform certification is included.
Record actual results and remaining limitations before marking this round complete.
Local commits are authorized; the user handles pushes.

Completion: implemented and verified in the bounded cases above. See the
[156–160 closeout](docs/ROUND_156_160_CLOSEOUT.md) for actual commands/results,
initial fixture failures and retained platform limitations.
