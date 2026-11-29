# MVP deployment and physical acceptance record

Prepared 2026-11-27 for [rounds 172–176](https://github.com/cafeTechne/proxion-messenger/blob/c0adcdc2e0868b7d1c8adbd8756bc24d0455e6cf/docs/PLANNED_ROUNDS_172_176.md).
**Manual and physical acceptance deferred by the user.** Local software acceptance and
read-only public probes are recorded separately; they do not pass the manual cases.

## Candidate and environment

| Field | Actual value to record |
| --- | --- |
| Candidate product commit/tree | `0f0d2a3b436ef42c3456ee7f8eb5bf9055a7c5d6`; rounds 247–396 software acceptance passed; earlier candidate evidence is historical |
| Current software acceptance manifest and artifact location | `docs/acceptance/MVP_0f0d2a3.json`; `artifacts/mvp-rc-0f0d2a3.tar.gz` |
| Deployed app URL, frontend and gateway/backend revision | https://cafetechne.github.io/proxion-messenger/app/; deployed commit not identified |
| Service-worker/cache version on both clients | Prior public GET: v334; current candidate: v357; actual client versions not recorded |
| Test date/time and participants A/B | Not recorded; use labels rather than personal details |
| A: browser/version, OS/version, physical devices | Not recorded |
| B: browser/version, OS/version, physical devices | Not recorded |
| Networks and expected direct/relay call routes | Not recorded; omit credentials |
| Selected Solid provider and authorization mode | https://solidcommunity.net/; public OIDC discovery HTTP 200; authenticated mode/flow unverified |
| Selected push service and notification support claim | Closed-app push optional for MVP; foreground/in-app notifications required |
| Selected browser targets | User: Firefox on iOS, macOS, Linux; physical versions/results pending; Linux headless Firefox 160.0.1 supplemental controls passed |
| Packaged desktop | Not selected for this browser MVP |

Use PASS, FAIL or NOT RUN for required cases. OUT OF SCOPE needs an explicit
support decision and reason; never use it to disguise a failed required case.
Record case ID, actual result, sanitized artifact/error, environment and tested
revision. Avoid committing credentials, private message bodies or personal media.

## Round 174 — deployed browser journey

| ID | Required observation | Result |
| --- | --- | --- |
| D01 | Existing cached browser and clean session both load the validated frontend/gateway revision through normal update behavior | Prior candidate parity probe failed; current candidate/client update NOT RUN |
| D02 | A creates a room and invites B; owner sees the pending request without reload or another sign-in | NOT RUN |
| D03 | Owner approves once; B gains the room/sidebar/history automatically and can chat | NOT RUN |
| D04 | Repeat D02–D03 with B as owner and A joining | NOT RUN |
| D05 | Reload both clients; owned and joined rooms, membership and history remain available | NOT RUN |
| D06 | Add friend from both member-name and message entry points; request/review/accept updates the UI | NOT RUN |
| D07 | Send DM from those entry points; both accounts exchange readable messages in the correct conversation and retain them after reload | NOT RUN |
| D08 | Offline/reconnect and expired-session recovery preserve the intended draft/room/DM without duplicates or cross-account sends | NOT RUN |
| D09 | Supported file and voice-note sends/Forward retain the expected bytes, playable audio and destination after reload | NOT RUN |
| D10 | Supported edit/delete/reactions/pins/Saved/search/Jump controls complete, show failures honestly and permit recovery | NOT RUN |
| D11 | Member leave/removal revokes access as expected and owner/role controls remain correct | NOT RUN |
| D12 | Sign-out/account replacement and tab takeover expose no former-account threads, private content or stale actions | NOT RUN |

## Round 175 — physical and external environment

| ID | Required observation for the selected support target | Result |
| --- | --- | --- |
| P01 | Real mic/camera allow/deny, slow permission Cancel and device switching behave correctly | NOT RUN |
| P02 | Recording Cancel and call hangup release physical capture; OS indicators stop even after a late grant | NOT RUN |
| P03 | Users on different real networks receive calls and exchange intelligible bidirectional audio/video | NOT RUN |
| P04 | Mute, camera toggle, screen share, OS Stop sharing, hangup and redial work on both sides | NOT RUN |
| P05 | Disconnect/reconnect behavior is clear; direct/relay diagnostics support the claimed NAT/TURN reachability | NOT RUN |
| P06 | Selected external Solid provider supports real sign-in/restore, invites/membership and supported retained/private/shared data | NOT RUN |
| P07 | Foreground/in-app notifications and supported trusted OS notification clicks select the correct account/conversation; cold delivery is optional | NOT RUN |
| P08 | If external push is claimed, an actual remote message produces delivery through the registered subscription; permission alone does not pass | OUT OF SCOPE — closed-app push optional for this MVP |
| P09 | Required iOS browser passes navigation, capture, sleep/resume and documented background behavior; PWA install only if separately selected | NOT RUN — iOS required; PWA install not selected |
| P10 | Packaged desktop installation/tray/background | OUT OF SCOPE — browser release selected |
| P11 | Any additionally claimed OS/browser engine passes its supported core journey; Linux Chromium does not stand in for it | NOT RUN |

## Failure and retest record

For each failure record: case ID; revision/environment; minimal reproduction;
expected/actual result; sanitized evidence location; severity/owner; fix revision;
and retest result. Link the issue or round-172 finding where applicable.

A product fix creates a new candidate: repeat full software acceptance and affected deployed/
physical checks. Preserve the original failure. A manual step cannot be passed
by a local simulated browser test, a checked configuration box or an absent error.

## Round 176 — decision

| Requirement | State |
| --- | --- |
| Supported surface and exact environments recorded | NOT DONE |
| All required software checks passed for the current candidate | DONE locally — current 0f0d2a3 passed full rounds 247–396 software acceptance |
| All required deployment and two-person checks above passed | NOT DONE |
| All required selected physical/provider checks above passed | NOT DONE |
| No known unresolved supported-function failures remain | NOT DONE |
| Support/limitations, release/update/rollback/recovery notes prepared | NOT DONE |
| Evidence-backed user go/no-go review recorded | NOT DONE |

Current decision: **NOT READY for final signoff — deployed/manual evidence pending**. Record READY only when all
required conditions are evidenced. Otherwise record NOT READY with exact remaining
checks/failures and their owners. Missing physical/provider access is an evidence
gap, not a passing result or proof of a software defect.
