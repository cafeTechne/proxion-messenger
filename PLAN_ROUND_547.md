# Plan round 547: Browser DM default routing and build policy

Status: implemented and locally verified at `28bddef` on
`feature/browser-dm-direct-default`. Release promotion remains in round 550. Depends on the existing local
browser DM implementation; does not depend on room/native migration.

## Outcome

A normal static browser build selects direct transfer for new browser DM files,
voice notes, GIFs and forwarded direct attachments. Both participants advertise
actual protocol support. No environment flag is needed to enable the normal path.
Publication waits for the acceptance round; implementing the default locally
does not establish that the deployed site has changed.

## Requirements

- R547-01: Unset or `PROXION_DIRECT_FILES=1` builds direct mode. Explicit `0`
  pauses creation of new outgoing file offers. Any other value fails before
  copying/building a release artifact. Existing explicit `1` commands stay valid.
- R547-02: Emit one versioned, inspectable attachment-mode marker and an additive
  feature entry in `build-info.json`. Keep OIDC URLs, CSP, asset hashes, revision
  validation and desktop/gateway mode intact. Rebuilding an already prepared
  index must reconcile the mode marker without duplicating CSP or startup guards.
- R547-03: Centralize runtime mode parsing in a small pure policy module. Unknown,
  duplicate or absent mode metadata in a browser build fails closed. Gateway
  attachment routing remains in its existing compatibility scope.
- R547-04: A paused client retains the transfer service, received files, checkpoints,
  downloads, exact metadata retry and local save recovery. Reject new outgoing
  offers before reading/hashing a Blob, reserving a source slot or advancing
  encryption. Pause does not erase accepted work or serve as a network kill switch.
- R547-05: Protocol support and permission to create a new outgoing offer are
  distinct. A paused but otherwise capable client may advertise receive/control
  support so existing peers can complete their negotiated exchanges. Disabled local
  history or unsupported cryptography must still withdraw capability.
- R547-06: The actual full signed-in composer journey must use an unconfigured
  production-default build. Remove its forced opt-in. It must assert the emitted
  mode and preserve the metadata-only pod audit.
- R547-07: Preserve explicit legacy-prepared-send coverage. Only development
  harnesses may deliberately select a marked legacy-media fixture. Document each
  such caller; do not make all browser tests silently use legacy behavior.
- R547-08: Localized pause feedback and source/history controls must explain the
  available action. Existing direct-file versions, recovery grants and quotas stay
  fixed. Bump the service-worker shell once for the runtime batch.

## Implementation map

`web/scripts/build-web.mjs`, a pure `web/browser-dm-file-policy.mjs`,
`web/main.js`, `web/direct-files.js`, transfer panel/locales, build-info and
service-worker checks. Add an explicit legacy fixture option to
`web/scripts/e2e-signin.mjs` for the old media/provider tests and the low-level
protected transport probe, whose injected session owner must not compete with the
application's real transfer owner.

## Acceptance examples

1. Given no file environment setting, build and sign in two temporary Solid
   accounts; select a file, accept it and verify exact history/download after
   reload, with zero attachment payload resource writes.
2. Given explicit pause, select or forward a new file; receive an actionable
   pause result and prove there is no source/control allocation or encrypted send.
   Previously retained downloads and save recovery remain available.
3. Given malformed build setting or runtime markers, refuse admission without
   choosing the pod upload composer.
4. Given an old prepared legacy send in its explicitly marked fixture, exact retry
   and legacy reads still pass. The default composer journey remains independently
   required and cannot be satisfied by that fixture.

## Required verification and exit

Build-policy unit/real-CLI tests; manager pause admission tests; main composition
and service-worker checks; normal and shuffled frontend suites; localization and
static gates; actual default composer WAC and ACP/mobile-width journeys.
Run required `smoke:ci` after DM composition changes, and `pod-session`.
Exit: implementation, evidence and remaining release gates are recorded. Round
550 controls promotion; no unfinished room/native feature may be cited as a
browser-DM implementation blocker.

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

## Local completion, December 3, 2026

R547-01 through R547-08 are implemented. The default and paused real artifacts
identify policy version 1 and revision `28bddef`. Added 31 frontend tests;
4,011 pass in normal and shuffled order (70 optional skips). Seven live HTTP
asset tests pass, including the new executable .mjs response regression.
All 37 required browser cases pass through complete final group replays.
The default composer and narrow touch/ACP journey prove new-offer refusal,
existing download, incoming acceptance, full-cache withholding/retry and policy
restoration, with 189 bounded encrypted controls and no payload uploads.

The earlier executable-module, offline MIME and asynchronous inventory fixture
failures are retained with their fixes and full-case replays. See the
[candidate acceptance](docs/acceptance/direct-file-default-candidate-2026-12-03.json)
and [handoff](docs/DIRECT_FILE_ROLLOUT_HANDOFF.md) for exact sources, tests and
remaining work. The candidate is published on its feature branch; main remains
`558f4ea`. This completion does not mark rounds 548-550 or deployment complete.
