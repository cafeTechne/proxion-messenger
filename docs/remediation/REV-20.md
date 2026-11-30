# REV-20: Locked dependencies have unresolved advisory entries

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 20. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Triage exact affected APIs and execution conditions; update compatible versions, lock and rebuild shipped artifacts, then rerun functional gates. Do not blindly apply force fixes or suggested SDK downgrades.

## Evidence and starting points

- `web/package.json:81`
- `web/package-lock.json:1`

The full npm audit reports 25 affected dependency entries: 2 critical, 16 high, 6 moderate, 1 low. Production-only audit reports four entries: three moderate and one low, with no high/critical production entries in that scan. The critical entries are development/test tooling.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Document each advisory's applicability and resolution. No unresolved applicable critical/high toolchain issue remains without an explicit decision; the audited dependency graph must match shipped bundles.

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

- 2026-11-30T14:46:44.335506+00:00: start: Triage current npm advisories by dependency scope and apply compatible targeted updates with reproducible bundle checks.

- 2026-11-30T14:47:56.280416+00:00: action: Select patched Vitest 4.1.12, Puppeteer 25.19.0 and esbuild 0.28.1; align Node support, refresh compatible transitive patches, and retain SDK major-version policy.

- 2026-11-30T14:49:09.567295+00:00: action: npm 10 failed resolving peers from the old lockfile. Resolve the declared compatible ranges in an isolated directory without the old lock, then inspect every version change before adopting it.

- 2026-11-30T14:50:43.818181+00:00: action: The isolated candidate has zero high/critical advisories. The five remaining entries share uuid v3/v5/v6 buffer advisory; inspect SDK v4-only use and shipped-bundle reachability, then adopt the lock with an npm ci reproducibility check on Node 22.

- 2026-11-30T14:53:46.913360+00:00: verify: Clean npm ci passed on Node 22. Patched tooling/full graph: 0 high, 0 critical (previously 16 high/2 critical); remaining 5 moderate full entries and 3 production entries inherit the single UUID buffer advisory. Documented exact API condition and verified affected legacy SDK modules are absent from the served bundle; no SDK downgrade/force override. Rebuilt bundle/provenance and SDK/i18n/lint/static gates passed. Frontend 3235 passed, 64 optional skips; Linux Firefox reference and local Solid sign-in browser journeys passed. Recorded initial npm peer crash and navigator/obsolete reset-contract test corrections. Evidence: artifacts/remediation/REV-20/ and DEPENDENCY_TRIAGE.json.

- 2026-11-30T14:53:49.677456+00:00: commit: 4a9a7c09eba057539f5e38b293bae8743c7caa26

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
