# REV-31: Saved unavailable devices prevent capture despite available replacements

Status: focused_verified. Created while testing the extracted preview controller.
Order: 44. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

An old saved camera or microphone ID must not trap a user when a replacement
is available. Keep explicit preferences while present. On a missing-device error,
resolve available devices and retry once; do not retry permission or busy-device
errors. Preserve context ownership and do not overwrite a newer preference.
Centralize this capture policy for preview, call microphone and camera capture.

## Steps

- [ ] Reproduce missing saved camera and microphone capture with available replacements.
- [ ] Extract one bounded capture/recovery policy and use it in preview and voice.
- [ ] Verify refusal, cancellation, concurrent preference changes and real browser recovery.
- [ ] Run frontend and required regressions, record evidence and commit.

## Execution record

Not started. Resume from the first unchecked step.

- 2026-12-01T20:28:49.983493+00:00: start: Test saved IDs for unplugged camera/microphone devices; verify the dialog can recover without requiring an impossible change event on its sole remaining option.

- 2026-12-01T20:34:11.517685+00:00: verify: Missing saved camera/microphone regressions failed before recovery, and actual browser exact-ID capture timed out before the fix. Shared capture policy now serves preview, call microphone and camera startup, retries only missing-device errors with a discovered replacement, checks context around every awaited stage, and saves repaired choices only after success without overwriting newer preferences. Full frontend passes 3454 tests with 70 optional skips; lint and actual cross-gateway video/preview/device recovery pass. The initial helper row fixture and fake peer cleanup errors are retained separately from product reproductions. Evidence: artifacts/remediation/REV-31/. Broad required regressions continue.
