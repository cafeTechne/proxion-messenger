# REV-24: Late member responses replace the active room roster

Status: completed_local. Created while triaging the failed browser member-profile journey.
Order: 36. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Only a valid member response for the active room may update the visible roster
and header. Background responses must not remove active profile targets or
keyboard focus. Preserve valid background descriptor synchronization.

## Starting point

The browser room smoke failed because the expected member row disappeared before
opening its profile. Inspection found that the `room_members` dispatch case
updates the visible roster without checking its room ID. A deterministic test
must establish that behavior independently of the original timing failure.

## Steps

- [x] Reproduce stale-room and malformed-roster handling with actual dispatch code.
- [x] Scope visible updates to the active room and reject unusable payloads.
- [x] Verify real gateway responses preserve active rows and keyboard focus.
- [x] Rerun the original browser room/member/profile journey.
- [x] Record results and commit before advancing.

## Checkpoint protocol

Keep the original failure, deterministic reproduction and passing follow-ups.
A passing test does not prove every cause of the original timing failure. Avoid
identity resets, production actions and unrequested data cleanup.

## Execution record

## Verified behavior

Thirteen deterministic cases failed before the fix. The handler now requires a
tagged, usable roster and updates visible members only for the matching active
room. A valid background roster can still synchronize an owned descriptor, with
account checks after reading and signing before it is written.

The required UI group includes a new real-gateway check: while one room is open,
request another room's actual roster and verify the active row and keyboard focus
survive that response. Native room moderation and the full WAC/ACP browser
member-profile, friendship, DM and reload journeys also passed. The original
intermittent failure remains in the evidence; these tests establish the corrected
scope behavior without assigning every possible cause of that earlier failure.

Execution events below are the durable resume log. External evidence remains separate.

- 2026-12-01T02:30:02.515522+00:00: start: Reproduce actual room_members dispatch replacing a different active room’s roster, and test malformed payloads before changing the handler.

- 2026-12-01T02:32:44.119365+00:00: action: Actual dispatch tests confirm stale/background rosters overwrite the active view and malformed/untagged events reach UI/descriptor code. Delayed descriptor work also lacks an account fence. Scope visible updates, validate payloads and fence background descriptor reads/signing before writes.

- 2026-12-01T17:25:42.407673+00:00: verify: Thirteen failing dispatch cases now pass: mismatched rooms/DM/no view, malformed or untagged payloads, and delayed descriptor work after account changes. 32 focused tests and full frontend passed (3337 passed, 68 optional skips). A real gateway background response preserves active row identity and keyboard focus; native room moderation passed. The original browser member-profile/Add friend/DM/reload journey and its ACP counterpart both passed. Lint/i18n/static build/bundle provenance/whitespace passed. The intermittent original failure is retained and not treated as proof of a sole cause. The new gateway test is part of the required UI group. Evidence: artifacts/remediation/REV-24/.

- 2026-12-01T17:25:47.909649+00:00: commit: 9fcc26a9695664e5e2d935ea595ed8ab9737c566

- 2026-12-01T17:30:46.672518+00:00: final_acceptance: Cumulative follow-up acceptance: 3337 frontend tests passed (68 optional skips), all 20 live WAC/ACP integration cases passed, and all 42 required browser cases have passing results after the recorded room-profile follow-up. Current Firefox HTTPS journey also passed. Initial failure retained; source-window and external limits are recorded in docs/acceptance/functional-followup-833d1a6.json.
