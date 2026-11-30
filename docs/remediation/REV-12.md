# REV-12: npm check:solid-sdk points to a nonexistent file

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 12. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Correct the npm script and test public build/test commands from their documented working directories.

## Evidence and starting points

- `web/package.json:10`
- `scripts/check_solid_sdk_versions.mjs:1`

The npm command fails with MODULE_NOT_FOUND under web/scripts. The checker exists under the root scripts directory and passes when run using that path.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

npm run check:solid-sdk from web succeeds and emits the same policy report as CI.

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

- 2026-11-30T14:32:48.619747+00:00: start: Repair the npm SDK-policy command and run the documented entry point.

- 2026-11-30T14:33:00.499544+00:00: verify: The documented npm --prefix web run check:solid-sdk entry point passed all required/forbidden/range checks using the repository-root checker. Whitespace passed; no browser asset changed. Evidence: artifacts/remediation/REV-12/check.log.

- 2026-11-30T14:33:02.959311+00:00: commit: 0e289426c7aac9ba8d22a796d291b52d1e1ae3a3

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
