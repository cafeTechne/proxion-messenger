# REV-17: Outbound address policy omits multicast ranges

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 17. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Specify the allowed address policy explicitly and test non-unicast special-use ranges; keep any development override separate and conspicuous.

## Evidence and starting points

- `proxion-messenger-core/src/proxion_messenger_core/network.py:73`

The resolver accepts multicast literals under the normal policy because the checked address properties omit multicast classification.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

The policy rejects disallowed multicast/special-use destinations across both IP families while permitting intended public peers and the explicit local development fixture mode.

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

- 2026-11-30T14:41:47.181903+00:00: start: Reject multicast addresses in outbound destination policy, including mixed resolution results.

- 2026-11-30T14:42:05.728903+00:00: verify: 32 destination-policy tests passed, including IPv4 and IPv6 multicast and mixed public/multicast DNS results. No network request or external probing was required. Whitespace passed. Evidence: artifacts/remediation/REV-17/focused.log.

- 2026-11-30T14:42:08.191850+00:00: commit: 778c49e82c1a8157d6553f955acf99ec7a2ec93a

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
