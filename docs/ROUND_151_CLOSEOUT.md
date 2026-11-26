# Round 151 closeout

Status: complete locally, 2026-11-26, within `PLANNED_ROUNDS_151_155.md`.
This is a verification/runner milestone, not MVP release or deployment signoff.

## Result

The expanded native suite now has independent required reference, transfer and
combined profiles with explicit 12/12/20-minute child budgets and separate CI
jobs. The combined profile preserves the original complete interaction sequence.
Focused debug flags cannot satisfy a required profile; exact completion markers,
exit status and required-skip classification are enforced. `MVP_ACCEPTANCE_GATES.md`
maps every original crash/history/policy assertion to its owning profiles.

UI and ordinary federation have separate jobs. Required WAC, ACP and the new
returning-session group also have separate jobs, with the pinned CSS prerequisite
provisioned first. Supported mixed-mode call coverage is explicitly assigned to
155; the existing gateway call and room-voice gates remain required.

Timeout cleanup includes detached descendant process groups, identity checks,
a bounded grace period and forced termination. A real detached-server test
verified that its listening socket closes. Phase artifacts retain child output,
budgets and timestamps; artifact-write failures remain failed results with
captured output instead of crashing the runner. Windows taskkill is configured,
but physical/platform evidence is not inferred from this POSIX test.

The current support/storage matrix replaces broad current claims that all DM
history or pending bytes automatically live on a pod. Native attachment bytes
remain primary-only; source retirement/reset and all capacities are unchanged.
Unsupported native-file/pod-text Forward routes are temporarily gated pending
152, while existing gateway text and verified pod-private-media copies remain.
This containment is not recorded as completed Forward implementation.

## Failures found and corrected

The newly required session smoke reproduced an offline DM which disappeared
after changing threads. Its frozen intent was durable, but transmission was
correctly held offline before ordinary history persistence, and reopening read
only that history. The UI now projects scoped pending text records from the
actual outbox into the original reopened thread. Cloned records cannot mutate
the frozen send; account/thread changes, cancellation and real acceptance are
covered. This is an early 153 repair; the wider 153 user funnel remains open.

One gateway history run timed out in keyboard pending review. The helper now
foregrounds its keyboard-driving page and reports precise phases/stacks. The
original history/prepared-write/lost-ACK assertions all passed on recheck; none
were removed or replaced with sleeps/success stubs.

## Validation

- Full frontend: **2,858 passed, 64 existing skips** (`r151-final-full-web.log`).
  Targeted runner/outbox/modal checks passed; the real process-tree cleanup test
  passed. ESLint, whitespace and CI YAML structural validation passed.
- Actual runner groups: **36 passed, zero skipped/failed** across all eight
  required groups: UI 13, cross-gateway 6, native profiles 3, WAC 6, ACP 5 and
  returning-session 3. This is local execution, not a claim about GitHub CI.
- Native references: **492 s** (`r151-reference-runner.log`); transfers:
  **333 s** (`r151-transfer-runner.log`); combined: **712 s**
  (`r151-combined-runner.log`, `r151-combined-logs/native-combined.log`).
- UI/cross-gateway: `r151-ui-runner.log`, `r151-cross-recheck.log` and their
  phase directories. WAC/ACP: `r151-wac-runner.log`, `r151-acp-runner.log` and
  phase directories. OIDC/session/account: `r153-session-runner.log` with all
  three cases passing (19/39/15 s).
- Backend implementation was unchanged; the latest full backend baseline remains
  4,929 passed, 15 skipped from round 150. No new backend result is invented.

Physical mobile/desktop WebView, Windows cleanup, remote NAT/TURN and external
provider/push checks remain distinct evidence gaps. Round 155 owns final MVP
signoff; forwarding and notification findings remain open in `MVP_STATUS.md`.
