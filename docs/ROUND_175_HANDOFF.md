# Round 175 physical and provider handoff

2026-11-27. **Not executed — actual devices/networks and service details required.**

The user selected **Firefox on iOS, macOS and Linux**. This requires real results
on those targets; Linux Chromium, fake capture and a mobile user-agent are not
physical iOS/macOS evidence. Packaged desktop was not selected. PWA installation
has not been selected separately from the iOS browser.

Use P01–P11 in [the acceptance record](MVP_FINISH_LINE_CHECKLIST.md) on the same
candidate that passes rounds 397–546 software acceptance and is actually deployed in round 174. Record
browser/OS versions and which person/device performed each case.

1. On each required browser/OS, test microphone/camera allow, deny and delayed
   permission Cancel. Record, cancel, hang up and redial; inspect the real OS
   capture indicators after teardown and after a late permission grant.
2. Use two different real networks for incoming calls, intelligible two-way
   audio/video, mute/camera, screen-share/OS Stop sharing, disconnect and redial.
   Record direct/relay diagnostics and observed quality without credentials.
   Unsupported OS APIs need an accurate, explicitly reviewed support statement
   and UI gating; do not mark an unavailable required feature passed.
3. Exercise the selected external Solid provider's actual sign-in/session
   restore, invite/approval/reload and supported retained/private/shared data.
   The selected provider is https://solidcommunity.net/. Its public OIDC
   discovery returned HTTP 200; no authenticated flow was tested. Local CSS
   7.3.0 WAC/ACP is separate evidence, not that provider's certification.
4. Test trusted OS notification activation into the correct account/conversation
   with the app open and backgrounded where supported. Closed-app push is
   optional for this MVP; foreground/in-app notifications remain required. If
   closed-app delivery is later claimed, supply the service/configuration and verify
   a real delivered message;
   browser permission or a registered subscription alone is not delivery proof.
5. Run the core two-person journey on the chosen iOS/macOS/Linux browsers and
   record sleep/resume/background behavior. Other OS/browser or packaged/PWA
   installation claims remain outside support until explicitly selected/tested.

Do not send private media, credentials or private account contents to this record.
Use disposable test messages/files, sanitized errors and browser/OS versions.
The user coordinates the second participant. No invitations or production messages
have been sent by this work. A product fix restarts full software acceptance on a new candidate
and requires the affected deployment/physical checks again.
