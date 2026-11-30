# GAP-04: WebID DM action parity

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 25. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Decide which capabilities the MVP promises; keep unsupported controls accurately gated before implementing a new protocol.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

Editing, delete-for-everyone, reactions, pins, scheduling and disappearing behavior are gated or lack an equivalent WebID DM protocol. This is a missing capability, not proof that an exposed supported action is broken.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Decide which capabilities the MVP promises; keep unsupported controls accurately gated before implementing a new protocol.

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

- 2026-11-30T14:58:58.479965+00:00: start: Verify and record the browser MVP exclusion for WebID-DM action parity; preserve functional supported DM paths.

## Browser MVP scope

Retain the existing WebID-DM exclusions for this browser MVP: editing,
delete-for-everyone, reactions, pins, scheduling and disappearing messages.
This does not implement those protocols or declare parity with native DMs.
Supported WebID-DM work remains friendship, encrypted exchange, scoped history,
attachments/voice notes and one-to-one calls. Gateway cross-mode conversations
inherit the same limits. The [maintained matrix](../CAPABILITIES.md) records
this boundary; conversation capability checks must guard both entry and submit.
A future parity change requires its own signed/versioned protocol and browser,
primary/linked-device, reload and mixed-version acceptance before exposing UI.

- 2026-11-30T14:59:32.737710+00:00: verify: Recorded existing WebID-DM action exclusions as the browser MVP boundary, with explicit future protocol acceptance rather than a parity claim. 164 focused transport/composition/rendering tests passed. Supported DM and attachment paths remain available; unsupported actions remain gated. Evidence: artifacts/remediation/GAP-04/.

- 2026-11-30T14:59:35.527055+00:00: commit: 1b1876b90613f5823046b50d2a08ee2f69cf933b

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
