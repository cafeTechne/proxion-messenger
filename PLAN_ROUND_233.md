# Round 233 — Image metadata timeout

2026-11-28. Authorized autonomous browser MVP follow-up.

## Scope

Bound image metadata decoding and close late bitmaps without blocking attachment submission indefinitely.

## Completion

- [x] Implement and verify the bounded correction.
- [x] Complete frozen candidate acceptance and record evidence.

Deployment, physical-device and real-provider signoff remain deferred.

Timed-out metadata returns null and closes a late bitmap.
See [closeout](docs/ROUND_227_236_CLOSEOUT.md).
