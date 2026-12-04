# Direct-file default rollout handoff

Updated: December 3, 2026. Start here when resuming this work.

## Objective and current state

Make direct transfers the standard for new supported browser DMs, then migrate
room/native modes under their separate contracts. Pods carry bounded control
metadata; endpoint devices retain and transfer file bytes.

Baseline `ba79207` is pushed to `origin/main`. It includes recipient-approved
recovery through `cd9a8c0` and `bc8cb8d`, with acceptance in
[direct-file-repair-2026-12-03.json](acceptance/direct-file-repair-2026-12-03.json).
The deployed default has not been changed by the rollout plans.

## Plans and progress

| Plan | Status | Next concrete action |
| --- | --- | --- |
| [547](../PLAN_ROUND_547.md) | Planned | Implement strict default/paused build policy and independently test the normal composer. |
| [548](../PLAN_ROUND_548.md) | Planned | Extract file network policy and generation-owned selected-route diagnostics. |
| [549](../PLAN_ROUND_549.md) | Planned | Verify compatibility, visible recovery refresh, retention UX and legacy prepared sends. |
| [550](../PLAN_ROUND_550.md) | Planned | Freeze candidate, run required gates, record acceptance and promote the exact verified revision. |
| [551](../PLAN_ROUND_551.md) | Planned | Specify membership-bound room control schemas and native custody mapping. |

Decisions: [DIRECT_FILE_ROLLOUT_DECISIONS.md](DIRECT_FILE_ROLLOUT_DECISIONS.md).
Numbers 547-551 follow the retained round ledger ending at 546; these are new
bounded implementation plans, not reopened historical rounds.

## Prior verification

- Frontend: 3,980 passed, 70 optional skips, normal and shuffled seed 93714.
- Required local browsers: 37 passed, no required skips. UI 19, cross-gateway 8,
  native references/transfers/combined 1 each, signed-in pod-session 7.
- Additional full composer desktop, 390-pixel touch and ACP journeys each audited
  180 bounded signed/encrypted control posts, no attachment payload writes.
- Firefox served a file back to Chromium under WAC and ACP.
- Service worker `proxion-shell-v404`; direct-file database schema 6.
- Current direct file limit 2 MiB. Parent capability `direct_file_v:1`;
  independent resume, availability and recovery capabilities remain unchanged.

These are baseline results, not acceptance of the upcoming default candidate.

## Local tools and commands

Standard commands: `cd web && npm test`, shuffled
`npx vitest run --sequence.shuffle --sequence.seed=93714`, `npm run lint`,
`npm run check:i18n`, other static gates in `package.json`,
`npm run smoke:ci`, `node scripts/run-smokes.mjs pod-session`.
Build from root: `node web/scripts/build-web.mjs web /tmp/proxion-default-build`.

This workspace also has these working local runtimes if shell PATH is incomplete:
Node `/usr/bin/node`; npm CLI
`/tmp/proxion-mvp-npm/package/bin/npm-cli.js`; gateway Python
`/tmp/proxion-ui-venv/bin/python`; Chromium
`/snap/chromium/current/usr/lib/chromium-browser/chrome`; Firefox
`/snap/firefox/current/usr/lib/firefox/firefox`; CSS executable
`/tmp/proxion-mvp-css/node_modules/.bin/community-solid-server`.
Set `PATH=/usr/bin:/tmp/proxion-ui-venv/bin:$PATH`,
`PROXION_CHROME`, `PROXION_CSS_EXECUTABLE` and `PROXION_SMOKE_REQUIRED=1`.
Additional variants: `PROXION_CSS_ACP=1`,
`PROXION_DIRECT_FILE_MOBILE=1`, or
`PROXION_DIRECT_FILE_FIREFOX=<Firefox executable>`.
Use throwaway local Solid accounts and the existing gateway/CSS harnesses.
Do not use production accounts or publish real messages as fixtures.

## Known gaps to preserve explicitly

- Real separate-network, relay, physical iOS/macOS/Linux and live
  solidcommunity.net acceptance remain open.
- Room and native direct-file distribution are not implemented by DM tests.
- Current Pages workflow builds without the file opt-in; 547 changes the candidate
  default, and 550 verifies/publishes it.
- Some old prose/checklists still describe completed recovery/compaction as
  future work. Update current descriptions without rewriting historical evidence.
- Inspect source reselection/history saving for caption preservation and visible
  bubble refresh; a verified Blob in history does not by itself prove correct UI.

## Work log

- Baseline push: clean working tree; fetched origin/main, confirmed no remote-only
  commits, pushed 123 ahead commits successfully from `35e4576` to `ba79207`.
- Planning: created rounds 547-551 and decisions before runtime changes.
- Implementation and candidate evidence: pending.

## Required end-of-session update

Write the exact last commit, dirty-file ownership if any, each started/completed
requirement, commands/results and log hashes, active process/log locations, failed
cases and corrections, release/push/deployment state and the next executable
step. Commit finished work at coherent checkpoints. Never leave completion status
dependent on private conversation context.
