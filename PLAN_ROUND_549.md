# Plan round 549: Compatibility, custody and migration UX

Status: planned. Depends on 547; may proceed alongside the independent network
policy work in 548. Scope is the browser-DM release boundary.

## Outcome

Users can send supported direct attachments without an opt-in and understand
unsupported peers, limits, waiting sources and retained copies. Old files and
prepared sends remain readable/recoverable during the routing change.

## Requirements

- R549-01: Freshly verify exact peer device/capability before admission and before
  protected publication. Unsupported, rotated, blocked or stale peers must produce
  a specific result without new attachment resource writes. Do not label an
  unsupported older peer as offline.
- R549-02: Expose the 2 MiB limit before expensive work. Preserve file/voice MIME,
  spoiler and duration validation. Do not expand limits as part of default rollout.
- R549-03: Explain that both devices must be available during a download.
  Metadata, recent availability, an open conversation and a completion receipt
  have different meanings. A closed browser is not an always-online source.
- R549-04: Local history opt-out, browser storage refusal, last-copy removal,
  active recovery and full source/checkpoint/journal budgets must provide the
  correct next action. Preserve new captions/edits when restoring file bytes,
  including exact reselection and repeated local save.
- R549-05: Preserve reads, downloads and explicit cleanup of existing pod-backed
  files. Existing admitted/prepared legacy sends keep exact ciphertext and
  recovery ownership. New default sends cannot use legacy retry as a hidden
  fallback. Explicit re-sharing creates a fresh direct offer.
- R549-06: Test mixed old/new clients, changed primary devices and linked-device
  boundaries. Do not claim device fanout before it is implemented. Browser/native
  peers without this protocol receive an explanation rather than a silent upload.
- R549-07: Check actual UI controls after recovery: one original bubble, current
  caption, refreshed download/forward/playback and keyboard focus. A durable
  history assertion alone does not prove the visible attachment was refreshed.
- R549-08: Maintain English, German, Spanish, French and Ukrainian key/parameter
  coverage and regenerate the pseudo-locale. No public capability text may retain
  stale statements that recipient recovery or compaction are unimplemented.

## Implementation map

Default send/forward composition, direct source and history adapters, capability
discovery and transport checks, file card and settings/local-data wording.
Inspect existing pending-media/history adapters before replacing them. Keep
`main.js` as composition; extract testable policy rather than adding another
large inline state machine.

## Acceptance examples

1. A new default client talks to a deliberately older signer: text still works,
   attachment send explains the upgrade requirement and writes no file payload.
2. A prepared legacy upload survives an app update and exact retry; a subsequent
   newly selected file uses only the direct route.
3. Lose only a completed file's local bytes, edit its caption, then recover or
   reselect the exact file. Verify latest caption and one usable message/download,
   with original author/receipt unchanged.
4. Disable history or exhaust endpoint storage mid-operation. No false Saved or
   Delivered indication; retained progress and precise recovery actions remain.
5. Navigate or replace the account during a picker/dialog/save. No operation leaks
   into the new account or conversation.

## Verification and exit

Focused policy/history/transport tests, full suites and actual default UI journeys
covering ordinary and legacy compatibility scopes. Preserve WAC and ACP audits,
mobile-width accessibility and voice/GIF playback. Exit: documented compatibility
matrix and no untested fallback or data rewrite in the browser-default candidate.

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
