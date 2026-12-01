# REV-33: Uncorrelated gateway replies settle replacement contact operations

Status: focused_verified. Created from contact response-order inspection after REV-32.
Order: 46. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

A cancelled or superseded gateway lookup cannot satisfy a newer lookup, and an
old friend-request acknowledgement/error cannot close or edit a replacement form.
Use bounded request IDs on current gateways, preserve safe ordinary legacy replies,
and reject ambiguous legacy replies after cancellation until the connection changes.
Keep durable sent-request notifications separate from form ownership.

## Steps

- [ ] Reproduce old discovery replies settling replacement requests and absent reply IDs.
- [ ] Extract a correlated discovery broker and bind contact acknowledgements/errors.
- [ ] Echo bounded IDs on gateway success and refusal paths without changing delivery.
- [ ] Verify out-of-order actual browser replies, backend/frontend tests and required journeys.

## Execution record

Not started. Resume from the first unchecked step.

- 2026-12-01T21:35:14.990400+00:00: start: Reproduce out-of-order discovery, stale request acknowledgement UI and missing gateway correlation before adding scoped reply handling.

- 2026-12-01T21:45:15.314836+00:00: verify: Three frontend regressions and four backend cases failed before correlation. Current gateway discovery/request replies and pre-handler refusals now echo bounded operation IDs. Imported discovery/contact controllers reject stale results, keep ordinary clean-socket legacy replies, suppress ambiguous legacy replies after cancellation, and fence acknowledgement notifications by account/socket. The actual out-of-order discovery/acknowledgement journey passes through request acceptance. Full frontend passes 3512 tests with 70 optional skips; 49 focused backend cases pass. Lint caught shadowed local names, now corrected; full backend and shared regressions remain pending. Evidence: artifacts/remediation/REV-33/.
