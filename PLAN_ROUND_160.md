# Round 160 — DM reconciliation when notifications are silent

Created 2026-11-27. Baseline `655d913`. Status: in progress; implementation and focused reproductions complete, browser acceptance pending.

## Problem and evidence

DM startup reads once and then depends on resource callbacks. A missed event or failed deletion with unchanged inbox metadata has no independent client reconciliation tick. The earlier intermittent ACP cleanup assertion did not establish its cause.
This is a source-level finding pending the reproductions below; it does not
reopen or revise the completed 151–155 evidence.

## Bounded work

- [ ] Reproduce a new drop and pending acknowledgement with a silent resource watcher.
- [ ] Add a bounded account/generation-scoped reconciliation timer, coalesced through the existing durable reader; stop it on teardown.
- [ ] Verify automatic receipt/deletion recovery without forced drains and preserve replay, account and sibling-device protections.

## Acceptance

A silent watcher cannot indefinitely strand supported DM delivery or acknowledgement; stopped/replaced sessions do not poll or mutate former accounts.

## Validation

Silent-watcher/receipt lifecycle tests, real browser and mixed-mode DM recovery, WAC/ACP checks as applicable.

No new calling/messaging protocol, media fanout, prepared-source cancellation,
limit increases, provider rollout or physical-platform certification is included.
Record actual results and remaining limitations before marking this round complete.
Local commits are authorized; the user handles pushes.
