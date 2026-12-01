# GAP-05: Room administration and voice parity

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 26. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Choose explicit MVP scope and implement only required parity with authorization and cross-device acceptance.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

Pod-room scheduling/disappearing and room voice are gated; broader bans/ownership transfer are not general pod-room features.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Choose explicit MVP scope and implement only required parity with authorization and cross-device acceptance.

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

- 2026-11-30T14:59:35.559351+00:00: start: Verify and record the pod-room administration and group-voice MVP boundary.

## Browser MVP scope

The original scope below records the earlier MVP boundary. The subsequently
requested [FEAT-01](FEAT-01.md) implements group voice for Solid browser rooms;
see the current [capability matrix](../CAPABILITIES.md). Other exclusions below
remain unchanged.

Retain owner approval, room membership restoration, participant leave/removal,
room closure and ACL reconciliation. Keep broader pod-room bans/ownership
transfer, group room voice, scheduling and disappearing messages outside this
MVP and unavailable in their controls. One-to-one calls remain available through
contacts. The [maintained matrix](../CAPABILITIES.md) states this boundary.
Native gateway room controls retain their own supported behavior; opening a pod
room on a desktop does not enable gateway-only operations. Future ownership
transfer needs atomic descriptor/ACL authority changes and two-device acceptance;
it is not completed by hiding its controls.

- 2026-11-30T14:59:57.320457+00:00: verify: 136 focused capability, membership and room-access tests passed. Explicit MVP boundary keeps supported approval/closure/removal and excludes broader pod-room admin/group voice/scheduling rather than claiming implemented parity. Native gateway and one-to-one call scopes remain distinct. Evidence: artifacts/remediation/GAP-05/.

- 2026-11-30T14:59:59.932148+00:00: commit: ca0aae29fdb7d4a3af6e66450e420320d64117d4

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
