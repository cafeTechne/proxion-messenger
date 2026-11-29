# Required MVP acceptance gates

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


Current product candidate: `e686982`, shell cache v346. Round 186 completed full
software acceptance after authorized autonomous fixes; manual checks are deferred.

Historical candidate acceptance: [round 173](ROUND_173_CLOSEOUT.md), product
`269073d`. The current runner has 41 required entries, all with passing evidence;
the initial WAC failure and unchanged recheck are retained. Historical counts
and timings below remain their original dated results. Required groups/budgets
and assertion ownership are unchanged. Physical/deployed/provider signoff is open.

Round 151 implementation, 2026-11-26. The local tier measurements and acceptance passed;
`ROUND_151_CLOSEOUT.md` records their completed results. A configured job is
not evidence that it ran. Use the final revision's results at Round 155 signoff.

## Runner and budgets

Run each named group through `node scripts/run-smokes.mjs <group>` from `web`.
Set `PROXION_CHROME`, and for pod groups set `PROXION_CSS_EXECUTABLE` to the pinned
CSS 7.3.0 binary. CI provisions it before execution. Set
`PROXION_SMOKE_LOG_DIR` to retain each child's phase output, start/end times and
budget. Root summaries report elapsed seconds and keep skips distinct from passes.

| Group | Script/tier budget | Separate CI job budget | Scope |
| --- | --- | --- | --- |
| ui | Existing scripts, 10 minutes each | 30 minutes | Boot, rooms, room voice, media controls, a11y/keyboard, first run/recovery, SW update, owner claim |
| cross-gateway | Existing scripts, 10 minutes each | 30 minutes | Federation, ordinary DM history/reactions, signed call lifecycle, pairing, tabs; Round 152 three-primary forwarding |
| native-references | Required reference tier, 12 minutes | 30 minutes | 146–150 actions and navigation plus preserved device assertions |
| native-transfers | Required transfer tier, 12 minutes | 30 minutes | 142–143 custody/large transfer/decline/policy plus preserved device assertions |
| native-combined | Required complete integration tier, 20 minutes | 30 minutes | The original complete sequence, including interactions across all feature journeys |
| pod-required | Existing scripts, 10 minutes each | 40 minutes | WAC room/DM media, friends, membership, mixed room path and invite handoff |
| pod-acp | Existing scripts, 10 minutes each | 40 minutes | Explicit ACP server configuration, inbox access and room/DM media/mixed paths |
| pod-session | Existing scripts, 10 minutes each | 40 minutes | Real OIDC signed-in boot, offline/expired session recovery and account replacement |

Native profiles clear focused debug flags, select the actual tier explicitly and
require its exact completion marker as well as exit zero. A focused caption-only
run cannot satisfy a required tier. Failure/timeout/missing required prerequisites
are never success. The full combined gate remains required, not an optional
replacement for the shorter jobs. Future budget changes require measured evidence.

`npm run smoke:ci` runs all gateway/native groups sequentially for local parity;
CI splits the same groups into independent jobs so the aggregate cannot silently
exhaust one shared 30-minute budget. Pod WAC, ACP and returning-session groups
also have independent jobs. Call coverage added in 155 must use these same strict
prerequisite and completion rules; a CSS simulation is not provider certification.

## Native assertion ownership — no cases removed

Both split tiers have isolated, newly created two-gateway/three-browser fixtures.
The combined tier retains the original interaction order. Each tier retains base
pairing, peer DM/reply/self-sync, failed receiver history through gateway SIGKILL,
a real 600 KiB native file/reload/hash, and real microphone-recording send.

| Existing journey/assertions | References | Transfers | Combined |
| --- | --- | --- | --- |
| Base delegated device, cross-gateway encryption and durable receive commit | Required | Required | Required |
| `nativeMediaJourney`: interrupted preparation, own/receiver history failure, exact header hold, lost full ACK and gateway/browser restarts | — | Required | Required |
| `nativeCaptionJourney`: both authors, ownership, exact retries/history/hash/later text | Required | — | Required |
| `nativeReplyJourney`: both authors, exact original quote/jump, legacy/upgraded mirrors | Required | — | Required |
| `nativeReactionJourney`: add/remove/re-add, failed state, lost FULL ACK, exact frames | Required | — | Required |
| `nativeActionJourney`: pins, mixed ordinary pins, local/author deletion, atomic Blob cleanup, delayed replay | Required | — | Required |
| `nativeNavigationJourney`: Saved/search/room jumps, focus, older offline Blob, stale/missing/deleted originals | Required | — | Required |
| `nativeFeedbackJourney`: live progress/focus, rate error, real reconnect, exact source, history failure/preferences/retry | Required | — | Required |
| `nativeInlineAdaptationJourney`: accepted inline queue/envelope/header preserved after upgrade | — | Required | Required |
| `nativeGifJourney`: actual keyboard GIF route and exact bytes after reload | — | Required | Required |
| `nativeChunkJourney`, both 2 MiB and maximum-size plaintext (25 MiB ciphertext limit) | — | Required | Required |
| All chunk crash checkpoints: partial source/gateway upload, zero-part offer/header, eight-part download, complete ciphertext before history, lost full ACK and final restart | — | Required | Required |
| `nativeDeclineJourney`: keyboard decline, protected distinct receipt, lost ACK/restarts, unchanged prepared source, later text | — | Required | Required |
| Original sent-message self-sync, original received-message history after reload | Required | Required | Required |
| `dmOutboxJourney`, independent lost-ack mirror, relayed/offline and local self-sync SIGKILL recovery | Required | Required | Required |
| Revocation denies reconnection; voice history exact non-empty byte audit | Required | Required | Required |
| `nativeBlockJourney`: actual sidebar block purges partial custody, keeps exact prepared source and refuses unsafe cancellation | — | Required | Required |
| No uncaught page errors / final tier completion marker | Required | Required | Required |

Native reference tests remove only their 550 synthetic cache rows after proving
older-message lookup; they do not weaken the original history assertion. No
prepared cancellation, ratchet reset, MAX_SKIP increase, capacity increase or
media fanout is part of this partition.

## Timeout cleanup and artifacts

The runner owns a process group and snapshots descendant process identities on
POSIX, including independently grouped Chrome/server children. Timeout cleanup
sends TERM, waits a bounded grace period and kills surviving original identities;
Windows uses taskkill /T. Cleanup failures are reported as failures, not success.
The live POSIX regression verifies a detached descendant's listening port closes.
Windows termination is configured but requires its own platform evidence.

Preserve per-child phase logs and job summaries as CI artifacts. A missing tier
marker, signalled process, required skip or killed run must not be described as
full acceptance. Job-level cancellation still relies on the CI host's process
cleanup; do not claim an arbitrarily killed host can execute JavaScript finally.

## Completed local measurements (round 151)

All eight groups completed with no skips: UI 13/13; cross-gateway 6/6;
native references 1/1 in 492 s; native transfers 1/1 in 333 s; complete native
integration 1/1 in 712 s; WAC 6/6; ACP 5/5; returning sessions 3/3. The longest
WAC mixed-room child took 277 s; the ACP mixed-room child took 259 s. The new
required session cases took 19, 39 and 15 seconds. These local observations
justify the configured budgets; remote CI timing remains to be observed.

## Round 152 forwarding additions

`cross-gateway` now also requires `smoke_native_forward.mjs` (10-minute child
budget). It checks actual keyboard picker controls, encrypted text admission
failure/retry, fresh file id/key/IV/ciphertext with exact plaintext bytes, original
local deletion, gateway/browser lost-ACK recovery with unchanged prepared copy,
recorded playable voice, later text and confirmed ordinary room-copy reload.
`smoke_web_dm.mjs` and `smoke_cross_mode_dm.mjs` retain their existing pod file/voice
forwarding failures/reload/bytes checks and now also exercise verified text Forward.
Round 151's historical group counts remain its original recorded results.

## Round 153–154 funnel and notification additions

`pod-required` retains the now-extended `smoke_web_join_link.mjs`: actual OIDC
invite→approval→reload→room message→member friendship→DM, automatic polling only,
with notification-channel requests deliberately unavailable. `ui` now also runs
`smoke_notification_navigation.mjs` with an actual subpath app/worker, unrelated
page, 12-second delayed sidebar, consumed cold URL, denied permission and wrong
account. Synthetic handler activation is not physical OS notification focus or
external Web Push delivery. Both children retain the existing 10-minute budget.

## Round 155 final call gate

`cross-gateway` retains `smoke_call.mjs`, now also checking denied/missing/busy
microphones, cancelled late preview capture, actual screen-track end and camera/
screen acquisition completing after hangup. Existing remote video/fingerprint,
controls, reload/disconnect, decline/cancel/redial and rate-limit assertions remain.
`pod-session` now additionally requires `smoke_cross_mode_call.mjs` and
`smoke_web_dm.mjs`, preserving real signed cross-mode call and two-browser private
Forward coverage. Its existing 40-minute CI job and 10-minute child budgets remain.
Physical/platform evidence is separated in `MVP_PLATFORM_CHECKS.md`.

Current frozen-candidate results: [rounds 182–186 closeout](ROUND_182_186_CLOSEOUT.md)
and [manifest](acceptance/MVP_e686982.json). All 41 required case entries passed;
manual/deployment signoff remains deferred.

Earlier candidate: [rounds 187–196 closeout](ROUND_187_196_CLOSEOUT.md) and
[manifest](acceptance/MVP_bcb83ed.json). All 41 required case entries passed;
manual/deployment signoff remains deferred.

Current candidate: [rounds 197–206 closeout](ROUND_197_206_CLOSEOUT.md) and
[manifest](acceptance/MVP_b77c042.json). All 41 required case entries passed;
manual/deployment signoff remains deferred.
