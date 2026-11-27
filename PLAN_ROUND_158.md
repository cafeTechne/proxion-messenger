# Round 158 — Preview device readiness

Created 2026-11-27. Baseline `655d913`. Status: complete (2026-11-27).

## Problem and evidence

Preview capture is guarded, but enumerateDevices may populate a closed or newer preview. Join is not tied to the completion of the current device-selection acquisition.
The reproductions and acceptance results are recorded in
[the batch closeout](docs/ROUND_156_160_CLOSEOUT.md). Historical 151–155 evidence
is unchanged.

## Bounded work

- [x] Reproduce delayed device enumeration after preview close/reopen and device acquisition supersession.
- [x] Bind device-list population and Join readiness to the current preview generation/account/view.
- [x] Keep Cancel usable during pending capture, and preserve normal device selection, preview focus and call entry.

## Acceptance

Late enumeration does not alter a newer preview, Join reflects actual current capture readiness, and cancellation stops pending tracks.

## Validation

Actual preview adapter/lifecycle regression tests and browser preview/call acceptance.

No new calling/messaging protocol, media fanout, prepared-source cancellation,
limit increases, provider rollout or physical-platform certification is included.
Record actual results and remaining limitations before marking this round complete.
Local commits are authorized; the user handles pushes.

Completion: implemented and verified in the bounded cases above. See the
[156–160 closeout](docs/ROUND_156_160_CLOSEOUT.md) for actual commands/results,
initial fixture failures and retained platform limitations.
