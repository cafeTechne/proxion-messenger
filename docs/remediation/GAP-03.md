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

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

This item needs deployment/account, physical device, real-network or release-environment evidence. Local preparation can proceed; final acceptance remains open.

- 2026-11-30T14:58:56.084626+00:00: start: Prepare real capture, permission, network traversal and foreground notification acceptance without substituting mocked devices.

## Real-network and OS record

[NETWORK_ACCEPTANCE.json](NETWORK_ACCEPTANCE.json) separates permission/capture
results from actual direct/TURN connectivity and trusted notification clicks.
Use two consenting participants on two real networks. Record candidate type,
connection outcome and elapsed time from call diagnostics, not TURN secrets or
private addresses. Verify OS microphone/camera/screen indicators clear on cancel,
hangup, session loss and tab handoff, then redial. Denying or lacking an API must
leave text chat usable. A foreground OS notification must open the intended
account/conversation. Browser closed-app push remains outside the MVP boundary.
All real capture and real-network results remain not_run.

- 2026-11-30T14:58:56.131536+00:00: verify: Prepared nine distinct real capture/permissions, traversal and notification activation cases with explicit not_run results. Existing fake-media/local-call automation is labeled supplemental; browser closed-app push remains excluded.

- 2026-11-30T14:58:58.413203+00:00: commit: 94b3595e485bf9d94fa4b880661933f710e5dc02

- 2026-11-30T14:58:58.445005+00:00: external: Physical capture devices, trusted OS interaction and two real networks are unavailable here. Prepared cases remain not_run; local fake-capture success does not close them.
