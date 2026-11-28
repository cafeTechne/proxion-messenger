# Rounds 177–181 — autonomous composer/dialog fixes

2026-11-27. Completed locally; manual release signoff remains deferred.

- Shared confirmation actions are single-use; replacement cancels the previous
  caller. Replaced prompts settle as cancellation; old handlers cannot dismiss
  the new prompt, and cancelled focus timers cannot focus hidden inputs.
- Poll Cancel/submit consumes its context; navigation/account teardown closes
  poll and composer popup controls. Repeated stale submits cannot send twice.
- Mention insertion dispatches normal input events and ignores closed/stale
  selections. IME confirmation remains owned by the composing input.
- Emoji picker replaces selected text and dispatches input. Exact shortcodes
  preserve room custom names that shadow built-ins; IME input is not expanded.
- Existing reference-controls smoke now supports Firefox through BiDi with
  HTTP(S)-only storage seeding; Chromium retains its CDP observations. Both
  engines run the added real-dialog, cancelled-poll and picker/navigation checks.
- Shell cache advanced from v344 to v345 for these product changes.

Regression baseline: 12 failures against the previous implementation. Targeted
checks: 71 passed. Full frontend: **3,015 passed, 64 optional skipped**. Full
frontend lint and static browser build passed. Real local Chromium and Firefox
reference-controls journeys passed without page errors. Initial restricted-sandbox
infrastructure failures and the missing test-double dispatchEvent failure are
retained beside passing rechecks. The accidentally broad repository-root Vitest
invocation also included historical worktrees and is not used for acceptance.

[Manifest](acceptance/AUTONOMOUS_177_181.json) hashes the retained raw logs in
`artifacts/autonomous-177-181/`. No backend code changed. These checks are a
bounded regression batch, not a repeat of the entire 41-case candidate acceptance.
Product changes supersede the old frozen candidate; release requires new full
software acceptance and the deferred deployed/two-person/physical checks.
