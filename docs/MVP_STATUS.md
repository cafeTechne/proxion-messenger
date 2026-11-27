# MVP work and evidence ledger

2026-11-26: rounds 151–155 are authorized. Rounds 151–154 are complete; final call/signoff work remains. This ledger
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
| CALL-001 | Required cross-mode/device fault and physical-platform evidence incomplete; not a newly reproduced call defect | Existing gateway call/room-voice gates retained; additional acceptance pending | 155 |

Use P0 for data loss/exposure/account-boundary failures and P1 for a supported
core journey that cannot complete/recover. A source finding, configured job and
passing helper are distinct from actual browser reproduction and final acceptance.

MVP signoff remains open while required rounds/known core blockers are open.
Physical mobile, packaged desktop, remote NAT/TURN and external provider/push
checks must be reported separately; no local fake-media or CSS test implies them.

Round 155 reproduced and repaired late preview/camera/screen capture surviving
cancel/hangup (P1 recording-lifecycle defect). Real browser failure and passing
recovery evidence is in `ROUND_155_IMPLEMENTATION_NOTES.md`. Required final
groups are running; signoff remains open until they finish.
