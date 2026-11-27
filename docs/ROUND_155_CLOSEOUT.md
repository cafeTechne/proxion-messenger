# Round 155 — call teardown and bounded MVP signoff

Complete locally, recorded 2026-11-27. Rounds 151–155 are complete. No push,
deployment or universal platform/provider claim is included.

Three actual browser capture races were repaired: a cancelled pre-join preview
could retain late camera/microphone tracks; a camera finishing after hangup could
remain live; and a late screen stream could remain live and replace a track on a
closed connection. Generation/account/call guards stop those streams and refuse
stale UI changes. Screen restoration catches asynchronous replaceTrack failures.
The browser regression retains real received video and verified identities plus
permission/missing/busy-device failures, mute/camera, explicit/track-ended screen
stop, cancellation, decline, peer reload/disconnect and redial.

Final review also repaired native notification peer-DID → certificate-thread
selection. It resolves only through the current account's existing listed
relationship. Unknown device identities do not create or select conversations.
Actual worker/subpath browser coverage includes the real relationship routing
identity, slow restore, URL consumption and wrong-account refusal.

## Final required coverage

All 40 configured children across eight groups passed, with zero required skips.
The current `GROUPS` list was compared to passed script names, not just totals.

| Group | Passed children | Retained summary |
| --- | --- | --- |
| ui | 14 / 14 | `r155-ui-session-final.log` |
| cross-gateway | 7 / 7 | `r155-ui-cross-runner.log` |
| native-references | 1 / 1 | `r155-native-runner.log` |
| native-transfers | 1 / 1 | `r155-native-runner.log` |
| native-combined | 1 / 1 | `r155-native-runner.log` |
| pod-required | 6 / 6 | `r155-pod-runner.log` |
| pod-acp | 5 / 5 | `r155-acp-clean.log` |
| pod-session | 5 / 5 | `r155-ui-session-final.log` |

Native timings: references 482 s, transfers 330 s, combined 711 s. All original
142–150 crash, exact-retry, history, replay and policy assertions remain in their
assigned tiers. Pod-session now also requires real cross-mode calls and the
browser-to-browser private DM/Forward journey. CI retains explicit child/job
budgets and required prerequisites; no timeout/skip was converted to success.

Code/evidence revisions: call/capture implementation `c7c7f18`; isolated
notification-routing and test follow-up `67f254f`. Native/recovery production
adapters did not change in the follow-up. UI/session and the complete ACP group
were rerun after it; full frontend coverage also passed after the follow-up.
This records local execution, not a claim that remote CI ran.

- `r155-final-full-web-alias.log`: **2,895 passed, 64 skipped**.
- `r154-full-backend.log`: **4,929 passed, 15 skipped**; no backend product
  changes followed that full run. Existing warnings remain in its output.
- `r155-capture-regressions-2.log`: capture/voice/media/runner checks passed.
- `r155-notification-peer-route.log`: actual worker → mapped DM, subpath,
  twelve-second delayed sidebar, consumed cold URL, wrong-account and explicit
  denied-notification-permission cases passed.
- ESLint, locale generation/key checks, cold-path and whitespace checks passed.
  The final shell cache is v339.

## Initial failures and rechecks

The first final pod invocation had two ACP failures; its failed result remains
in `r155-pod-runner.log`. One room-asset test clicked without waiting for an
available control. The helper now waits for an enabled verified asset button;
expected bytes and timeout are unchanged. The blocked-inbox cleanup assertion
failed once while the message remained unshown. Its cause was not established;
the assertion passed unchanged in the isolated rerun and again in the clean full
ACP group. Failure-only diagnostics are retained. These initial failures are not
erased or counted as passes in the original invocation.

`r155-acp-recheck.log` records both isolated passes; `r155-acp-clean.log` records
the complete clean required ACP group. There is no remaining reproduced P0/P1
blocking defect in the tested supported software journeys. This is a bounded
MVP validation result, not a guarantee that unknown/provider timing defects
cannot exist.

## Platform and release boundary

`MVP_PLATFORM_CHECKS.md` separates actual automated browser evidence from
physical microphones/cameras, trusted OS notification focus/openWindow, mobile,
packaged desktop, external providers/Web Push and remote NAT/TURN. Those checks
remain unverified here and are not reported as passed. Injected browser faults
and fake media do not certify hardware or every operating system.

No new feature rounds were added. Native primary-only media, device-local DM
plaintext history, existing limits and retained prepared retries remain as
specified in the current MVP capability matrix. The user handles pushes.
