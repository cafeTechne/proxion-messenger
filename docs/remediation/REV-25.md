# REV-25: An old voice poll can block a new channel session

Status: completed_local. Created from follow-up room voice lifecycle inspection.
Order: 38. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

A request from a previous voice session must not block polling, participant
discovery or signaling after leaving and rejoining. Its late completion must not
clear a newer poll or update the newer session's UI. Preserve serialization within
a single session and the independent media expiry deadline.

## Steps

- [x] Reproduce a delayed poll across leave/rejoin and late completion ordering.
- [x] Scope polling ownership to the current lifecycle.
- [x] Verify peer discovery and delayed response rejection after rejoin.
- [x] Run focused checks and affected browser journeys, then commit.

## Execution record

Execution events below preserve the reproductions and verification checkpoints.

- 2026-12-01T19:16:40.766180+00:00: start: Add regressions for an old pending discovery poll blocking leave/rejoin, and for its late completion clearing a newer poll lock.

- 2026-12-01T19:21:16.894401+00:00: verify: Two deterministic failures reproduced stale poll blocking. Poll ownership is now scoped to the lifecycle and late old completion cannot clear a newer lock; an added idle-observation regression also passes. 123 focused tests and the full frontend suite passed (3406 passed, 70 optional skips); lint and whitespace passed. The new real-browser held-request rejoin check exposed a separate stale remote-peer-session offer rejection. Preserve that failure in artifacts/remediation/REV-25/browser.log and address it as REV-26 before cumulative browser acceptance.

- 2026-12-01T19:21:20.201613+00:00: commit: 093a1df652bcbdb9128c75dcf8f291831ed7515a

- 2026-12-01T19:58:54.108829+00:00: final_acceptance: Final local acceptance: 3412 frontend tests with 70 optional skips, 22 live Solid tests, all 44 required browser cases passing across recorded checkpoints, and final WAC/ACP voice/text/accessibility journeys. Firefox HTTPS sign-in/reload, keyboard, axe and frontend gates also pass. Record: docs/acceptance/voice-ux-followup-93f5d0b.json. Physical/provider and native release evidence remain separate.
