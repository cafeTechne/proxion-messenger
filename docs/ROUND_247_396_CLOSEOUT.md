# Rounds 247–396 — MVP repair and verification closeout

2026-11-29 (America/Detroit). Complete locally on product candidate
`0f0d2a3b436ef42c3456ee7f8eb5bf9055a7c5d6`, service-worker cache **v357**.

## What the 150 rounds mean

The user authorized 150 additional rounds. The [master plan](PLAN_ROUNDS_247_396.md)
freezes 150 named behavior contracts across 15 domains. All 150 already passed
in the 559-case domain baseline; they are recorded as **verified existing**, not
150 newly implemented features or 150 newly discovered bugs. Domain review and
additional negative regressions produced **ten repair areas** below. The
[machine ledger](rounds/247-396.json) gives every numbered contract its test file,
exact assertion, passing candidate and report hash. Each selected assertion passed
again in the final full frontend run. Full system acceptance also passed.

Removed the ten completed root plans 237–246. Planning now uses one master plan
and ledger; historical closeouts and acceptance records remain available.

## Repairs

| Area | Resulting behavior |
| --- | --- |
| URL | Reject private/link-local/multicast hosts, unsupported schemes and URL credentials before peer pod reads. |
| DID | Reject trailing bytes in Ed25519 DID keys rather than silently truncating. |
| PROOF | Return invalid-signature results for malformed message/proof fields instead of throwing during canonicalization. |
| PRESENCE | Prevent stale/account-switched/removed-contact presence events; release subscriptions; contain/coalesce failed heartbeats. Preserve browser back/forward-cache lifecycle by avoiding an unconditional pagehide stop. |
| STATS | Handle reset and malformed cumulative call statistics without invalid packet-loss estimates. |
| ACCOUNT | Retry failed preference/name UI callbacks and do not acknowledge silently refused preference storage. |
| THEME | Avoid broadcasting an old theme after a failed save and avoid stacked picker listeners. |
| RESIZE | Contain malformed or throwing media MIME access inside the resize failure boundary. |
| DROP | Contain protected drag metadata and asynchronous drop errors; report failed drops visibly. |
| SHUTDOWN | Await canceled core loops and client close tasks before checkpointing/closing storage. |

There are **37 new frontend tests and two new backend tests** compared with
`7f812b9`. Retained pre-fix runs show **32 failing frontend cases**, two failing
shutdown-order cases, and seven additional standalone malformed-proof failures.
The original drop callback also produced an unhandled rejection. The repaired
focused suite passed **153 tests**; all seven standalone proof probes now pass.
A first expanded preflight had a Node-only test harness error (no window global);
the harness was corrected and its final run passes. Those results are distinct
from the full immutable-candidate acceptance below.

The presence implementation guards publication after account switches, stop,
contact removal and out-of-order reads. It cannot cancel an HTTP write already
in flight; page-exit offline publication remains best effort. Gateway shutdown
now awaits the owned core loop and close-task finalizers before storage closes;
this is not a claim that all background warnings or every fire-and-forget task
has been eliminated. The initial v356 candidate added a pagehide stop hook that
review found could leave presence stopped after a back/forward-cache restore.
That unnecessary hook was removed. The incomplete d472be0 execution was explicitly
stopped and retained in [its record](acceptance/SUPERSEDED_d472be0.json), with its
raw archive embedded in this candidate evidence. No partial result is labeled
accepted; the v357 candidate has a fresh full run. This was a source-review
correction, not a claimed physical iOS reproduction. Signature verification still
requires the existing caller authorization checks. Wire formats, signed canonical bytes and database schemas
are unchanged.

## Numbered contract batches

| Rounds | Domain | Repair association |
| --- | --- | --- |
| 247–256 | Pod URL trust boundaries | URL |
| 257–266 | Signed identities and delegation | DID, PROOF |
| 267–276 | Presence freshness and lifecycle | PRESENCE |
| 277–286 | Calls and connectivity | STATS |
| 287–296 | Account preferences and theme | ACCOUNT, THEME |
| 297–306 | Room invitations and approvals | Existing contracts verified; no new source change |
| 307–316 | Notification ownership and navigation | Existing contracts verified; no new source change |
| 317–326 | Delivery feedback and durable sends | Existing contracts verified; no new source change |
| 327–336 | Media preparation and animation | RESIZE |
| 337–346 | File inputs and transfer recovery | DROP |
| 347–356 | Keyboard, focus and popup ownership | Existing contracts verified; no new source change |
| 357–366 | Language selection and Ukrainian coverage | Existing contracts verified; no new source change |
| 367–376 | Sharing addresses and contact profiles | Existing contracts verified; no new source change |
| 377–386 | Queue persistence and local history | Existing contracts verified; no new source change |
| 387–396 | Membership and permissions | Existing contracts verified; no new source change |

A repair association names the domain, not a claim that every baseline assertion
in that batch failed originally. Detailed review notes are in the ledger and
acceptance manifest. Shutdown is a cross-cutting repair found during review.

## Final verification

Frontend: **3198 passed, 64 optional skips**. Backend:
**4944 passed, 15 optional skips, 225 warnings**.
All **41 required browser cases have effective passing evidence**, with zero
required skips. Initial run: **40/41 passed**. The ACP cross-mode DM case left an
unreadable zero-byte inbox resource after the blocked send, while the message
remained hidden. One isolated recheck with unchanged source, assertions and
budgets passed. Both logs are retained; the cause of the empty resource is
unresolved. The initial run is not recorded as clean.

All three native tier pass markers are present. Lint, i18n,
cold-path checks, whitespace and the static build passed. Existing missing-key
warnings in the other 14 draft locales remain; Ukrainian has no missing keys.
The Linux Firefox supplemental control journey passed, including actual
Ukrainian selection/reload, translated labels and plural forms. It is one
supplemental journey, not all 41 cases in Firefox or physical-device signoff.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 104.37 s |
| cross-gateway | passed | 193.68 s |
| native-references | passed | 482.44 s |
| native-transfers | passed | 335.31 s |
| native-combined | passed | 720.75 s |
| pod-required | passed | 407.33 s |
| pod-acp | failed initially; unchanged DM recheck passed | 484.93 s |
| pod-session | passed | 181.6 s |

Source trees remained unchanged throughout acceptance. Machine record:
[MVP_0f0d2a3.json](acceptance/MVP_0f0d2a3.json). Raw evidence archive:
`artifacts/mvp-rc-0f0d2a3.tar.gz` (522720 bytes), SHA-256
`e9abb290e782a16442c3cf20b9dbd6c0d44caeb4acad1ac4856f518eed7fe92a`. It contains baseline/final assertion reports,
original/repaired regression logs, domain reviews, runners and required case logs.
The archive is ignored by Git; retain it separately.

## Deferred signoff

No push/deployment, public URL parity, production messages, real-account
two-person journey, solidcommunity.net authenticated journey or physical
iOS/macOS checks were performed. Those remain deferred and overall MVP release
signoff remains open. Closed-app push remains optional. This programme ends at
round 396; it does not automatically add another batch.
