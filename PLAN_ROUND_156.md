# Round 156 — Microphone startup and teardown

Created 2026-11-27. Baseline `655d913`. Status: in progress; implementation and focused reproductions complete, browser acceptance pending.

## Problem and evidence

A microphone request and ICE discovery can complete after hangup or account/call replacement. getMedia assigns its late stream directly, and call setup continues through asynchronous stages.
This is a source-level finding pending the reproductions below; it does not
reopen or revise the completed 151–155 evidence.

## Bounded work

- [ ] Reproduce pending microphone acquisition and delayed ICE discovery followed by hangup/replacement.
- [ ] Bind media and one-to-one call startup to the initiating account and call generation; stop late tracks and refuse obsolete continuations.
- [ ] Preserve normal signed offers/answers, group voice capture and successful redial.

## Acceptance

A cancelled/replaced startup sends no stale invite/answer, retains no microphone, and cannot end a newer call.

## Validation

Delayed microphone/ICE regression tests; actual gateway and cross-mode call journeys.

No new calling/messaging protocol, media fanout, prepared-source cancellation,
limit increases, provider rollout or physical-platform certification is included.
Record actual results and remaining limitations before marking this round complete.
Local commits are authorized; the user handles pushes.
