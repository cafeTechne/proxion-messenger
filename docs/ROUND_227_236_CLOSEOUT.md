# Rounds 227–236 — delivery, notification and media recovery

2026-11-28 (America/Detroit). **Complete locally.** Tested product candidate:
`5bb2a72089992fe5308ee7d5b422739830390cca`, service-worker cache **v352**.

## Implemented

- **227:** A resend confirmed synchronously cannot rearm its confirmation timer
  or restore pending/failed feedback. Rejected resend promises are contained;
  missing confirmation still uses the existing timeout.
- **228:** Rate-retry callbacks require the current record/account and preserve
  manual-only retry policy. A synchronous confirmation cannot resurrect them.
- **229:** Concurrent pod writes for the same message coalesce. Saved/forgotten
  state invalidates older completion feedback; late failure cannot restore an
  obsolete pod-save note. Retry notes keep their own operation ownership.
- **230:** Delivery timers, retry buttons, pod writes and settled IDs are scoped
  to account/session identity. Root teardown checks that scope without clearing
  ordinary same-account reconnect recovery. Old controls/completions cannot act
  on a replacement account. This does not cancel an already-issued server request.
- **231:** Blocked history rewriting cannot abort notification URL handling.
  Existing query/fragment preservation and malformed-intent behavior remain.
- **232:** Cancelled/refused notification clicks remain retryable; successful
  opens remain deduplicated. Account tags, expiry and destination checks remain.
- **233:** Image metadata decoding respects its timeout and returns no dimensions
  when unavailable. A bitmap arriving late is closed, and decoder rejection is
  contained. Video metadata cleanup retains its existing behavior.
- **234:** Downscaled files use the actual canvas blob MIME and matching extension
  when WebP encoding falls back to PNG/JPEG. Unknown encodings fail explicitly;
  byte caps remain unchanged.
- **235:** Unread-icon drawing releases failed pending work so later unread
  updates can retry. Constructor/canvas failures cannot reject unhandled.
- **236:** Frozen-candidate full acceptance and current evidence/handoff records.

## Verification

Original-code evidence retains **13 failing regressions**; all 13 pass after the
fixes. Focused checks pass **70 frontend cases**. Real Chromium and final Linux
Firefox exercise synchronous confirmation via an actual Retry button, an old
account's retained Retry control, a cancelled notification click with real SHA-256
binding, and forced PNG fallback. PNG signature bytes, MIME and filename agree.
The existing dialog, ownership, clipboard, bookmark and other UI assertions remain.

Full frontend: **3132 passed, 64 optional skips**. Full backend:
**4942 passed, 15 optional skips, 225 warnings**. Required browser cases:
**41/41 effective passes**, zero required skips. All 41 required cases passed their original invocations.
All three native tier pass markers are present. Lint, i18n, cold paths, whitespace
and static build passed. Linux Firefox 160.0.1 passed the supplemental journey;
this does not claim all 41 cases ran in Firefox or certify physical platforms.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 102.5 s |
| cross-gateway | passed | 198.29 s |
| native-references | passed | 490.81 s |
| native-transfers | passed | 329.02 s |
| native-combined | passed | 716.74 s |
| pod-required | passed | 402.07 s |
| pod-acp | passed | 471.08 s |
| pod-session | passed | 177.23 s |

Machine record: [MVP_5bb2a72.json](acceptance/MVP_5bb2a72.json). Raw evidence:
`artifacts/mvp-rc-5bb2a72.tar.gz` (58589 bytes), SHA-256
`33a0d72660fdcda7a77dc842d1089ca669a889332aa0a5e237319fb9f52ab10d`. The archive is ignored by git; retain separately.
Product source trees remained unchanged throughout acceptance.

## Deferred signoff

No push/deployment, public URL parity, real-account two-person interaction,
solidcommunity.net authentication or physical iOS/macOS signoff was performed.
These checks remain deferred and overall MVP release signoff remains open.
Closed-app push remains optional. This batch ends at round 236.
