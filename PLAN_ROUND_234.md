# Round 234 — Image encoding fallback

2026-11-28. Authorized autonomous browser MVP follow-up.

## Scope

Use the actual canvas blob MIME and extension when WebP encoding falls back to another image format.

## Completion

- [x] Implement and verify the bounded correction.
- [x] Complete frozen candidate acceptance and record evidence.

Deployment, physical-device and real-provider signoff remain deferred.

Real PNG fallback verifies actual signature bytes, MIME and matching filename.
See [closeout](docs/ROUND_227_236_CLOSEOUT.md).
