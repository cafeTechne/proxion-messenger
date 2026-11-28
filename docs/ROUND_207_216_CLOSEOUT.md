# Rounds 207–216 — owner controls, invites and account recovery

2026-11-28 (America/Detroit). **Complete locally.** Product candidate
`8aa95d1568a79caaa30394189d6d4b20d6cb2151`, service-worker shell cache **v350**.

## Implemented

- **207:** Gateway claim prompts deduplicate, contain rejected modal promises and
  discard results after account changes, reconnect/reset or fresh registration.
- **208:** Owner rows and self-removal confirmations retain the reviewed list and
  session revision. Refresh, reset and revoked ownership invalidate old actions;
  a late owner list cannot grant owner rights.
- **209:** Failed/throwing claim and owner-control sends report failure. An unsent
  initial claim code remains available for the next registration; accepted sends
  consume it. Root wiring reports a closed socket honestly and resets ownership
  state on teardown.
- **210:** Pending invites survive denied storage within the current page lifetime.
  Failed synchronous handoffs remain retryable; accepted handoffs consume once
  even if persistent removal is denied. This does not claim persistence across a
  reload when the browser denies all storage.
- **211:** Invite capture removes only `from`, preserving unrelated query values,
  room links, fragments and history state.
- **212:** Block state follows account/session identity. Old unblock controls
  cannot affect a replacement account; malformed snapshots preserve valid state.
  Same-account reconnects preserve blocks until the authoritative response.
- **213:** Paced pairing start/submit/approve/cancel frames are socket-bound and
  discarded on disconnect. Durable queued messages remain recoverable.
- **214:** Account sync contains denied reads/writes per preference/name so mutes
  still apply. Failed storage writes and refused sends do not advance the last
  synced marker; later snapshots retry. Unregistered accounts cannot push prefs.
- **215:** Browser and Python certificate verifiers require JSON integers in the
  JavaScript safe range. Issuers already produce integers; signed bytes/version
  are unchanged. Strings, fractions and booleans are not coerced into timestamps.
- **216:** Frozen-candidate full acceptance, current evidence and deferred checks.

## Verification

Before/after evidence retains **20 original failing frontend regressions** and
**four malformed timestamp variants accepted by the original Python verifier**.
Six Python tests cover both fields across string/fraction/bool inputs, including
negative rejection controls. Focused checks pass **149 frontend** and **17 Python
certificate** cases. Real Chromium DOM preflight and final Linux Firefox exercise
stale self-removal confirmations, an old claim prompt and a detached unblock
button, alongside existing controls. Browser fixtures are disposable/local.

The initial full frontend preflight failed one cache-version assertion because
it still expected v349 after the intentional v350 bump. Its log is retained; the
assertion now checks v350 and final frozen full acceptance passes.

Full frontend: **3110 passed, 64 optional skips**. Full backend:
**4942 passed, 15 optional skips, 224 warnings**. Required browser checks:
**41/41 effective passes**, zero required skips. All 41 required case entries passed on their original invocations.
All three native tier pass markers are present. Lint, i18n, cold paths,
whitespace and static build passed. Supplemental Linux Firefox 160.0.1 passed;
it is one additional journey and does not count as all 41 cases in Firefox.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 99.69 s |
| cross-gateway | passed | 193.61 s |
| native-references | passed | 490.33 s |
| native-transfers | passed | 329.46 s |
| native-combined | passed | 722.32 s |
| pod-required | passed | 426.32 s |
| pod-acp | passed | 465.66 s |
| pod-session | passed | 175.21 s |

Machine record: [MVP_8aa95d1.json](acceptance/MVP_8aa95d1.json). Raw evidence:
`artifacts/mvp-rc-8aa95d1.tar.gz` (67585 bytes), SHA-256
`b3bdf1a5ee1913819516184164b43994cdfbb3c0cff09b777fab7c720f19c684`. The archive is ignored by git and must be retained
separately. Product source trees remained unchanged throughout acceptance.

## Remaining boundaries

No push/deployment, public URL parity, real-account two-person interaction,
solidcommunity.net authentication or physical iOS/macOS signoff was performed.
Those checks remain deferred; overall MVP release signoff remains open. Closed-app
push stays optional. No additional rounds were silently added to this batch.
