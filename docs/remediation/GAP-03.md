# GAP-03: Real networks and OS integration

Status: needs_external_evidence. Created from the application review at `46d3ea2`.
Order: 24. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Verify allow/deny/late permission, hangup/redial, two real networks, direct/relay diagnostics and foreground notification activation.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

Fake capture and local peer journeys do not prove real microphone/camera indicators, remote NAT/TURN paths, incoming call delivery or trusted OS notification clicks.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Verify allow/deny/late permission, hangup/redial, two real networks, direct/relay diagnostics and foreground notification activation.

## Checkpoint protocol

Record task ID, current action and evidence path before each substantive action.
Ordinary functional tests and defensive remediation are in scope. Do not repeat
security demonstrations that were withheld by platform safeguards. A platform
restriction is distinct from a failed application test; record it without trying
to bypass it, finish independent work, and keep unfinished acceptance explicit.
No deployment, production messages, identity resets, prepared-send deletion or
physical/provider signoff is inferred from a local passing test.

## Execution record

Not started. Resume from the first unchecked step. External evidence is never
marked complete from local fixtures alone.

This item needs deployment/account, physical device, real-network or release-environment evidence. Local preparation can proceed; final acceptance remains open.
