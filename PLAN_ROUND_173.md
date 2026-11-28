# Round 173 — Complete acceptance on the release candidate

Created 2026-11-27. Planning baseline `a5b218e`. Status: complete locally on candidate `269073d`; manual/deployment signoff remains open.

## Objective

Replace accumulated historical/targeted evidence with a complete acceptance
manifest for one frozen product revision after round 172.

## Work and required checks

- [x] Record candidate commit/product-tree identity, working-tree state, date,
  OS, browser, Node/Python versions, dependency locks, CSS version and commands.
  Preserve source identity even if a later documentation-only commit records results.
- [x] Run the complete frontend and backend test suites, repository lint,
  generated locale/key checks, cold-path checks and whitespace checks.
- [x] Run every required group from [MVP_ACCEPTANCE_GATES.md](docs/MVP_ACCEPTANCE_GATES.md)
  using the actual current `web/scripts/run-smokes.mjs` definitions:
  `ui`, `cross-gateway`, `native-references`, `native-transfers`,
  `native-combined`, `pod-required`, `pod-acp`, and `pod-session`.
- [x] Use required mode and retain child logs, phase timings, exits, tier markers
  and cleanup outcomes. Keep WAC and ACP results separate. Use the existing
  measured budgets; do not increase limits or remove assertions to get a pass.
- [x] Derive case totals from the manifest; historical references to 40 cases are
  not the current runner inventory. Include the reference-controls journey added
  in round 166 and all previously required call, session and Forward assertions.
- [x] Investigate failures. A fixture correction needs a justified change and a
  passing affected rerun, with the failed invocation retained. Product changes
  produce a new candidate and repeat this round on that candidate.
- [x] Reconcile the current overview/support/checklist documents with the new
  manifest, while retaining old closeouts as dated historical evidence.

## Exit criteria

Every required check has passing evidence for the same candidate product revision.
No required skip, missing prerequisite, timeout, absent native completion marker
or killed child counts as a pass. Optional unit skips and warnings are listed
separately with reasons; local simulation is not provider or physical certification.
A configured CI job alone does not establish success.

Deliver `docs/ROUND_173_CLOSEOUT.md` plus a per-group/case acceptance manifest
with artifact locations. All required cases must have passing results even if
obtained through documented corrected reruns; never relabel a failed aggregate.
This round does not deploy or publish anything.

## Completion

Full local acceptance has passing evidence for all 41 required cases, with all
three native markers, 3,002 frontend tests and 4,931 backend tests passed. Optional
skips and the initial WAC failure plus unchanged passing recheck are retained in
[the closeout](docs/ROUND_173_CLOSEOUT.md) and permanent manifest. No source changed
during acceptance; physical/deployed/remote-provider checks are not inferred.
