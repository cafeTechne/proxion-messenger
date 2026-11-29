# MVP platform evidence boundaries

## Current autonomous candidate — rounds 397–546

2026-11-29: product candidate `f35944c`, shell cache v358. All 150 bounded
contracts were verified; eight repair areas were implemented. Full frontend/backend
and all 41 required browser cases passed their first invocations. See the
[closeout](ROUND_397_546_CLOSEOUT.md) and [ledger](rounds/397-546.json).
The historical empty-resource cause remains unresolved despite related retry
repairs. Deployment and physical/provider signoff remain deferred.


## Historical candidate — rounds 247–396

2026-11-29: product candidate `0f0d2a3`, shell cache v357. All 150 bounded
contracts were verified; ten repair areas were implemented. Full frontend/backend
and 41 required browser cases have passing evidence, including one unchanged ACP
DM recheck; its initial failure remains recorded. See the [closeout](ROUND_247_396_CLOSEOUT.md)
and [per-round ledger](rounds/247-396.json). Deployment and physical/provider
signoff remain deferred. Earlier records are historical.


## Historical candidate — rounds 237–246

2026-11-28: product candidate `cea8393`, shell cache v355. Requested old-plan
cleanup and Russian-to-Ukrainian replacement are implemented. Rounds 237–245
are implemented; round-246 frozen software acceptance passed. Deployment
and physical/provider signoff remain deferred. Earlier records are historical.


## Historical candidate — rounds 227–236

2026-11-28: product candidate `5bb2a72`, shell cache v352. Rounds 227–235
are implemented; round-236 frozen software acceptance passed. Deployment
and physical/provider signoff remain deferred. Earlier records are historical.


## Historical candidate — rounds 217–226

2026-11-28: product candidate `eafee7c`, shell cache v351. Rounds 217–225
are implemented; round-226 frozen software acceptance passed. Deployment
and physical/provider signoff remain deferred. Earlier records are historical.


## Historical candidate — rounds 207–216

2026-11-28: product candidate `8aa95d1`, shell cache v350. Rounds 207–215
are implemented; round-216 frozen software acceptance passed. Deployment
and physical/provider signoff remain deferred. Earlier records are historical.


## Historical candidate — rounds 197–206

2026-11-28: product candidate `b77c042`, shell cache v349. Rounds 197–205
are implemented; full round-206 software acceptance passed. Deployment and
physical/provider signoff remain deferred. Earlier candidate records below are
historical evidence.

## Historical candidate — rounds 187–196

Rounds 187–195 are implemented on `bcb83ed` (shell cache v347); round 196
full software acceptance passed. Deployment and physical/provider checks
remain deferred. The earlier candidate records below are historical and do not
certify this new revision.


Current product candidate is `e686982` (v346), with round-186 software acceptance passed.
Physical/device/provider signoff remains deferred. The earlier public probe below
is historical and does not identify the deployment of this new candidate.

Historical record, updated 2026-11-27 for candidate `269073d`: the user selected browser on iOS,
macOS and Linux. Linux Chromium is automated locally; iOS/macOS versions and
physical results remain unverified. Packaged desktop is outside this release.
The supplied public app reports cache v334 versus candidate v344; deployment
parity and actual Solid/push services remain unconfirmed. See
[round 173](ROUND_173_CLOSEOUT.md) and [the handoff](ROUND_174_HANDOFF.md).

Historical 2026-11-26 boundary record follows. Local automated browser evidence is distinct from deployment and
physical-device evidence. This file does not add features or reopen old rounds.

| Environment / claim | Evidence | Remaining check |
| --- | --- | --- |
| Linux Chromium, actual app/gateways and local Solid OIDC | Fresh candidate evidence in `ROUND_173_CLOSEOUT.md`, including retained initial failure/recheck | User deployment must run the same revision |
| Actual WAC and ACP storage | Fresh candidate CSS 7.3.0 WAC/ACP journeys | External Solid provider compatibility is not certified |
| Camera/microphone/screen lifecycle | Fake capture with real remote WebRTC tracks; injected denied/missing/busy API errors; delayed capture and track-ended teardown | Physical device/OS permission, actual device switching and capture indicators |
| Notification navigation | Actual worker/app/subpath, injected handler call, slow sidebar, account refusal and denied browser notification permission | Trusted OS click focus/openWindow and external Web Push delivery |
| Two real users on remote networks | Existing product routing and local signed-media coverage | Actual NAT/firewall/TURN reachability, audio/video quality |
| Packaged desktop WebView | No packaged-device verification in these local browser runs | Build/install/start, permissions, background/tray and OS notifications |
| Required iOS browser / optional installed PWA | No physical iOS verification in these local browser runs; PWA install not selected | Camera/mic, installed navigation, sleep/resume and background restrictions |
| Required macOS browser / other engines | macOS unverified; additional OS/engines not inferred from Linux Chromium | Run supported-platform smoke/manual checks before making platform-specific release claims |

A useful physical two-person pass follows the existing MVP journey: create and
invite; approve without another sign-in; reload both clients; room chat; member
Add friend and Send DM; encrypted file/voice Forward; call, mute/camera changes,
screen stop from the OS, hangup and redial. Check OS capture indicators stop after
cancel/hangup, including slow permission prompts. Then verify notification entry
and sign-out/account replacement without exposing the former account's threads.
Record actual browser/OS versions and failures. These are validation tasks, not
new protocols, infrastructure work or a request to publish the application.

Selected MVP environment clarification (2026-11-27): Firefox on iOS, macOS and
Linux, using https://solidcommunity.net/. Public OIDC discovery succeeded; actual
provider sign-in and physical-device journeys remain pending. A supplemental Linux
Firefox 160.0.1 reference-controls journey passed. Closed-app push is optional;
foreground/in-app notifications remain required. See the round-173 closeout and
round-174/175 handoffs for the evidence boundaries.

Current frozen-candidate results: [rounds 182–186 closeout](ROUND_182_186_CLOSEOUT.md)
and [manifest](acceptance/MVP_e686982.json). All 41 required case entries passed;
manual/deployment signoff remains deferred.

Earlier candidate: [rounds 187–196 closeout](ROUND_187_196_CLOSEOUT.md) and
[manifest](acceptance/MVP_bcb83ed.json). All 41 required case entries passed;
manual/deployment signoff remains deferred.

Current candidate: [rounds 197–206 closeout](ROUND_197_206_CLOSEOUT.md) and
[manifest](acceptance/MVP_b77c042.json). All 41 required case entries passed;
manual/deployment signoff remains deferred.
