# GAP-09: Python/Rust advisories and packaged desktop

Status: needs_external_evidence. Created from the application review at `46d3ea2`.
Order: 30. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Audit the actual release dependency sets and binaries separately; verify install, update signature, rollback, keychain and platform permissions if desktop is to be supported.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

npm was audited. No complete Python/Rust advisory scan or physical installer/updater acceptance was performed. Cargo.lock exists and CI uses locked cargo commands; absence of an advisory scan does not establish a vulnerability.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Audit the actual release dependency sets and binaries separately; verify install, update signature, rollback, keychain and platform permissions if desktop is to be supported.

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

- 2026-11-30T15:14:05.914118+00:00: start: Audit exact installed Python and locked Rust dependency versions, keeping actual release-binary and physical installer evidence separate.

## Audited inputs and publication boundary

[RELEASE_DEPENDENCIES.json](RELEASE_DEPENDENCIES.json) records an OSV scan of
42 installed Python packages and 590 registry crate/version entries in Cargo.lock.
The query completed; Python returned no advisory IDs, while 19 Rust entries have
records, including maintenance notices, aliases and unresolved vulnerability
records. This is not a scan of existing installer binaries or proof that every
locked crate is reachable on every target.

New native publication now runs the same audit against each platform's installed
Python inputs and the locked Rust graph, retains its report and fails on advisory
records or incomplete lookup. The current native graph is not cleared for a new
release. Do not hand-edit lock versions or force a Tauri major upgrade without
compiling, startup, updater and keychain checks. The initial audit had no Rust
toolchain or physical desktop release environment; supported dependency upgrades,
actual binary SBOM and installer/update/rollback evidence remain open. Browser
Pages publication is independent of this native-release gate.

- 2026-11-30T15:17:28.991234+00:00: verify: OSV lookup completed for 632 exact package versions: 42 installed Python packages returned no advisory IDs; 19 of 590 locked registry Rust entries returned records. Classified maintenance versus vulnerability metadata and aliases; retained non-registry exclusions. Native release jobs now audit their actual installed inputs and fail before publication on records or lookup failure. YAML/order and Python compile checks passed. No Rust compiler, installer binaries or physical release environment is available; supported upgrades/applicability and binary/update/keychain signoff remain open. Evidence: artifacts/remediation/GAP-09/ and RELEASE_DEPENDENCIES.json.

- 2026-11-30T15:17:32.692827+00:00: commit: a90103bf64d00a29f31421a3caec640f243fed9e

- 2026-11-30T15:17:32.725370+00:00: external: Local input audit completed, but the Rust graph has unresolved records and is not cleared for a new native release. Rust build/applicability upgrades, non-registry source review, release-binary SBOM and physical installer/updater/keychain evidence remain unavailable. Native publication is gated.

- 2026-12-01T01:00:17.461102+00:00: start: Provision an isolated Rust toolchain and resolve compatible locked dependency updates before considering any native API migration.

- 2026-12-01T01:01:37.644042+00:00: action: Rust 1.100.1 is available under /tmp. Ask Cargo to resolve patched rustix 1.1.6, URL 2.5.9 and Tokio 1.53.3 with the existing Tauri APIs, then inspect the lockfile diff.

## Compatible patch follow-up

Cargo updated rustix to 1.1.6, URL to 2.5.9, its form_urlencoded dependency to
1.2.3, and Tokio to 1.53.3. Locked metadata resolves and the three patched crates
compile with the resolved Linux features. Both git plugin commits are unchanged.
Cargo also resolved several existing Windows dependency edges; Windows build
acceptance remains open.

The exact-version advisory query completed again. Sixteen locked Rust versions
retain records, down from nineteen. The full desktop check stopped at missing
pkg-config/OpenSSL development prerequisites. The isolated Rust toolchain does
not provide the system libraries or physical release environment. Larger
dependency/API migrations, binary inventory and installer/updater/keychain
acceptance remain open, and the native publication gate remains in place.

- 2026-12-01T01:04:35.490712+00:00: action: Cargo resolved four patch packages. Validate the locked native graph, attempt a native check, and re-query exact dependency versions before recording residual release blockers.

- 2026-12-01T01:06:09.162773+00:00: verify: Cargo resolved rustix 1.1.6, URL 2.5.9 (form_urlencoded 1.2.3) and Tokio 1.53.3. Locked metadata and Linux compile checks for the patched crates passed; git plugin commits unchanged. Exact OSV re-query completed: 42 Python entries without records; 16 of 590 Rust entries retain records, down from 19. Full desktop compile stopped at missing pkg-config/OpenSSL development prerequisites. New native publication remains gated. Evidence: artifacts/remediation/GAP-09/followup/.

- 2026-12-01T01:06:38.840582+00:00: commit: 2c5775aa820d16c6c5d3d8ce8b24a9f23fbd14db

- 2026-12-01T01:06:38.873193+00:00: external: Compatible patches are committed and compile-checked. Sixteen locked Rust versions still have advisory records; larger API upgrades, full native builds, binary inventories and physical installer/updater/keychain acceptance remain open. Publication remains gated.
