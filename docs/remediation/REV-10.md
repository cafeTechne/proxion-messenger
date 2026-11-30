# REV-10: Push reachability host classification is inaccurate

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 10. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Use URL-aware literal IP classification and exact private-host suffix rules; keep notification permission, registration and reachability as separate states.

## Evidence and starting points

- `web/push.js:16`

Ordinary public DNS names beginning with fc/fd are treated as private, while part of the IPv6 link-local range is missed. The reported push status is consequently wrong.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Public hostnames beginning with these letters remain public; full literal private/link-local ranges are classified correctly; browser foreground-only wording remains accurate.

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

- 2026-11-30T14:31:38.738347+00:00: start: Classify literal private addresses and local DNS suffixes accurately for push reachability.

- 2026-11-30T14:32:12.932183+00:00: verify: 106 focused tests passed. Public fc/fd DNS names stay public, URL normalization handles literals, all IPv6 link-local prefixes and local DNS suffixes are classified. Registration/permission behavior is unchanged. Lint/whitespace passed. Evidence: artifacts/remediation/REV-10/.

- 2026-11-30T14:32:15.214470+00:00: commit: a46919bf091ab510cc1d29518d8563f8a5b8c908

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
