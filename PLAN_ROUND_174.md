# Round 174 — Deployment parity and the two-person browser journey

Created 2026-11-27. Planning baseline `a5b218e`. Status: planned, not executed.

## Objective

Verify that the actual website runs the validated candidate and that the original
user-and-wife room/friend/DM journey works without refresh or extra sign-in tricks.

## Prerequisites and ownership

Round 173 must pass. Record the actual app URL, gateway/backend revision, selected
Solid provider (if used), and both browser/OS versions. Use separate ordinary
accounts and disposable test rooms/files; no credentials or personal message
contents belong in committed evidence.

Prepare the exact deployment revision/change and rollback instructions first.
The user pushes/deploys, or explicitly authorizes an applicable deployment action.
Writing these plans does not publish the application or message another person.
The user coordinates their wife's participation.

## Work

- [ ] Verify frontend, gateway and service-worker/cache versions match the
  candidate. Check both an already-open/previously-cached browser and a clean
  session. A hard refresh may diagnose a problem; it is not the normal recovery UX.
- [ ] Follow the round-174 rows in [the manual checklist](docs/MVP_FINISH_LINE_CHECKLIST.md).
- [ ] Create a room, invite the other account, see the owner's request promptly,
  approve once, and see membership/sidebar/history appear on both clients without
  manual reload or an unnecessary new-tab authentication flow. Repeat roles.
- [ ] Reload both browsers. Owned and joined rooms remain accessible with the
  correct history and membership.
- [ ] Start Add friend and Send DM from room members and message entry points;
  accept, exchange DMs, and verify recovery after reload/offline/reconnect.
- [ ] Exchange supported attachments/voice notes, Forward into allowed destinations,
  and exercise edit/delete/reactions/pins/Saved/search and room leave/removal.
- [ ] Check sign-out/account replacement, two-tab ownership and stale actions:
  no former-account conversations, cached private content or pending sends leak
  into the new account's UI or storage.
- [ ] Record actual results and any browser/server errors with sanitized evidence.
  Reproduce and fix failures, then return to round 173 for a changed candidate.

## Exit criteria

Both people complete all required journey steps on the deployed candidate, including
both invite/approval roles. Evidence names the revision and environment. No claim
is inferred from the automated fixtures; no unresolved supported-flow failure is
accepted as a deployment quirk. User participation and deployment access are
required, so this round remains pending until those checks actually happen.

Deliver `docs/ROUND_174_CLOSEOUT.md` and the completed checklist rows.
