# REV-26: Cached voice peer sessions discard a returning caller

Status: completed_local. Created from the real held-request rejoin journey in REV-25.
Order: 39. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

An accepted member who leaves and immediately rejoins must be able to call peers
that still cache their previous session. Refresh authoritative presence before
routing the new offer, and retain an early valid offer while a current poll is
pending. Continue rejecting old session traffic and mismatched pair identifiers.

## Steps

- [x] Reproduce the stale-peer offer rejection and pending refresh ordering.
- [x] Refresh and reconcile changed sessions without accepting old session packets.
- [x] Pass the real held-request three-browser rejoin journey under WAC/ACP.
- [x] Run focused/full tests and commit before the next finding.

## Execution record

Execution events below preserve the reproductions and verification checkpoints.

- 2026-12-01T19:21:53.457544+00:00: start: Reproduce the returning lower-WebID caller sending a new-session offer before another member’s next presence poll.

- 2026-12-01T19:24:06.590895+00:00: verify: Both new stale-peer tests failed before the fix and now pass. A changed sender session triggers authoritative presence refresh; early signed packets wait only for a matching session and cannot loop through the waiting queue. All 125 focused checks passed. The real held-request rejoin journey now restores three-way audio, then passes camera, screen, removal and reload under WAC; ACP also restored the held-request mesh and is finishing its reload check. Evidence: artifacts/remediation/REV-26/. Final broad acceptance remains pending.

- 2026-12-01T19:24:08.739509+00:00: commit: 4d10b160dca597f92051e73f258eb79e91c84808

- 2026-12-01T19:58:54.108829+00:00: final_acceptance: Final local acceptance: 3412 frontend tests with 70 optional skips, 22 live Solid tests, all 44 required browser cases passing across recorded checkpoints, and final WAC/ACP voice/text/accessibility journeys. Firefox HTTPS sign-in/reload, keyboard, axe and frontend gates also pass. Record: docs/acceptance/voice-ux-followup-93f5d0b.json. Physical/provider and native release evidence remain separate.
