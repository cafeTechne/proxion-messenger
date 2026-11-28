# Round 172 — Final supported-feature audit and fixes

2026-11-27. Implementation baseline `dbfa0c2`, product baseline `a5b218e`.
Complete locally. Candidate identity is the implementation commit containing this
closeout, recorded exactly by the round-173 acceptance manifest before execution.

## Target and bounded inventory

The user selected **browser on iOS, macOS and Linux** and supplied
`https://cafetechne.github.io/proxion-messenger/app/`. Packaged desktop is not a
selected release target. Linux Chromium is the local automated environment;
iOS/macOS browser versions and physical results remain required manual evidence.
The actual external Solid provider and push configuration have not been supplied.

This was one pass over the supported control families, using exposed handlers,
transport gates, storage/async ownership and the existing acceptance inventory.
No new protocol, platform claim or subsequent rounds were added.

| Supported family | Audit focus / source | Verification ownership |
| --- | --- | --- |
| Create/invite/approve/reload, room history/access | main/view/webjoin/webrooms/room-approvals/membership gates | Required UI, WAC/ACP, session and invite-link journeys in 173; real users in 174 |
| Friends and DM entry/history/offline/account replacement | profile, browser-friends UI, webdm, outbox and connection boundaries | Required federation, session, native and pod journeys in 173 |
| Composer/files/voice/Forward | source admission, capture targets, image tools and private/native protocols | Repairs below; complete media/Forward/native gates in 173 |
| Edit/delete/reactions/pins/Saved/search/Jump | scoped adapters, ownership and capability-gated transports | Existing focused evidence through 171; complete reference/room/DM gates in 173 |
| Room management/settings | owner/admin permission checks, unsupported pod administration gating, export/import identity | UI rooms, account/session and acceptance gates in 173 |
| Calls, recording, notifications | startup/teardown scope and distinction between simulated and physical evidence | Required call/worker/session gates in 173; real OS/network checks in 175 |

Existing supported paths are retained; gated unsupported protocols are not added
as features. No other confirmed supported-function defect remains open from this
bounded pass. That is not a guarantee against unknown defects or a substitute for
round 173 or physical/provider validation.

## Findings and repairs

| ID | Reproduced failure | Repair / disposition |
| --- | --- | --- |
| AUDIT-172-01 | Emoji prompt Cancel uploads the fallback filename; deferred upload retargets to a live manager/socket; unrelated room list replaces the open list | Captured room/account/socket/modal generation, Cancel handling, guarded list/delete/send, read failure handling, and close/reset; unsupported/non-admin manager entry gated |
| AUDIT-172-02 | Bitmap or meme encoding completing after Cancel/context replacement opens/sends stale work | Scoped bitmap/encoding lifecycle, stale bitmap disposal, duplicate-send guard and deferred focus check; existing attachment sender retained |
| AUDIT-172-03 | GIF hash/read/sync operations can cross account namespaces; pod Remove precedes a successful local deletion | Account-bound committed transactions and sync loops, failed-open retry, mirror only after local commit, stale tray render/action/focus guards and teardown |

The account-storage finding is a privacy boundary failure; cancellation/retargeting
are supported-control failures. All three are repaired, not deferred. Initial
regressions: **13 failures**, `/tmp/r172-baseline.log`. Additional tests cover late
emoji file reads and stale tray actions. Existing limits and image formats remain.
Room emoji administration continues to require the existing gateway owner/admin
permission and is hidden for unsupported pod administration; server authorization
remains authoritative.

## Local evidence and candidate freeze

- Complete frontend: **3,002 passed, 64 optional skipped**, 195 passing files,
  `/tmp/r172-full-web.log`. Backend product code is unchanged.
- Focused image/storage and existing GIF/Saved tests pass. Required reference UI
  journey passed in `/tmp/r172-reference-recheck.log`, including normal emoji and
  meme operations, Cancel and real GIF save/send/remove, plus existing controls.
- Initial browser invocation failed because image attachments render a Download
  link rather than visible filename text (`/tmp/r172-reference-browser.log`).
  Corrected to assert the exact download filename; retained the failed log.
- Repository lint passed in `/tmp/r172-verified-lint.log`; explicit test/script
  lint passed in `/tmp/r172-test-lint.log`. An initial no-shadow error was corrected.
  Whitespace checks passed. Round 173 repeats the full candidate checks.
- Cache **v344** includes all repairs. No product edits are planned after freeze;
  any required product correction creates a new candidate and restarts round 173.

## Deployment and remaining work

A read-only public HTTP probe returned the supplied app and `sw.js` with status 200
(`/tmp/r174-public-probe.json`); its worker reports **v334**, different from v344.
This does not identify the deployed commit and does not establish parity or a
passing user journey. No deployment, sign-in, invitations or messages were performed.

Round 173 is next: fresh full frontend/backend checks and all eight required
browser groups on the frozen candidate. Rounds 174–175 still need matching deployed
code, the two users, browser/OS versions, physical devices/networks and selected
external services. The [manual checklist](MVP_FINISH_LINE_CHECKLIST.md) remains
unexecuted. MVP readiness is not declared by this local closeout.
