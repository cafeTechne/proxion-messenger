# REV-29: The compact chat feed cannot be scrolled with the keyboard

Status: completed_local. Created from the active-room 320-pixel accessibility probe.
Order: 42. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

A scrollable chat log must be reachable and scrollable using the keyboard,
including an empty room below an active voice panel at a narrow viewport. Retain
message announcements and existing message/composer navigation.

## Steps

- [x] Reproduce the complete-page scrollable-region-focusable failure at 320 pixels.
- [x] Make the message log keyboard reachable.
- [x] Verify full-page accessibility and actual PageDown scrolling with active voice.
- [x] Run required UI and conversation journeys and commit.

## Execution record

Execution events below preserve the reproductions and verification checkpoints.

- 2026-12-01T19:35:04.040008+00:00: start: Extend the active voice journey to audit the complete room page and require a real Tab/PageDown path into the compact message log.

- 2026-12-01T19:37:34.323257+00:00: verify: The full active-room page reproduced scrollable-region-focusable at 320 pixels before the fix. The chat log is now keyboard reachable while retaining its log/live-announcement semantics. The required browser journey passes full-page axe, hit testing and composer visibility at 1280/768/390/320 pixels, then uses real Tab/Space/PageDown events to mute, navigate controls and scroll the compact log. Full frontend passed: 3412 tests, 70 optional skips. Evidence: artifacts/remediation/REV-29/ and artifacts/remediation/voice-followup/frontend.json. Final complete WAC/ACP and shared regressions remain pending.

- 2026-12-01T19:37:36.886155+00:00: commit: 48eaa7c1bcfd0bcab3777a248a2e9eb9def0eec5

- 2026-12-01T19:58:54.108829+00:00: final_acceptance: Final local acceptance: 3412 frontend tests with 70 optional skips, 22 live Solid tests, all 44 required browser cases passing across recorded checkpoints, and final WAC/ACP voice/text/accessibility journeys. Firefox HTTPS sign-in/reload, keyboard, axe and frontend gates also pass. Record: docs/acceptance/voice-ux-followup-93f5d0b.json. Physical/provider and native release evidence remain separate.
