# Rounds 187–196 — autonomous lifecycle fixes and acceptance

2026-11-28 (America/Detroit). **Complete locally.** Product candidate:
`bcb83edfb66b43694d521335cf02580259fb8b3a`, shell cache **v347**.

## Changes

- **187:** Gateway review data, buttons and deferred confirmation belong to the
  initiating account/socket. Reset cancels that review's own confirmation without
  cancelling a newer shared dialog; scope changes clear retained review data.
- **188:** Decisions carry the URL shown in the confirmation. The gateway checks
  expected_new_url and storage compares the pending URL in the conditional update,
  so an unseen replacement cannot be approved/rejected by a stale decision.
- **189:** Offline/rejected gateway decisions remain retryable and show the existing
  failure message. New proposals for the same contact can be announced again.
- **190–191:** Connectivity requests coalesce; stale account/reset results and late
  dismissal responses are discarded. Blocked session storage, synchronous fetch
  errors and HTTP failures cannot bypass cleanup or crash the warning flow.
- **192:** Durable queue operations settle on transaction abort, roll back store
  exceptions and retry database opens. An old failed open cannot evict another
  account's cached connection; version changes close/invalidate the handle.
- **193:** Queue reads do not return old-account payloads, and restore cannot replay
  them after scope replacement, shutdown or leadership loss. Durable rows stay
  available for the proper account/leader to retry.
- **194:** Menu navigation skips hidden/inert/CSS-hidden ancestors. Old animation
  frames cannot steal focus after reopening, and close callbacks can transfer
  focus without the old opener overriding them.
- **195:** Video measurement releases URL, decoder, timers and event handlers once,
  including setup failure, timeout and late metadata/error callbacks.
- **196:** Complete frozen-candidate software acceptance, with no source/test edits
  while required acceptance was running.

Compatibility: the command field is optional for legacy clients; older commands
retain existing behavior. The server comparison requires an updated gateway;
shipping only the browser files does not add that guarantee to an old gateway.
No database migration or new conversation protocol was introduced.

## Regression and acceptance evidence

Retained baselines show **23 distinct failing frontend regressions and two backend
URL-review failures**. The queue baseline overlaps one earlier read regression;
it is counted once. Targeted rechecks passed 150 frontend checks and five backend
review checks. The batch adds 28 frontend and two backend tests, including coverage
of existing correct retry behavior and additional teardown cases.

Full frontend: **3053 passed, 64 optional skipped**. Full backend:
**4933 passed, 15 optional skipped**, 221 warnings retained.

Frontend lint, locale/generated-key checks, cold paths, whitespace and static
browser build passed. Locale coverage remains 1,234 canonical/referenced keys
with 15 existing non-English coverage warnings. Required browser cases do not
skip; optional unit/integration skips remain explicitly recorded.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 98.94 s |
| cross-gateway | passed | 197.57 s |
| native-references | passed | 485.4 s |
| native-transfers | passed | 330.18 s |
| native-combined | passed | 717.22 s |
| pod-required | passed | 402.53 s |
| pod-acp | passed | 447.0 s |
| pod-session | passed | 176.69 s |

All **41 required case entries** have passing evidence on this frozen candidate;
all three native completion markers are present. The Chromium reference-controls
journey includes actual shared-dialog review ownership, exact URL commands,
connectivity cancellation, and prior composer/image controls. That journey also
passed in **Linux Firefox 160.0.1**, with uncaught page errors fatal. Required
browser groups use Chromium 158 and local CSS 7.3.0; this is not a claim that
all required groups ran in Firefox or against Solid Community.

[Permanent manifest](acceptance/MVP_bcb83ed.json) records exact commands, versions,
source identities, per-case outcomes and log hashes. Retained raw evidence and
runner scripts are in `artifacts/mvp-rc-bcb83ed/`;
[download the archive](../artifacts/mvp-rc-bcb83ed.tar.gz) and retain it separately
from git. Its SHA-256 and size are in the manifest; the bulky static build stays
local and is excluded from the archive. The initial full frontend preflight's
outdated zero-argument factory source-pattern assertion is retained beside the
updated scope assertion and passing full candidate run.

## Deferred signoff

The user authorized these ten autonomous rounds and deferred deployment and
physical/provider checks. No production push/deployment, authentication,
invitation or message was performed. Actual Firefox on iOS/macOS, two-person
remote-network calls, physical capture/permissions, Solid Community sign-in and
trusted notification activation remain unverified. Closed-app push remains
optional. These local results do not declare final MVP readiness.
