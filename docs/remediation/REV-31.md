# REV-31: Saved unavailable devices prevent capture despite available replacements

Status: completed_local. Created while testing the extracted preview controller.
Order: 44. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

An old saved camera or microphone ID must not trap a user when a replacement
is available. Keep explicit preferences while present. On a missing-device error,
resolve available devices and retry once; do not retry permission or busy-device
errors. Preserve context ownership and do not overwrite a newer preference.
Centralize this capture policy for preview, call microphone and camera capture.

## Steps

- [x] Reproduce missing saved camera and microphone capture with available replacements.
- [x] Extract one bounded capture/recovery policy and use it in preview and voice.
- [x] Verify refusal, cancellation, concurrent preference changes and real browser recovery.
- [x] Run frontend and required regressions, record evidence and commit.

## Execution record

Execution events below preserve reproductions and verification checkpoints.

- 2026-12-01T20:28:49.983493+00:00: start: Test saved IDs for unplugged camera/microphone devices; verify the dialog can recover without requiring an impossible change event on its sole remaining option.

- 2026-12-01T20:34:11.517685+00:00: verify: Missing saved camera/microphone regressions failed before recovery, and actual browser exact-ID capture timed out before the fix. Shared capture policy now serves preview, call microphone and camera startup, retries only missing-device errors with a discovered replacement, checks context around every awaited stage, and saves repaired choices only after success without overwriting newer preferences. Full frontend passes 3454 tests with 70 optional skips; lint and actual cross-gateway video/preview/device recovery pass. The initial helper row fixture and fake peer cleanup errors are retained separately from product reproductions. Evidence: artifacts/remediation/REV-31/. Broad required regressions continue.

- 2026-12-01T20:34:13.739758+00:00: commit: c9ffbc300f1d3da67120787b99c704eb717353fc

- 2026-12-01T20:48:15.508138+00:00: action: Final browser sources are checkpointed at 5b697be. Normal and shuffled frontend suites pass 3454 tests with 70 optional skips; 22 live Solid tests, current 17-case UI group, all three real capture paths, populated WAC/ACP room voice, Firefox and frontend gates pass. Native references and transfer tiers pass. Continue the combined native and remaining pod-session browser cases before final acceptance; logs: artifacts/remediation/preview-followup/. Preserve original product, fixture and restricted-subprocess failures.

- 2026-12-01T20:59:39.495550+00:00: final_acceptance: Final local acceptance: 3454 frontend tests with 70 optional skips, 22 live Solid tests and passing results for all 45 current required browser cases across recorded checkpoints. Final-source capture paths, WAC/ACP room voice, current UI, real-app offline bootstrap and Firefox sign-in/reload pass. Record: docs/acceptance/preview-extraction-5b697be.json. Physical/provider and native release evidence remain separate.
