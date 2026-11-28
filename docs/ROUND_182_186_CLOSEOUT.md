# Rounds 182–186 — pod sync and complete software acceptance

2026-11-27 (America/Detroit). **Complete locally.** Product candidate:
`e6869820ecda6ffab4ce60547630158fdaabcf11`, shell cache **v346**.

## Implemented fixes

- Pod mute/block/settings hydration rejects late results after account/session
  changes or disabling sync. Preferences changed locally during a read win over
  that older snapshot; an applied theme updates the UI and picker immediately.
- Block/unblock preserves retryable state and reports the existing failure
  message when offline, when an adapter rejects the command, or when send throws.
  No pod mirror or success toast follows a rejected send. Connected gateway
  block commands remain optimistic; this change does not add an acknowledgement
  protocol or claim durable server confirmation.
- Mute/unmute still updates visible controls and attempts opt-in synchronization
  when local storage rejects persistence. The existing failure toast is shown;
  persistence across reload is not claimed after a failed local write.

Nine failing regressions were reproduced before these fixes; 24 targeted checks
passed afterward. Combined with rounds 177–181, the run adds 23 tests and fixes
21 reproduced regression failures without adding a conversation protocol.

## Frozen-candidate acceptance

Frontend: **3025 passed, 64 optional skipped**. Backend: **4931 passed, 15 optional skipped**, 221 warnings retained.

Full repository frontend lint, locale/generated-key checks, cold paths,
whitespace and static browser build passed. Locale coverage remains 1,234
canonical/referenced keys with 15 existing non-English coverage warnings.
Optional unit/integration skips are retained; no required browser case skipped.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 101.96 s |
| cross-gateway | passed | 193.45 s |
| native-references | passed | 487.62 s |
| native-transfers | passed | 319.38 s |
| native-combined | passed | 715.55 s |
| pod-required | passed | 407.59 s |
| pod-acp | passed | 456.59 s |
| pod-session | passed | 168.42 s |

All **41/41 required browser case entries** have passing evidence on the frozen
candidate, with all three native tier completion markers. Initial process results
are retained in the manifest, not replaced with results from older candidates.
The supplemental reference-controls journey also passed in Linux Firefox 160.0.1
with page errors fatal. Required groups use Chromium 158 and local CSS 7.3.0;
Firefox supplementation does not imply the whole suite ran in Firefox.

[Permanent manifest](acceptance/MVP_e686982.json) records commands, versions,
source-tree identities, per-case results and raw log hashes. Raw logs and runner
scripts are in `artifacts/mvp-rc-e686982/`;
[download the evidence archive](../artifacts/mvp-rc-e686982.tar.gz) and retain it
separately from git. The manifest records its SHA-256 and byte count. The bulky
static build is retained locally but omitted from the archive.

Initial bounded-check failures (restricted subprocess/socket access, a missing
DOM-double dispatchEvent implementation and the locale subprocess restriction)
remain beside passing rechecks. The full acceptance run uses the required local
process/network access. Source/tests remained unchanged throughout that run.

## Deferred evidence

The user deferred manual rounds 174–176 to authorize this autonomous work.
No push, deployment, provider sign-in, production invitation or message was
performed. Actual Firefox/iOS/macOS devices, Solid Community authentication,
two-person deployment flows, physical permissions, remote-network media and
notification activation remain unverified. Closed-app push remains optional.
These software results do not declare final MVP readiness.
