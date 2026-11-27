# MVP platform evidence boundaries

2026-11-26. Local automated browser evidence is distinct from deployment and
physical-device evidence. This file does not add features or reopen old rounds.

| Environment / claim | Evidence | Remaining check |
| --- | --- | --- |
| Linux Chromium, actual app/gateways and local Solid OIDC | Required browser gates and unit suites; final totals in `ROUND_155_CLOSEOUT.md` when complete | User deployment must run the same revision |
| Actual WAC and ACP storage | Local CSS 7.3.0 access-control journeys | External Solid provider compatibility is not certified |
| Camera/microphone/screen lifecycle | Fake capture with real remote WebRTC tracks; injected denied/missing/busy API errors; delayed capture and track-ended teardown | Physical device/OS permission, actual device switching and capture indicators |
| Notification navigation | Actual worker/app/subpath, injected handler call, slow sidebar, account refusal and denied browser notification permission | Trusted OS click focus/openWindow and external Web Push delivery |
| Two real users on remote networks | Existing product routing and local signed-media coverage | Actual NAT/firewall/TURN reachability, audio/video quality |
| Packaged desktop WebView | No packaged-device verification in these local browser runs | Build/install/start, permissions, background/tray and OS notifications |
| Mobile browser / installed PWA | No physical mobile verification in these local browser runs | Camera/mic, installed navigation, sleep/resume and background restrictions |
| Windows/macOS and other browser engines | Not inferred from Linux Chromium | Run supported-platform smoke/manual checks before making platform-specific release claims |

A useful physical two-person pass follows the existing MVP journey: create and
invite; approve without another sign-in; reload both clients; room chat; member
Add friend and Send DM; encrypted file/voice Forward; call, mute/camera changes,
screen stop from the OS, hangup and redial. Check OS capture indicators stop after
cancel/hangup, including slow permission prompts. Then verify notification entry
and sign-out/account replacement without exposing the former account's threads.
Record actual browser/OS versions and failures. These are validation tasks, not
new protocols, infrastructure work or a request to publish the application.
