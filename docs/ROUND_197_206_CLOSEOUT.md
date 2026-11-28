# Rounds 197–206 — pairing and account-scoped UI recovery

2026-11-28 (America/Detroit). **Complete locally.** Product candidate:
`b77c04202691fe05c19b3030b04ab3dca62b85b1`, shell cache **v349**.

## Implemented work

- **197:** Pairing validates the connection, binds its context to account/session,
  device and socket, and cancels on teardown without uncaught send failures.
- **198:** Safety digests, certificate signing and history export cannot complete
  against a cancelled/replaced code or device. Approval is deduplicated and its
  button appears after the locally derived safety code is ready.
- **199:** Incoming certificates are verified for this device/account before
  storage/import. Failed certificate persistence cannot claim success, import
  history or schedule reload. Late verification/import/reload work is discarded.
  History import captures its account for the whole batch, guards each save and
  counts only successful writes.
- **200:** Gateway start/submission/error responses carry correlation fields;
  approval identifies its pairing code. Client events must fit the active role
  and code. Legacy ordered-start/optional-field compatibility remains, and the
  certificate format/database schema are unchanged. Full correlation of interleaved
  pairing flows requires the updated gateway; fallback cannot add missing
  correlation fields to an older server.
- **201:** Failed/rejected request actions retain their cards for retry. Pending
  actions deduplicate, stale account actions are ignored and teardown clears
  retained requests. Injective card IDs avoid 32-bit WebID hash collisions.
- **202:** Clipboard absence/failure opens fallback copy; stale completions and
  button timers are ignored. Cleared address/QR state no longer remains visible.
- **203:** Profile autosave follows account/session identity, contains denied
  reads/writes and preserves fields for retry without false saved feedback.
- **204:** Foreground notification construction failures cannot interrupt message
  processing. Old-account notification clicks cannot navigate current threads;
  notification handlers/timers close on teardown. Closed-app push is unchanged.
- **205:** Toasts keep distinct actions, ignore removed/stale callbacks and remain
  paused while hovered/focused, including repeats. Notification sound contexts
  close after playback, failure or teardown.
- **206:** Full frozen-candidate acceptance and retained before/after evidence.

## Reproductions and real pairing recheck

Baselines retain **32 failing frontend regressions and three backend correlation
failures**; the batch adds 37 frontend and three backend tests, including collision
coverage. Targeted checks passed 99 frontend and 15 backend pairing cases.

The first real pairing preflight failed to display the primary code. Investigation
identified an overly broad guard depending on transport initialization generation.
A regression test reproduced that scope instability; the guard now follows
account/session identity while still binding the original socket/device. Temporary
diagnostics were removed. Three fresh complete two-browser linking preflights then
passed, including safety-code matching, certificate persistence, delegated
reauthentication and the Linked Devices list. The initial failed log, diagnostic
log and all three passing rechecks remain in the evidence archive. They are not
relabeled as a passing initial preflight.

Four more event-order regressions were found during implementation: late
submitted, cancelled, invalid or error frames could suppress the reload after
certificate persistence. Real-certificate reproductions and targeted tests failed
before the terminal-state guard and passed afterward. Intermediate candidate
542d2c6 was explicitly superseded; its WAC attachment failure (with an unchanged
passing child recheck) and ACP inbox-cleanup failure remain recorded without
attributing them to a proven cause or claiming the terminal fix repaired them.
Fresh complete acceptance was restarted on b77c042. See
[superseded record](acceptance/SUPERSEDED_542d2c6.json). That earlier mixed-source
run is not used as acceptance for this candidate.

The existing pairing smoke now waits for both complete eight-digit locally derived
codes before comparing them. It retains the match assertion and existing timeout
values; it does not accept an empty or mismatched code.

## Frozen-candidate acceptance

Full frontend: **3090 passed, 64 optional skipped**. Full backend:
**4936 passed, 15 optional skipped**, 224 warnings retained.

Frontend lint, generated locale/key checks, cold paths, whitespace and static
browser build passed. Locale coverage remains 1,234 canonical/referenced keys
with 15 existing non-English coverage warnings. Optional unit/integration skips
remain recorded; no required browser case skipped.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 102.01 s |
| cross-gateway | passed | 198.52 s |
| native-references | passed | 483.35 s |
| native-transfers | passed | 329.01 s |
| native-combined | passed | 705.67 s |
| pod-required | passed | 427.97 s |
| pod-acp | passed | 475.44 s |
| pod-session | passed | 172.64 s |

All **41 required case entries** have passing evidence on this candidate, with
all three native completion markers. Source/tests remained unchanged during
acceptance. The required cross-gateway group includes complete real pairing.
The reference-controls journey adds real-DOM request retry, clipboard fallback,
cleared address and distinct/stale toast actions. That extended journey also
passed in **Linux Firefox 160.0.1**, with page errors fatal. Required browser
groups use Chromium 158 and local CSS 7.3.0; Firefox supplementation does not
certify the whole suite in Firefox or real Solid Community authentication.

[Manifest](acceptance/MVP_b77c042.json) records exact commands, versions, source
identities, outcomes and log hashes. Raw logs/runner scripts are in
`artifacts/mvp-rc-b77c042/`. [Download the evidence archive](../artifacts/mvp-rc-b77c042.tar.gz)
and retain it separately from git; its SHA-256 and byte count are in the manifest.
The bulky static build stays local and is excluded from the archive. The archive
also contains the separately hashed superseded-run archive.

## Deferred signoff

No production push/deployment, authentication, invitation or message was performed.
Actual Firefox on iOS/macOS, physical capture/permissions, remote-network media,
Solid Community sign-in and trusted OS notification activation remain deferred.
Closed-app push remains optional and was not expanded in this batch. Local
acceptance does not declare final MVP readiness.
