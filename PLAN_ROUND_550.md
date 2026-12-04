# Plan round 550: Release acceptance, CI and browser-default promotion

Status: planned. Requires completed local 547, 548 and 549 contracts for the
candidate mode. Room/native migration is separately tracked by 551.

## Outcome

Every release artifact and test report identifies its actual attachment mode and
source revision. A successful build cannot deploy merely because legacy tests
passed. The browser-DM default is published with accurate limits and evidence.

## Requirements

- R550-01: Freeze a concrete candidate commit and feature manifest. Required CI
  must exercise the unconfigured default browser composer through real signed-in
  Solid accounts, metadata-only pod auditing and actual data channels.
- R550-02: Keep legacy compatibility coverage explicitly named and independently
  required. A skipped/missing browser, provider, relay fixture or prerequisite
  cannot count as successful required acceptance.
- R550-03: Retain normal and shuffled frontend suites, lint, complete-locale/pseudo,
  contrast, spacing/type, authentication provenance, SDK policy, static build,
  offline shell and service-worker upgrade checks.
- R550-04: Run required UI/cross-gateway, all three native tiers and signed-in pod
  session groups. Add default WAC/ACP, narrow touch layout and Firefox journeys
  with source hashes. Existing room tests must continue to pass even though room
  file migration is a different release scope.
- R550-05: Bind Pages deployment to successful CI for the same current main SHA.
  Check build revision, attachment mode and asset digests. Never promote a stale
  successful workflow over a newer revision.
- R550-06: Explicit pause is the rollback for new outgoing offers. Document what
  remains available, preserve files/crypto/checkpoints and test a service-worker
  update between direct and paused builds. Rollback must not resume hidden new
  pod uploads.
- R550-07: Separate automated local acceptance from physical devices, public
  provider and separate networks. Publish actual evidence and any unsupported
  boundary. Missing physical evidence stays open; it must not be represented by
  an emulator, mobile viewport or a local provider.
- R550-08: Update README, capabilities, release/configuration and transfer docs
  around the final supported mode. Remove obsolete opt-in/prototype instructions
  only where the corresponding mode is promoted.
- R550-09: Push a runtime default change only after its required local candidate
  checks pass. The user has authorized pushing; do not invent a second approval
  requirement. CI failure blocks deployment and must be investigated, not bypassed.

## Acceptance record

Write `docs/acceptance/direct-file-default-<client-date>.json` with baseline and
candidate commits, mode manifest, exact cases, counts/skips, initial failures and
replays, source/log hashes, release limits, unresolved external checks and a
specific next action. Keep large raw logs under ignored `artifacts/`.

## Exit

Plans/handoff accurately distinguish implemented, locally verified, pushed, CI
verified and deployed. Verify remote/deployed state where tools allow it; never
infer deployment from a successful push. If a deployment or physical check cannot
be completed, report that specific remaining gate while preserving all completed
implementation and evidence.

## Shared contract and evidence

Read [rollout decisions](docs/DIRECT_FILE_ROLLOUT_DECISIONS.md) and
[handoff](docs/DIRECT_FILE_ROLLOUT_HANDOFF.md) before changing code. The existing
[transfer roadmap](docs/DIRECT_FILE_TRANSFER_ROADMAP.md) remains the architecture
contract. Baseline: `ba79207`, pushed to `origin/main`; 3,980 frontend tests,
70 optional skips and 37 required browser cases passed in the preceding
[acceptance](docs/acceptance/direct-file-repair-2026-12-03.json).

Record each completed requirement, product commit, exact command, result, raw
evidence path and remaining limitation in the handoff. Preserve failures and
replays. A passing test that uses injected sessions or a compatibility fixture
does not establish the production default. Do not mark a round complete from a
test count alone. Do not increase the 2 MiB limit, rewrite signed history,
delete cryptographic recovery state, or silently upload new attachment bytes
to pods. Physical-device, provider and separate-network signoff have separate
statuses and cannot be inferred from local browser automation.
