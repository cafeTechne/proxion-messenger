# REV-32: Cancelled contact lookups mutate a replacement dialog or account

Status: completed_local. Created from follow-up contact submission testing.
Order: 45. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Contact lookup completion belongs to the account, socket and dialog that started
it. Cancellation or replacement must prevent later contact creation, navigation,
friend requests and inline feedback. Duplicate submission must coalesce. Extract
the submission flow into an importable controller with direct behavior tests.

## Steps

- [x] Reproduce late gateway/WebID lookup and duplicate submission failures.
- [x] Extract a context-owned controller and wire cancellation/reset boundaries.
- [x] Verify the actual cancel/reopen/late-response browser journey and successful retry.
- [x] Run focused and required regressions, record evidence and commit.

## Execution record

Execution events below preserve reproductions and verification checkpoints.

- 2026-12-01T21:25:15.945488+00:00: start: Reproduce cancelled/reopened dialog, changed account/socket and duplicate submission behavior before extracting contact entry.

- 2026-12-01T21:33:21.580835+00:00: verify: Eight regressions reproduced stale lookup/discovery actions and duplicate submissions. The actual cancelled discovery sent a friend request after its dialog reopened. Contact submission now lives in an importable account/socket/dialog-owned controller with 28 direct cases; 77 focused checks and the full frontend suite pass (3482 tests, 70 optional skips). Lint passes. The foreground/fixed-interval browser journey rejects the old response and completes a fresh cross-gateway request/acceptance. Initial inactive-tab fixture timeouts are retained separately. Evidence: artifacts/remediation/REV-32/. Final shared acceptance remains pending.

- 2026-12-01T21:33:24.329029+00:00: commit: d1fbfc4548b27f99899ea8fec19d611649165570

- 2026-12-01T21:58:35.151713+00:00: final_acceptance: Final local acceptance: 3512 frontend tests pass in normal and shuffled order (70 optional skips); 4990 backend tests pass (15 optional skips, zero warnings); 22 live Solid tests and all 46 required browser cases pass. The actual contact cancellation/refusal/out-of-order/acknowledgement/acceptance journey and Firefox sign-in/reload pass. Record: docs/acceptance/contact-entry-f661d7f.json. External/design and native release evidence remain separate.
