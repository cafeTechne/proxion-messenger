# Round 153 — returning browser room/friend/DM funnel

2026-11-26. Complete locally; no deployment or external-provider certification.

The original missing-room/approval report is now covered as a continuous real
browser journey: signed-out invite, Solid OIDC, automatically discovered owner
approval, accepted room, owner/joiner reload, real room message, member-menu Add
friend, live acceptance and profile Send DM. Neither participant re-signs in or
calls an inbox-drain hook to make approval or membership appear.

`smoke_web_join_link.mjs` now waits for the actual application subscription/poll
lifecycle (45-second acceptance bound). It deliberately blocks notification-channel
requests so the same workflow must complete while the owner is an idle/background
tab and the normal fallback polls run. Membership discovery remains the existing
15-second retry cycle; resource fallback normally polls every 5 seconds. Network
and authentication delays can extend delivery; this test bound is not an external
provider timing guarantee.

The only newly reproduced production defect in this round was the offline
pending DM disappearing after switching threads. The repair was committed with
Round 151: project cloned, active scoped text intents into the original thread
until confirmed, preserving ids, destination and prepared encryption. It neither
invents delivered history nor exposes former-account intents.

## Evidence and preserved coverage

- `r153-integrated-funnel-final.log`: actual OIDC invitation through room,
  friendship and DM passed, no page errors, no forced drains.
- `r153-polling-funnel.log`: the same workflow passed with 22 deliberately
  unavailable notification-channel requests, without another sign-in.
- `r153-session-runner.log`: all three required real OIDC session/account
  journeys passed, including offline thread switch, queued writes, reload,
  unauthorized/expired session and account replacement (recorded in 151).
- `r151-wac-runner.log` and `r151-acp-runner.log`: required room/friend/access
  cases passed against actual WAC and ACP storage. Existing coverage retains
  signed-in invite-tab handoff, two pending requests/decline, accepted-room reload,
  member friend/DM, removed-member/closed-room denial and mixed-mode membership.
  The new funnel extends this coverage rather than replacing these assertions.
- `r153-focused.log`: 155 passed, 2 optional live-pod tests skipped; includes
  retained failed/unconfirmed marker writes, retry after failed approval,
  duplicate cleanup, stopped/account-replaced callbacks, polling recovery,
  friendship state and outbox scoping. `r153-lint.log`: no findings.
- Full frontend regression at the preceding forwarding revision: 2,879 passed,
  64 skipped. Only the browser acceptance script and documentation changed after
  that run; Round 155 still owns the final all-group revision verification.

Earlier funnel attempts exposed harness assumptions about restored panel state
and member rows being replaced by live refresh. The test now uses the visible
panel state and a locator that reacquires the row; it does not force panel styles
or inject friendship/membership success. No new product scope was added.
