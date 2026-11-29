# Supported MVP surface and storage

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


Current execution status: autonomous rounds 177–185 are implemented; candidate
`e686982` (v346) passed full round-186 software acceptance. Manual checks remain
deferred. No new conversation protocol was added.

Historical execution status: round 172 repaired the final-audit image controls;
[round 173](ROUND_173_CLOSEOUT.md) completed local acceptance on candidate `269073d`. The protocol
matrix below is retained; no new protocol support was added. The release target
is browser on iOS, macOS and Linux, with physical evidence still pending.
The dated round-155 results below are historical, not fresh candidate signoff.

Revision context: Round 155 closeout, 2026-11-27. This is a current support
and verification record; closed-round historical matrices are not rewritten.
Round 151 required-runner measurements and acceptance passed locally; see
`ROUND_151_CLOSEOUT.md`. Round 155 records bounded local MVP signoff and all 40 required browser cases.
It does not certify a deployment, physical device or external Solid provider.

## Conversation protocols and controls

| Surface | Gateway room | Native gateway DM | Pod room (browser or desktop bridge) | WebID DM (browser or desktop bridge) |
| --- | --- | --- | --- | --- |
| Text / retained history / reload | Supported | Supported; device plaintext history matters | Supported on accessible owner storage | Supported; device plaintext history matters |
| Reply / original-message navigation | Supported | Supported, including native attachments | Supported with verified room readers | Existing text reply/navigation path |
| Edit / delete for everyone | Existing ownership rules | Text and author-only native attachment actions | Signed room changes; ownership/roles apply | Gated; no equivalent protocol advertised |
| Reactions / pins | Supported | Supported for text and native attachments | Supported signed operations; pin ownership applies | Gated |
| Files / voice notes | Existing gateway route | Negotiated native recovery on original primaries | Shared pod assets with verified membership/permissions | Private encrypted pod assets |
| Forward | Text to listed rooms or encrypted DMs | Text to listed rooms/encrypted DMs; native file/voice copies to supported native DM primaries | Verified text to listed rooms/encrypted DMs; shared assets gated | Verified text to listed rooms/encrypted DMs; existing private-media copies within supported pod DM destinations |
| Polls / scheduling / disappearing | Existing gateway paths and permissions | Existing ordinary conversation paths; not native file mutation | Polls supported; scheduling/disappearing gated | Gated |
| Room administration | Existing owner/moderator rules | Not applicable | Close/delete/member leave/removal supported; broader bans/transfer gated | Not applicable |
| One-to-one calls | Not applicable | Existing signed peer calls | Not applicable | Existing signed peer calls |
| Room voice | Existing gateway room voice | Not applicable | Gated | Not applicable |

Forward availability is checked both before opening its picker and in the menu.
Text copies use the selected destination sender and a fresh message id. Private
copies require encryption; plaintext DM opt-in is insufficient. Native file and
voice copies verify the actual local source, create fresh encryption and retain
exact prepared-copy retries. Native files cannot migrate into pod asset protocols
or rooms; shared pod room assets remain unavailable. Pod-private-media copies
keep their existing verified/re-encrypted destination path. Picker labels identify
private peers and shared rooms explicitly; unavailable sources cannot fall back
to gateway lookup.

Room controls additionally require current membership, verified access and the
applicable owner/author role. Removed members and closed-room readers remain
denied. An old cached message, guessed room id or client-only menu does not grant
permission. CSS WAC and ACP have existing real integration coverage; that does
not establish compatibility with every provider's access-control implementation.

## Devices and storage

| Data / role | Actual storage and availability |
| --- | --- |
| Pod rooms and shared room assets | Owner's pod; current access/permissions still required |
| Native gateway traffic and custody | Gateway SQLite stores protocol state/ciphertext; local history retains readable DM content |
| DM plaintext history, Saved snapshots and drafts | Account-scoped device IndexedDB; not automatically a cross-device pod archive |
| Personal GIF favorites | Account-scoped device IndexedDB; optional existing pod sync remains best effort |
| Optional DM archive / bookmark sync | Explicit existing opt-in pod facilities; do not assume enabled |
| Native attachment bytes | Delivered to the original primaries, not linked-device media fanout; mirrors may retain unavailable reference metadata |
| Linked gateway device text | Existing delegated identity, durable fanout/receive-commit paths and revocation checks |
| Gateway-free WebID receiving role | Existing active signer/receiver ownership; not gateway device pairing |
| Prepared sources and ambiguous sends | Retained for exact original retry; no prepared cancellation/reset or guessed orphan cleanup |

The app supports offline work only to the extent of retained local state and the
specific protocol's queue/recovery path. Local-only data is not a provider backup.
Clearing device storage or resetting identity can remove history/keys; room data
remaining on a pod does not recreate missing DM plaintext or original private keys.
MAX_SKIP remains 20. Existing file, source-byte and queue limits remain unchanged.

## Notifications and call evidence

Foreground messages, requests, presence and calls use their implemented live
subscription/poll/socket paths. Closed-app push requires permission, a registered
subscription and supported gateway infrastructure. It is not guaranteed live
ringing or universal OS background delivery. Account-bound warm/cold navigation and subpath/slow-sidebar behavior passed
Round 154 locally. Settings report actual registration separately from permission.
Injected worker coverage does not certify physical OS focus or provider delivery.

Gateway call smoke tests already check real remote tracks and signed identities;
browser/cross-mode call journeys are required and passed in 155. Pending
preview/camera/screen capture is released on cancel/hangup, with browser faults
and redial verified. Keep gateway room-voice regression required. Fake capture devices/local
WebRTC links do not certify actual microphones, camera permissions, remote NAT,
TURN reachability, mobile background behavior or a packaged desktop WebView.
Physical/platform evidence and outstanding limitations belong in 155's signoff.

## Required gate ownership

The authoritative execution/timeout/phase map is `MVP_ACCEPTANCE_GATES.md`.
Open defects and evidence gaps are tracked in `MVP_STATUS.md`. Historical local
verification of 142–150 remains in its individual closeouts; current remote CI or
deployment success must be reported from actual runs rather than inferred here.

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
