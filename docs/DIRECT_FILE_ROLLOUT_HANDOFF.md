# Direct-file default rollout handoff

Updated: December 3, 2026. Start here when resuming.

## Objective, branch and publication

Make direct transfers the standard for new supported browser DMs, then migrate
room/native modes under independent contracts. Pods carry bounded metadata;
endpoint devices retain and transfer file bytes.

- Main and origin/main: `558f4ea`, baseline plus all requested specifications.
  The earlier 123 local commits were pushed from `35e4576` through `ba79207`.
- Work branch: `feature/browser-dm-direct-default`, published to origin.
- Last verified implementation: `28bddefc41420cc7c1489b6cd172a38de00d9a74`.
  Subsequent commits update this handoff, decisions, plan status and acceptance.
- New default is a branch candidate. It has not been merged/promoted to main or
  verified as deployed. Main's Pages workflow deploys only after successful CI
  for its exact current revision.
- No second permission request is required to push authorized progress. Preserve
  the review branch until rounds 548-550 complete the release contract. CI and
  deployment status must be checked separately from a successful push.

## Plans and progress

| Plan | Status | Next action |
| --- | --- | --- |
| [547](../PLAN_ROUND_547.md) | Implemented and locally verified | Keep its default/paused contracts and regressions intact. |
| [548](../PLAN_ROUND_548.md) | Planned, next implementation | Extract file-only network policy and generation-owned selected-route diagnostics. |
| [549](../PLAN_ROUND_549.md) | Planned, concrete findings below | Verify compatibility, reload readiness, captions and visible attachment restoration. |
| [550](../PLAN_ROUND_550.md) | Planned, not promoted | Freeze final candidate, run release acceptance, verify CI and publish the exact revision. |
| [551](../PLAN_ROUND_551.md) | Planned, separate mode migration | Specify membership-bound room controls and native custody mapping. |

Read [rollout decisions](DIRECT_FILE_ROLLOUT_DECISIONS.md) before implementation.
547-551 follow the retained round ledger ending at 546. They are tracked despite
the repository's `PLAN_ROUND_*.md` ignore rule because the user explicitly
requested numbered documents. Do not discard them as old untracked plans.

## Implemented contract

- Unset or `PROXION_DIRECT_FILES=1`: normal static builds select direct.
  Explicit `0`: pause creation of new outgoing offers. Other values fail before
  creating or overwriting output.
- Runtime unknown/absent/conflicting mode markers pause instead of selecting
  a legacy pod upload. A shared pure .mjs policy serves browser and Node builder.
- HTML mode is reconciled on rebuild. `build-info.json` exposes policy version 1,
  attachment mode, revision and asset hashes. Real builds strip fixture markers.
- Pause refuses Send/Forward/Send again before transfer-source admission and
  preserves protocol support, incoming offers, existing downloads, exact metadata
  retry, checkpoints and local save. It is not a global connection kill switch.
- History opt-out and unsupported cryptography still withdraw capability.
- Exactly three deliberate development fixtures retain legacy behavior:
  `smoke_web_dm.mjs` (old media/outbox), `smoke_cross_mode_dm.mjs`
  (browser/native compatibility), `smoke_direct_file_dm.mjs` (injected protocol
  owner). The harness labels them `legacy-fixture` and recomputes artifact hashes.
  Other signed-in journeys use the real default.
- Gateway executable .mjs MIME, service-worker module caching and offline test
  MIME support are implemented and tested.
- One shell bump: `proxion-shell-v405`. Database stays schema 6. File limit stays
  2 MiB. No wire versions, quotas, room/native custody or ratchet formats changed.

## Verified candidate evidence

See [candidate acceptance](acceptance/direct-file-default-candidate-2026-12-03.json)
for exact source/log hashes, artifact manifests and per-case results.

- Frontend: 4,011 passed, 70 optional skips, normal and shuffled seed 93714.
  Added 31 tests.
- Live gateway HTTP assets: seven passed, including one added .mjs MIME and ETag
  regression. Changed backend-file Ruff and whole-backend cold-name gate pass.
- All 37 required local browser cases pass in complete final group replays:
  UI 19, cross-gateway 8, three native tiers 1 each, pod-session 7.
- Actual unconfigured default UI passes files, real voice/GIF, forwarding,
  source loss, local-save failure, both endpoint reloads, missing-tail resume,
  explicit original-recipient recovery and metadata-only pod auditing.
- New pause journey checks no new offer/source, retained download, incoming
  acceptance, full-cache withholding, explicit cache removal and local-save
  retry, then restores direct mode without resetting local data.
- 390-pixel touch ACP full journey passes with 189 bounded signed/encrypted pod
  controls, no attachment payload resource writes and no application page errors.
- Additional complete browser/native legacy-media journey passes in both
  directions, including recorded voice, forwarding, exact retries and reload.
- Normal and paused real artifacts bind the implementation revision and verify
  every declared asset hash. Lint/i18n, contrast, spacing/type, inline-style/JS
  color checks, auth bundle, SDK policy, offline boot and whitespace checks pass.
- English/German/Spanish/French/Ukrainian and regenerated pseudo-locale retain
  key/parameter coverage. Eleven other drafts keep documented fallback warnings.

These are local candidate results, not public provider, physical-device or
separate-network acceptance. Baseline evidence remains
[recipient recovery](acceptance/direct-file-repair-2026-12-03.json).

## Failures retained and corrected

1. Initial forwarding unit fixture used the renamed prototype variable. Updated
   the actual source extraction dependencies and added paused Forward coverage.
2. Gateway/native UI initially could not import the .mjs module: the static map
   allowed .js only. Added executable MIME and live HTTP/ETag proof; complete
   gateway/native replay passes.
3. Offline fixture also lacked executable .mjs MIME. Added the fixture mapping,
   explicit offline import and service-worker cache-miss coverage; real offline
   boot and final full UI group pass.
4. New mode-reload UI inventory assertions took snapshots before account-owned
   card restoration. Both reloads now wait for successful restoration before
   comparing immutable inventories. Preserve the associated round 549 question.
5. Incoming paused-mode transfer met a cache with all ten slots full. It correctly
   retained its full checkpoint and withheld Saved/Delivered. The final test
   explicitly frees another completed copy and retries saving while still paused.

Raw files and their archive live under ignored `artifacts/direct-file-default/`.
The acceptance record preserves initial and pre-final failures and final replays.
Do not erase the failures, bypass capacity, weaken receipts or report them as
irrelevant timeouts.

## Concrete round 549 findings

- A completed recovery reload can display “Recovery stopped” beside an otherwise
  correctly delivered/readable original. `direct-file-repair.js:refresh` maps
  every closed non-refused descriptor to cancelled. Reconstruct served/restored
  only from exact typed completion evidence, preserving actual cancellation.
- Inspect whether opening a DM before authenticated context readiness needs an
  automatic restoration retry. Stable test baselines do not prove the UI race
  itself is eliminated.
- Verify caption preservation and visible download/forward/playback after exact
  source reselection. The recipient recovery transaction is tested separately;
  a good Blob in history alone does not establish correct visible presentation.

## Exact next step

Continue on `feature/browser-dm-direct-default`. Read
[round 548](../PLAN_ROUND_548.md), then inspect `connectionConfig`,
`connect`, `stopConnection` and session-generation guards in
`web/direct-file-session.js`. Write focused network-policy/diagnostic regressions
before extracting helpers. All initial, resumed and reverse-recovery sessions
must obey the same explicit file relay policy. Do not inherit call TURN settings
or label Direct from a requested configuration instead of selected-route evidence.

## Commands and local tools

Standard commands from web: `npm test`,
`npx vitest run --sequence.shuffle --sequence.seed=93714`, `npm run lint`,
`npm run check:i18n`, `npm run smoke:ci`,
`node scripts/run-smokes.mjs pod-session`.
From root: `node web/scripts/build-web.mjs web /tmp/proxion-default-build`.

If PATH is incomplete, this workspace has Node `/usr/bin/node`, npm CLI
`/tmp/proxion-mvp-npm/package/bin/npm-cli.js`, Python
`/tmp/proxion-ui-venv/bin/python`, Chromium
`/snap/chromium/current/usr/lib/chromium-browser/chrome`, Firefox
`/snap/firefox/current/usr/lib/firefox/firefox`, CSS executable
`/tmp/proxion-mvp-css/node_modules/.bin/community-solid-server`.
Set `PATH=/usr/bin:/tmp/proxion-ui-venv/bin:$PATH`, `PROXION_CHROME`,
`PROXION_CSS_EXECUTABLE`, `PROXION_SMOKE_REQUIRED=1`.
Variants: `PROXION_CSS_ACP=1`, `PROXION_DIRECT_FILE_MOBILE=1`,
`PROXION_DIRECT_FILE_FIREFOX=<Firefox path>`.
Backend checks: `python -m pytest tests/test_static_asset_serving.py -q` from
core; `python scripts/check_cold_paths.py` from root with ruff on PATH.

Use only throwaway local Solid accounts and existing gateway/CSS harnesses.
No production accounts, messages or relay service were used or provisioned.
All local test processes for this checkpoint have finished; no pending process
needs to be resumed. Raw logs are copied under the ignored evidence directory.

## Still open

Physical iOS/macOS/Linux, live solidcommunity.net and separate-network/relay
acceptance; room/native direct distribution; release CI/deployment verification;
the concrete round 549 findings. Preserve separate statuses and continue the
authorized independent implementation without asking the user to repeat context.
