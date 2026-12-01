# REV-33: Uncorrelated gateway replies settle replacement contact operations

Status: completed_local. Created from contact response-order inspection after REV-32.
Order: 46. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

A cancelled or superseded gateway lookup cannot satisfy a newer lookup, and an
old friend-request acknowledgement/error cannot close or edit a replacement form.
Use bounded request IDs on current gateways, preserve safe ordinary legacy replies,
and reject ambiguous legacy replies after cancellation until the connection changes.
Keep durable sent-request notifications separate from form ownership.

## Steps

- [x] Reproduce old discovery replies settling replacement requests and absent reply IDs.
- [x] Extract a correlated discovery broker and bind contact acknowledgements/errors.
- [x] Echo bounded IDs on gateway success and refusal paths without changing delivery.
- [x] Verify out-of-order actual browser replies, backend/frontend tests and required journeys.

## Execution record

Execution events below preserve reproductions and verification checkpoints.

- 2026-12-01T21:35:14.990400+00:00: start: Reproduce out-of-order discovery, stale request acknowledgement UI and missing gateway correlation before adding scoped reply handling.

- 2026-12-01T21:45:15.314836+00:00: verify: Three frontend regressions and four backend cases failed before correlation. Current gateway discovery/request replies and pre-handler refusals now echo bounded operation IDs. Imported discovery/contact controllers reject stale results, keep ordinary clean-socket legacy replies, suppress ambiguous legacy replies after cancellation, and fence acknowledgement notifications by account/socket. The actual out-of-order discovery/acknowledgement journey passes through request acceptance. Full frontend passes 3512 tests with 70 optional skips; 49 focused backend cases pass. Lint caught shadowed local names, now corrected; full backend and shared regressions remain pending. Evidence: artifacts/remediation/REV-33/.

- 2026-12-01T21:45:20.950756+00:00: commit: f5a7655c7f021cd4e4c20b3744c8cdf8e30f43ad

- 2026-12-01T21:49:51.881931+00:00: action: Source fixes are checkpointed. Full frontend passes 3512 tests in normal and shuffled order (70 optional skips); full backend passes 4990 tests (15 optional skips, no warnings summary); all 22 live Solid tests, Firefox sign-in/reload and final contact refusal/out-of-order/acknowledgement journey pass. Frontend gates pass. Finish all required browser groups before closing acceptance; independent group logs are under artifacts/remediation/contact-followup/.

- 2026-12-01T21:58:35.151713+00:00: final_acceptance: Final local acceptance: 3512 frontend tests pass in normal and shuffled order (70 optional skips); 4990 backend tests pass (15 optional skips, zero warnings); 22 live Solid tests and all 46 required browser cases pass. The actual contact cancellation/refusal/out-of-order/acknowledgement/acceptance journey and Firefox sign-in/reload pass. Record: docs/acceptance/contact-entry-f661d7f.json. External/design and native release evidence remain separate.
