# GAP-10: Historical empty ACP inbox resource

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 31. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

On recurrence, capture redacted request/status/resource metadata and precise revision. Keep malformed/unreadable content intact until a safe ownership/retry policy is demonstrated.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

The older failed blocked-DM cleanup case remains unexplained. The related failed-delete retry gaps were repaired in f35944c, and this review's fresh ACP run passes; neither establishes the historical cause.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

On recurrence, capture redacted request/status/resource metadata and precise revision. Keep malformed/unreadable content intact until a safe ownership/retry policy is demonstrated.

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

- 2026-11-30T15:17:32.758209+00:00: start: Add content-free inbox read diagnostics for empty or unreadable resources while preserving them for retry and investigation.

## Recurrence diagnostics

### Blocked-delivery acceptance follow-up

An expanded ACP run found an empty resource still in the inbox when the
blocked-message test expected the whole inbox to be empty. That assertion did
not identify the blocked delivery and was incompatible with preserving malformed
objects. It does not establish how the empty object was created.

The messaging journey now confirms the sender's signed ciphertext POST and its
returned resource URL against the exact message ID, then requires a 404 for that
resource and no displayed plaintext. A separate deliberately empty object must
remain readable, unchanged and represented by content-free diagnostics. Only
that disposable fixture is removed explicitly by the test owner afterwards.
This distinguishes successful blocked-delivery cleanup from unrelated inbox
contents without changing the application's preservation policy.

`window.proxionInboxDiagnostics()` returns at most 50 recent failure-metadata
records for the current account, in browser and gateway-pod modes. Records hold
only inbox kind, an in-memory opaque resource number, HTTP status, declared
length, observed character count, reason, occurrence count and time. They contain
no resource URL, sender identity, token or payload. Account/root changes clear
the records; they are not persisted. The collector makes no extra request and
never deletes unreadable resources. Combine its output with the GAP-01 deployed
revision/active-worker record and a redacted network observation on recurrence.

Tests cover empty and malformed bodies, repeated observations, bounded storage,
account changes and retained inbox objects. The historical ACP zero-byte resource
has not recurred or acquired a confirmed cause. A clean later ACP run cannot
close that historical root-cause question; this task completes safe diagnostics.

- 2026-11-30T15:20:02.959219+00:00: verify: 93 focused tests passed. Current-account inbox diagnostics retain only bounded content-free read metadata, reset on account/root changes, make no extra requests and never delete empty/malformed objects. Lint/whitespace passed. Historical empty ACP cause remains unknown; the final ACP acceptance will not be labeled proof of its cause. Evidence: artifacts/remediation/GAP-10/.

- 2026-11-30T15:20:26.683010+00:00: commit: 1daa713604301e803dfab8ee38d448c4a71d4552

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.

- 2026-12-01T01:43:33.758382+00:00: start: The ACP blocked-DM smoke conflated deletion of a blocked delivery with an empty inbox, despite preserved malformed resources. Track the exact confirmed blocked POST and require its deletion while deliberately retaining a separate empty object. Keep the historical empty-object cause unproven.

- 2026-12-01T01:48:44.131707+00:00: verify: Both complete WAC and ACP cross-mode DM journeys passed: exact signed-ciphertext POST/location matched to the sender message ID, that resource became 404 without displayed plaintext, and a separate empty resource remained unchanged with bounded content-free diagnostics. Signer takeover/reclaim also passed. Final frontend: 3284 passed, 64 optional skips. Final Firefox HTTPS provider/password/consent, room post/reload, clipboard write and actual transcript download passed with production CSP and no page/console errors. Static build, bundle provenance, cold paths and whitespace passed. Historical empty-object origin remains unknown and no production object was deleted. Evidence: artifacts/remediation/GAP-10/blocked-delivery/.

- 2026-12-01T01:48:46.266918+00:00: commit: d8eea0569817628c4bdde77ae4644391b96c4076

- 2026-12-01T01:50:20.578675+00:00: followup_acceptance: Follow-up local acceptance passed; exact blocked delivery and empty-resource preservation verified under WAC/ACP. Historical empty-object origin remains unproven. See docs/acceptance/remediation-followup-7fe5a2b.json.
