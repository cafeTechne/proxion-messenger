# REV-15: The served authentication bundle is not tied to the audited lockfile by a build gate

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 15. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Provide a reproducible bundle build with pinned inputs and a freshness/hash check; include shipped vendor assets in advisory/SBOM review.

## Evidence and starting points

- `web/auth.js:1`
- `web/scripts/build-web.mjs:81`
- `scripts/check_solid_sdk_versions.mjs:1`

The application imports a checked-in authentication bundle. The static build copies it; dependency policy examines declarations. The reviewed build workflows do not regenerate or verify that bundle against the lockfile.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

A dependency change regenerates the served bundle reproducibly, and CI fails if the checked-in artifact is stale or cannot be traced to its inputs.

## Checkpoint protocol

Record task ID, current action and evidence path before each substantive action.
Ordinary functional tests and defensive remediation are in scope. Do not repeat
security demonstrations that were withheld by platform safeguards. A platform
restriction is distinct from a failed application test; record it without trying
to bypass it, finish independent work, and keep unfinished acceptance explicit.
No deployment, production messages, identity resets, prepared-send deletion or
physical/provider signoff is inferred from a local passing test.

## Execution record

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:35:09.997275+00:00: start: Create a reproducible locked-dependency authentication bundle and enforce its provenance in CI and static builds.

- 2026-11-30T14:37:50.234136+00:00: action: Reproducibility, altered-output rejection, static assembly, lint and localization passed; waiting for disposable Solid session/login browser journeys before the checkpoint.

- 2026-11-30T14:39:42.983580+00:00: verify: 66 focused tests passed; in-memory rebuild exactly matches checked-in bundle and input hashes, changed served bytes are rejected, static assembly/lint/i18n passed. All 5 required local Solid session browser journeys passed (sign-in, expiry/recovery, account switch, cross-mode call, DM); gateway recovery smoke also passed. Production provider signoff remains GAP-01. Evidence: artifacts/remediation/REV-15/.

- 2026-11-30T14:39:45.851055+00:00: commit: 1145f8a3bd1e214e26a25d764a268f4660fa2849

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
