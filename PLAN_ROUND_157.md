# Round 157 — Camera transition ordering

Created 2026-11-27. Baseline `655d913`. Status: complete (2026-11-27).

## Problem and evidence

Camera enable has a late-acquisition guard, but disabling waits for sender replacement and then writes shared UI state without checking its generation. Delayed failures also report into a replacement call.
The reproductions and acceptance results are recorded in
[the batch closeout](docs/ROUND_156_160_CLOSEOUT.md). Historical 151–155 evidence
is unchanged.

## Bounded work

- [x] Reproduce overlapping disable/enable and call teardown while replaceTrack is pending.
- [x] Guard both camera branches and delayed errors against call/account/generation replacement; stop superseded tracks.
- [x] Retain camera caps, sender identity and explicit camera state on successful operations.

## Acceptance

An old disable/error cannot hide or change a newer camera operation; teardown and retry leave no live orphan tracks.

## Validation

Controlled sender/capture regression tests and actual call camera controls.

No new calling/messaging protocol, media fanout, prepared-source cancellation,
limit increases, provider rollout or physical-platform certification is included.
Record actual results and remaining limitations before marking this round complete.
Local commits are authorized; the user handles pushes.

Completion: implemented and verified in the bounded cases above. See the
[156–160 closeout](docs/ROUND_156_160_CLOSEOUT.md) for actual commands/results,
initial fixture failures and retained platform limitations.
