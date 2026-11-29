# Rounds 397–546 — MVP repair and verification closeout

2026-11-29 (America/Detroit). Complete locally on product candidate
`f35944c10eb407ad0c9de190cc140a7aca9d3745`, service-worker cache **v358**.

## Scope and results

The [master plan](PLAN_ROUNDS_397_546.md) covers 150 named contracts across
15 domains, distinct from the preceding 150. All selected contracts already had
passing baseline evidence; they are reported as **verified existing**, not 150
new features or 150 newly discovered defects. Additional negative regressions
led to **eight repair areas** and **14 new frontend/four new backend tests**.
The [machine ledger](rounds/397-546.json) records every exact assertion, source
candidate and report hash. Round 527 explicitly maps the old cache-version test
label v357 to v358; its behavior is unchanged. Root planning clutter remains
absent; historical plans and closeouts are retained in docs/Git.

## Repairs

| Area | Resulting behavior |
| --- | --- |
| BLOCKED_CLEANUP | Keep blocked drop bodies hidden; acknowledge cleanup only after successful DELETE/already-absent, and retry failed background deletions. |
| SAVED_DB | Release cached Saved database connections on version change, allowing deletion and clean reopening. |
| PIN_SOCKET | Contain a socket closing during extra-pin panel requests rather than rejecting panel opening. |
| TYPING | Match typing events to the conversation type and remove expired typing identities. |
| SAFETY_UI | Ignore old-account safety-number results and contain denied storage or rejected crypto calculations. |
| DIALOG_CANCEL | Choose an enabled, non-inert cancel control for overlay/header dismissal. |
| POD_HEALTH | Ignore stale account/sign-in response observations and make health startup idempotent. |
| KIT_DOWNLOAD | Treat reminder storage as best effort after the recovery kit has already downloaded. |

Retained original runs reproduce **13 failing frontend regressions**, a standalone
duplicate-start probe (two online probes instead of one), and **four failing
backend cleanup regressions**. The repaired focused frontend run passes **182**
cases; the entire pod-bridge policy file passes **64**. The first duplicate-start
unit draft omitted probeUrl; that harness error is documented rather than counted
as an application defect. The corrected test and original/repaired standalone
probe pass/fail for the intended reason. An old typing-expiry fixture now uses
room_id for its room view, preserving its expiry assertion. The original sandbox
backend attempt stalled and was stopped; only the permitted run is counted as a
reproduction. Before/after logs and the complete repair patch are archived.

## Prior ACP cleanup observation

The previous candidate's initial ACP DM test left an unreadable zero-byte resource
while the blocked message stayed hidden. Its unchanged recheck passed, but that
did not establish a cause. Review now proves two related gaps: a blocked GET
reported 404 even when its DELETE failed, and the closed-app scan marked failed
deletions as examined, preventing retry. Both are repaired and covered for HTTP
failure and raised exception. Blocked content remains hidden; unreadable inbox
items are not blindly deleted. **The historical empty-resource cause remains
unresolved**, and these repairs are not claimed as its proven explanation.
The previous archive is embedded, with its hash and original/recheck evidence.

## Numbered batches

| Rounds | Domain | Repair association |
| --- | --- | --- |
| 397–406 | Inbox delivery and blocked-sender cleanup | BLOCKED_CLEANUP |
| 407–416 | Saved references and database lifecycle | SAVED_DB |
| 417–426 | Pins and panel recovery | PIN_SOCKET |
| 427–436 | Message rendering and content safety | Existing contracts verified; no new implementation |
| 437–446 | Typing and mention ownership | TYPING |
| 447–456 | Emoji composition and keyboard input | Existing contracts verified; no new implementation |
| 457–466 | Scheduled message acknowledgement | Existing contracts verified; no new implementation |
| 467–476 | Forwarding and destination ownership | Existing contracts verified; no new implementation |
| 477–486 | Blocks and muted conversations | BLOCKED_CLEANUP |
| 487–496 | Encryption indicators and status banners | SAFETY_UI |
| 497–506 | Dialog and edit ownership | DIALOG_CANCEL |
| 507–516 | Pod session health and recovery | POD_HEALTH, KIT_DOWNLOAD |
| 517–526 | Tab ownership and takeover | Existing contracts verified; no new implementation |
| 527–536 | Service worker and cached shell | Existing contracts verified; no new implementation |
| 537–546 | Linked devices, pairing and gateway changes | Existing contracts verified; no new implementation |

Associations describe a domain, not a claim that every baseline assertion in
that batch failed. Detailed source review notes remain in the ledger/manifest.

## Frozen final verification

Frontend: **3212 passed, 64 optional skips**. Backend:
**4948 passed, 15 optional skips, 225 warnings**.
All **41 required browser cases passed their first invocations** on this candidate,
with zero required skips. All three native tier completion markers are present.
Lint, i18n, cold-path checks, whitespace and the static build passed. Existing
missing-key warnings in the other 14 draft locales remain; Ukrainian has none.
The Linux Firefox supplemental control journey passed. It is one journey, not
all 41 cases in Firefox or certification of physical iOS/macOS/provider access.
Backend warnings remain recorded; no claim is made that all background task
warnings have been eliminated.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 104.19 s |
| cross-gateway | passed | 194.86 s |
| native-references | passed | 493.47 s |
| native-transfers | passed | 328.94 s |
| native-combined | passed | 706.24 s |
| pod-required | passed | 422.58 s |
| pod-acp | passed | 478.34 s |
| pod-session | passed | 173.78 s |

Product source trees stayed unchanged throughout acceptance. Machine record:
[MVP_f35944c.json](acceptance/MVP_f35944c.json). Raw archive:
`artifacts/mvp-rc-f35944c.tar.gz` (925262 bytes), SHA-256
`1c0d29fa2c47af4e3b0b4a20671c61db141c699206dc07705c3bfeef14b16132`. It contains baseline/final assertions, original/repaired
regressions, domain reviews, runners and required logs. The archive is ignored
by Git; retain it separately.

## Deferred signoff

Deployment/public revision parity, real-account two-person interaction,
solidcommunity.net authentication and physical iOS/macOS checks remain deferred.
No push, deployment or production messages were performed. Overall MVP release
signoff remains open; closed-app push remains optional. This programme ends at
round 546 without automatically adding another batch.
