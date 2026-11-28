# Round 172 — Final supported-feature audit and fixes

Created 2026-11-27. Planning baseline `a5b218e`. Status: complete locally; full-candidate acceptance is round 173.

## Objective

Finish one bounded audit of the existing supported MVP controls, repair confirmed
failures, and freeze a release candidate. This is not another feature-development
cycle or permission to expand rounds 130–171.

## Entry evidence

Baseline `a5b218e` completes round 171. Its fresh evidence is 2,987 frontend tests
and four targeted browser journeys, not a new complete acceptance run.
The current support matrix is [MVP_CAPABILITIES.md](docs/MVP_CAPABILITIES.md).

One concrete source lead already exists in `web/room-emoji.js`: cancelling the
name prompt can fall back to the filename, and deferred upload uses the live
modal room/socket. A late list event can also render into a different open room's
modal. These are source findings to reproduce, not completed runtime findings.

## Bounded work

- [x] List the advertised controls in supported room/DM modes and their existing
  capability gates. Record the target browser/OS and selected deployment services;
  browser website is the provisional MVP target based on the current user setup.
- [x] Make one pass through create/invite/approve/reload, friendship/DM entry,
  composer and attachments, edit/delete/reactions/pins/Saved/search/Forward,
  room management/settings, recording/calls and notifications.
- [x] Reproduce the room-emoji lead, including Cancel and account/room/socket
  replacement. Repair it if confirmed; preserve existing size/format limits.
- [x] Log each other finding with reproduction, affected supported surface,
  severity, owner and disposition. A source suspicion alone is not a blocker
  reproduction. Fix confirmed supported-function failures with appropriate tests.
- [x] Keep unrelated redesigns and new protocols outside this audit. Optional
  follow-up ideas do not become new MVP requirements.
- [x] Freeze the candidate product revision and record the exact remaining
  deployment/platform evidence required by rounds 174–175.

## Exit criteria

The supported surface and tested environments are explicit. Every confirmed
failure on that surface is fixed and verified; there is no known broken supported
control or unresolved data-loss/account-isolation/core-journey defect. Any lower
priority deferral has a named limitation and rationale and cannot contradict a
supported feature claim. Unknown behavior is not described as guaranteed working.

Deliver `docs/ROUND_172_CLOSEOUT.md` with the audit inventory, findings and exact
candidate revision. Then proceed to round 173; do not start another open-ended
audit or create additional rounds automatically.

## Completion

One bounded audit repaired the emoji, meme and GIF-account lifecycle failures.
The user selected browser on iOS/macOS/Linux and supplied the deployed Pages URL.
Exact browser versions/provider settings and physical results remain manual
evidence, not inferred passes. See [the closeout](docs/ROUND_172_CLOSEOUT.md)
for inventory, reproduced findings, candidate-freeze rule and deployment mismatch.
