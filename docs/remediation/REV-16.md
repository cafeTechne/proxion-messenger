# REV-16: HTTPS outbound destination validation is not enforced at connection time

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 16. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Bind HTTPS connections to the approved destination while preserving original Host, SNI and certificate verification. Review every outbound helper and redirect path consistently.

## Evidence and starting points

- `proxion-messenger-core/src/proxion_messenger_core/network.py:73`
- `proxion-messenger-core/src/proxion_messenger_core/network.py:122`

A local fixture demonstrated that the address approved during validation can differ from the HTTPS connection destination, while certificate and hostname verification remain enabled. The HTTPS helper retains the hostname instead of binding the connection to the approved address.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Controlled destination-change, mixed-address and redirect tests reject unapproved destinations without weakening TLS verification. Keep technical demonstration material in local evidence rather than the work-list report.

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

- 2026-11-30T14:39:45.884481+00:00: start: Pin HTTPS connections to validated addresses while retaining the original TLS hostname and Host header; use defensive regression tests only.

- 2026-11-30T14:41:42.939458+00:00: verify: 57 defensive focused tests passed. All eight helpers connect to the validated numeric address with the original Host/SNI name and ignore environment proxy routing. A disposable TLS fixture confirms valid hostname/certificate success and mismatched certificate rejection. Cold-path/whitespace checks passed. No external demonstration executed. Reference: https://www.encode.io/httpcore/extensions/#sni_hostname. Evidence: artifacts/remediation/REV-16/.

- 2026-11-30T14:41:47.150811+00:00: commit: 5f0ae0d2e861c97847468ce6f154bb4279a6f137

- 2026-11-30T14:43:33.029550+00:00: start: Complete the same HTTPS pinning correction in the separate preview and outgoing webhook callers; reuse the bounded resolver.

- 2026-11-30T14:44:50.796289+00:00: verify: The additional 41 preview/webhook/TLS tests passed. Link previews now use the shared bounded/pinned GET path; outgoing signed webhooks use validated IP plus original SNI/Host and the bounded resolver. Removed both separate HTTPS hostname-resolution paths. Cold-path/whitespace passed. Evidence: artifacts/remediation/REV-16/callers.log.

- 2026-11-30T14:44:53.360561+00:00: commit: 117a455459feaf855cc6c58467c7d75104a1cf7f

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
