# Round 156 — Microphone startup and teardown

Created 2026-11-27. Baseline `655d913`. Status: complete (2026-11-27).

## Problem and evidence

A microphone request and ICE discovery can complete after hangup or account/call replacement. getMedia assigns its late stream directly, and call setup continues through asynchronous stages.
The reproductions and acceptance results are recorded in
[the batch closeout](docs/ROUND_156_160_CLOSEOUT.md). Historical 151–155 evidence
is unchanged.

## Bounded work

- [x] Reproduce pending microphone acquisition and delayed ICE discovery followed by hangup/replacement.
- [x] Bind media and one-to-one call startup to the initiating account and call generation; stop late tracks and refuse obsolete continuations.
- [x] Preserve normal signed offers/answers, group voice capture and successful redial.

## Acceptance

A cancelled/replaced startup sends no stale invite/answer, retains no microphone, and cannot end a newer call.

## Validation

Delayed microphone/ICE regression tests; actual gateway and cross-mode call journeys.

No new calling/messaging protocol, media fanout, prepared-source cancellation,
limit increases, provider rollout or physical-platform certification is included.
Record actual results and remaining limitations before marking this round complete.
Local commits are authorized; the user handles pushes.

Completion: implemented and verified in the bounded cases above. See the
[156–160 closeout](docs/ROUND_156_160_CLOSEOUT.md) for actual commands/results,
initial fixture failures and retained platform limitations.
