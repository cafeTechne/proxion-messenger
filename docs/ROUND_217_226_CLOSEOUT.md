# Rounds 217–226 — modal, call and session-control recovery

2026-11-28 (America/Detroit). **Complete locally.** Tested product candidate:
`eafee7c47db6a659b17b5880c94211442891f7a9`, service-worker cache **v351**.

## Implemented

- **217:** Held owner claims/removals, gateway-change decisions, export tickets
  and composer schedule commands are discarded when their socket is lost.
  Reconnection cannot silently replay an intent whose UI context has expired;
  durable queued messages keep their existing recovery behavior.
- **218:** The focus observer discovers visible dialogs inserted inside wrappers.
- **219:** Removing an enclosing subtree releases its dialog from the focus stack,
  clears the background inert state and restores a usable opener.
- **220:** Hiding/showing a modal ancestor releases/reacquires focus ownership;
  required gates and nested dialogs retain their existing behavior.
- **221:** Deferred initial focus chooses current visible controls after open-time
  DOM replacement rather than targeting a detached control.
- **222:** Raw ICE entries filter each URL instead of passing invalid schemes to
  RTCPeerConnection alongside a valid URL. Normalization copies the saved entry
  and retains credentials; no provider endpoints or service defaults changed.
- **223:** ICE probe completion clears its timer and candidate handler on success,
  rejection and timeout. Late candidates cannot mutate returned results, and an
  offer arriving after timeout cannot start a late local description.
- **224:** Export/import URL/header setup errors report failure, request no ticket,
  settle without an unhandled promise rejection and allow a fresh retry.
- **225:** Malformed gateway-review snapshots preserve valid pending proposals.
  Proposal identity invalidates stale confirmations after intervening changes,
  including an address changing away and back. Identical refreshes remain valid.
- **226:** Frozen-candidate full acceptance and current evidence/handoff records.

## Verification

Original-code evidence retains **eight failing logic regressions** and **five
real-browser focus assertion failures**. Nine added unit tests include a positive
unchanged-review case. Focused checks pass **142 frontend cases**. Chromium and
Linux Firefox exercise nested insertion, wrapper removal, ancestor hide/show and
control replacement alongside the prior UI journey; all five assertions passed.

Full frontend: **3119 passed, 64 optional skips**. Full backend:
**4942 passed, 15 optional skips, 224 warnings**. Required browser cases:
**41/41 effective passes**, zero required skips. All 41 required cases passed their original invocations.
All three native tier pass markers are present. Lint, i18n, cold paths, whitespace
and static build passed. Linux Firefox 160.0.1 passed the supplemental journey;
this does not claim all 41 cases ran in Firefox or certify physical platforms.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 102.14 s |
| cross-gateway | passed | 192.81 s |
| native-references | passed | 480.35 s |
| native-transfers | passed | 318.46 s |
| native-combined | passed | 720.56 s |
| pod-required | passed | 410.48 s |
| pod-acp | passed | 470.18 s |
| pod-session | passed | 172.71 s |

Machine record: [MVP_eafee7c.json](acceptance/MVP_eafee7c.json). Raw evidence:
`artifacts/mvp-rc-eafee7c.tar.gz` (59768 bytes), SHA-256
`dc34935051261b92e7930c0d2c9138ae402ebc15aa0310f03fc759069bd41431`. The archive is ignored by git; retain separately.
Product source trees remained unchanged throughout acceptance.

## Deferred signoff

No push/deployment, public URL parity, real-account two-person interaction,
solidcommunity.net authentication or physical iOS/macOS signoff was performed.
These checks remain deferred and overall MVP release signoff remains open.
Closed-app push remains optional. This batch ends at round 226.
