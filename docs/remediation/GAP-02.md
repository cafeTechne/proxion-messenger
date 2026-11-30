# GAP-02: Physical Firefox on iOS, macOS and Linux

Status: needs_external_evidence. Created from the application review at `46d3ea2`.
Order: 23. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Record actual versions and navigation, sleep/resume, permissions, update behavior and retained access on the selected devices.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

Headless Linux Chromium and one Firefox journey do not certify the selected physical browser/OS combinations.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Record actual versions and navigation, sleep/resume, permissions, update behavior and retained access on the selected devices.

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

- 2026-11-30T14:58:17.728151+00:00: start: Prepare a physical Firefox device matrix; retain local Linux Firefox automation as supplemental evidence only.

## Physical-device record

Use [DEVICE_ACCEPTANCE.json](DEVICE_ACCEPTANCE.json) for the three requested
Firefox/OS combinations. Fill in actual OS/browser versions and device identity
without account identifiers. Run each listed journey on that physical device,
including returning after background sleep and applying a service-worker update
without losing membership. Record the deployed revision from GAP-01 and the active
worker separately. Screen-reader and keyboard results require the actual assistive
technology/version. Headless Linux results remain supplemental. No physical iOS,
macOS or Linux signoff has been performed in this remediation run.

- 2026-11-30T14:58:53.805113+00:00: verify: Prepared a per-device, per-case result template for Firefox on iOS/macOS/Linux, including update, sleep/resume, membership and notification activation. All physical results are explicitly not_run. Existing Linux headless Firefox acceptance remains supplemental.

- 2026-11-30T14:58:56.020596+00:00: commit: 2fff5514faf88ddf044fe1d1f47ca3f19ecb1c18

- 2026-11-30T14:58:56.053051+00:00: external: Physical Firefox iOS/macOS/Linux devices are unavailable in this workspace. The prepared record remains not_run; local headless Firefox is supplemental only.
