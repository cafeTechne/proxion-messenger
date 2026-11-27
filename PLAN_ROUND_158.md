# Round 158 — Preview device readiness

Created 2026-11-27. Baseline `655d913`. Status: in progress; implementation and focused reproductions complete, browser acceptance pending.

## Problem and evidence

Preview capture is guarded, but enumerateDevices may populate a closed or newer preview. Join is not tied to the completion of the current device-selection acquisition.
This is a source-level finding pending the reproductions below; it does not
reopen or revise the completed 151–155 evidence.

## Bounded work

- [ ] Reproduce delayed device enumeration after preview close/reopen and device acquisition supersession.
- [ ] Bind device-list population and Join readiness to the current preview generation/account/view.
- [ ] Keep Cancel usable during pending capture, and preserve normal device selection, preview focus and call entry.

## Acceptance

Late enumeration does not alter a newer preview, Join reflects actual current capture readiness, and cancellation stops pending tracks.

## Validation

Actual preview adapter/lifecycle regression tests and browser preview/call acceptance.

No new calling/messaging protocol, media fanout, prepared-source cancellation,
limit increases, provider rollout or physical-platform certification is included.
Record actual results and remaining limitations before marking this round complete.
Local commits are authorized; the user handles pushes.
