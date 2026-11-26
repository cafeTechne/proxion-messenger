Superseded by `ROUND_153_CLOSEOUT.md`; the integrated funnel is now complete.

# Round 153 implementation checkpoint

Status: in progress. The integrated returning-user room/friend/DM acceptance is
not complete. Round 151's required session gate reproduced one concrete P1 issue:
an offline durable text intent disappeared on a thread switch because it had
not reached ordinary history persistence yet.

The pending-record projection now reads only the current scoped outbox, excludes
other threads/confirmed/media/control jobs, and returns cloned text records.
The original destination, send id and encryption state remain unchanged.
Focused tests and real CSS OIDC/session/account journeys passed, including the
formerly failing offline thread switch, later delivery, reload retry, 401 recovery,
session expiry, queued room writes and account replacement.

Evidence: `r153-session-runner.log` (3 passed, zero skipped/failed),
`r153-pending-corrected-tests.log`, and round 151's full frontend regression.
The fresh integrated invite/approval/friend/member-to-DM and idle fallback cases
in the plan remain open; do not treat this checkpoint as closing 153.
