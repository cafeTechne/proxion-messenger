# Round 175 — Physical devices, remote calls and selected providers

Created 2026-11-27. Planning baseline `a5b218e`. Status: planned, not executed.

## Objective

Close the remaining real-environment evidence gaps for the explicitly supported
MVP target, using the same validated/deployed candidate as round 174.

## Scope and participation

Use [MVP_PLATFORM_CHECKS.md](docs/MVP_PLATFORM_CHECKS.md) and the round-175 rows in
[the manual checklist](docs/MVP_FINISH_LINE_CHECKLIST.md). Record devices, OS/browser
versions, network conditions and selected external services before claiming support.
Browser-first is provisional; packaged desktop, mobile/PWA and additional browser
engines are release targets only when explicitly selected and verified.

## Work

- [ ] Use physical microphone/camera devices: allow, deny, cancel a slow prompt,
  switch devices, start/stop recording, cancel/hang up and redial. Verify actual
  OS capture indicators stop, including after a delayed grant.
- [ ] Run two-person calls across different real networks. Verify incoming call,
  bidirectional audio/video, mute/camera, screen sharing, OS Stop sharing,
  disconnect/reconnect and hangup. Record ICE route/relay diagnostics and practical
  quality without publishing network credentials or private call content.
- [ ] Verify TURN on the selected deployment when required by its support claim.
  A localhost/fake-device call does not establish NAT/firewall reachability.
- [ ] Exercise the actual selected Solid provider's authentication/session restore,
  invitation/membership, retained room history and supported private/shared assets.
  Local CSS WAC/ACP evidence does not certify that provider.
- [ ] Check trusted OS notification clicks in warm/cold/background states and
  account replacement. If external Web Push is a supported deployment feature,
  prove registration and actual remote delivery; permission alone is insufficient.
- [ ] For each additionally selected mobile/PWA or packaged desktop target, test
  install/start, permissions, sleep/resume/background restrictions and OS entry.
  Otherwise mark it outside this MVP's support claim, not tested-and-passing.
- [ ] Record failures, fix supported-function defects and repeat round 173 and
  affected deployment/physical checks for a changed product candidate.

## Exit criteria

Every required selected-environment check has actual evidence. An untested or
failed required check stays open. Excluding an environment/service requires an
explicit support decision and accurate user-facing claims/gating; it cannot be
used to hide a failure of an advertised supported feature.

Deliver `docs/ROUND_175_CLOSEOUT.md` with the completed environment matrix and
manual results. User/devices/networks/service access are required; local tools
alone cannot complete this round.
