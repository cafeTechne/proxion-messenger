# MVP work and evidence ledger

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


## Autonomous follow-up — 2026-11-27

The user deferred manual checks and authorized autonomous follow-up. Rounds
177–185 repaired composer/dialog and pod-sync/action failures. Current product
candidate is `e686982`, shell cache v346; round 186 full software acceptance passed.
Round-173 results below belong to the older candidate and do not certify these
changes. No deployment or physical acceptance is claimed. See
[AUTONOMOUS_FOLLOWUP.md](AUTONOMOUS_FOLLOWUP.md).

## Historical finish-line status — 2026-11-27

Rounds 172–173 are complete locally on candidate `269073d`: 3,002 frontend
tests, 4,931 backend tests and passing evidence for 41 required browser cases.
One initial WAC failure and its unchanged passing recheck remain recorded. See [the current acceptance record](ROUND_173_CLOSEOUT.md).
The user requires browser on iOS, macOS and Linux. Deployment parity, the real
two-person journey and physical/provider results remain open in rounds 174–175.
MVP readiness has not been declared. No production push or deployment was made.

## Historical round 151–155 ledger

2026-11-26: rounds 151–155 are authorized. Rounds 151–155 are complete locally; see `ROUND_155_CLOSEOUT.md` and `MVP_PLATFORM_CHECKS.md`. This ledger
records current findings; it does not reopen old rounds or certify deployment.

| ID | Finding / severity | State | Owner |
| --- | --- | --- | --- |
| GATE-001 | Expanded native journey exceeds old local 10-minute runner budget; aggregate shared CI budget is fragile | Closed locally: references 492 s, transfers 333 s, combined 712 s; all required groups passed | 151 |
| GATE-002 | A child timeout can leave detached gateway/browser processes | Closed locally: timeout/cleanup regressions and detached-server socket closure passed; Windows remains a separate platform check | 151 |
| SURFACE-001 | Public all-history-on-pod wording does not describe native device-local data | Closed: current capability/storage matrix, English README and reliability roadmap reconciled | 151 |
| FWD-001 | Exposed generic Forward lacks native attachment and pod-text dispatch; P1 source-level mismatch | Closed locally: scoped text/native copies, exact retry/reload/hash/playback and existing pod-media forwarding passed; unsupported migration routes remain gated | 152 |
| ACCESS-001 | Offline queued DM disappears after thread switch until delivery; P1 browser reproduction in required session gate | Closed locally: offline repair/session/account gates and automatic OIDC invite→room→friend→DM funnel passed, including unavailable subscription fallback | 153 |
| NOTIF-001 | SW can choose a non-app same-origin tab; P1 source-level defect | Closed locally: exact app/scope client selection and real worker/subpath navigation passed | 154 |
| NOTIF-002 | Cold notification navigation can expire before auth/sidebar readiness and replay its URL | Closed locally: recipient-bound readiness, 12-second sidebar restore, consumed URLs, wrong-account refusal and explicit expiry passed | 154 |
| NOTIF-003 | Native push peer reference differs from sidebar certificate id | Closed locally: current-contact mapping and actual worker→DM browser test passed | 155 final audit |
| CAPTURE-001 | Cancel/hangup can leave late preview/camera/screen tracks live; P1 browser reproduction | Closed locally: stale streams stopped; actual browser fault, remote-media and redial checks passed | 155 |
| CALL-001 | Required cross-mode/device fault and physical-platform evidence incomplete; not a newly reproduced call defect | Automated gateway/cross-mode calls and capture faults passed; physical/platform checks remain explicitly unverified | 155 |

Use P0 for data loss/exposure/account-boundary failures and P1 for a supported
core journey that cannot complete/recover. A source finding, configured job and
passing helper are distinct from actual browser reproduction and final acceptance.

All 40 configured required browser cases passed, with zero required skips.
No remaining reproduced P0/P1 blocker is open in the tested software matrix.
Initial ACP failures and clean rechecks are retained in the 155 closeout.
Physical mobile, packaged desktop, remote NAT/TURN and external provider/push
checks must be reported separately; no local fake-media or CSS test implies them.

Round 155 reproduced and repaired late preview/camera/screen capture surviving
cancel/hangup (P1 recording-lifecycle defect). Real browser failure and passing
recovery evidence is in `ROUND_155_IMPLEMENTATION_NOTES.md`. Required final
groups have completed; bounded local signoff is recorded in `ROUND_155_CLOSEOUT.md`.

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
