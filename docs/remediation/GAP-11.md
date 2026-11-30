# GAP-11: Static OIDC configuration

Status: completed_local. Created from the application review at `46d3ea2`.
Order: 32. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Document and test per-host client ID/redirect configuration if arbitrary static hosting is claimed.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

The checked-in client identifier document names the project's canonical GitHub Pages host. Both app/ and app/index.html redirect URIs are present, so that suspected mismatch was dismissed. Other static hosts require a matching client document/configuration.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Document and test per-host client ID/redirect configuration if arbitrary static hosting is claimed.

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

- 2026-11-30T15:20:26.714790+00:00: start: Generate and validate per-host Solid OIDC client metadata for custom static hosting.

## Host-specific metadata

The static builder now accepts `PROXION_PUBLIC_APP_URL`, requires an HTTPS
directory base and generates all client, redirect/logout and logo URLs from it.
The canonical checked-in document remains the Pages default. Built metadata is
included in deployment asset hashes. Unit and CLI output checks cover another
host/subdirectory and reject credentials, query/fragment, insecure URLs and file
bases. See [static hosting instructions](../SELF_HOSTING.md). Actual provider
sign-in on a new host remains part of GAP-01, not a property of JSON validation.

- 2026-11-30T15:21:57.746214+00:00: verify: 23 build/auth/client-document tests passed. Alternate-host CLI assembly produced matching client and redirect URLs; built OIDC metadata now has an asset hash. Invalid public bases are rejected. Canonical directory and index.html redirects remain valid. New-host provider sign-in remains external GAP-01 acceptance. Whitespace passed. Evidence: artifacts/remediation/GAP-11/.

- 2026-11-30T15:22:00.335383+00:00: commit: a2dfc60758e4d14f52ba86b7910e3682b7c82669

- 2026-11-30T23:57:09.577296+00:00: final_acceptance: Local acceptance passed on `06c4bf3`; see [acceptance record](../acceptance/remediation-06c4bf3.json). This closes the bounded local work, not external signoff or unavailable protocol parity.
