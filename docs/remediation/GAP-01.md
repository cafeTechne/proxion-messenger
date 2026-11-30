# GAP-01: Deployed revision and actual two-person journey

Status: needs_external_evidence. Created from the application review at `46d3ea2`.
Order: 22. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Record the deployed SHA/assets/worker, then invite, approve, chat, friend, DM, reload and restore with each participant owning once.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

No deployed commit parity or real two-account/provider signoff was performed. The public app URL is user-supplied; no production messages or deployment changes were made.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Record the deployed SHA/assets/worker, then invite, approve, chat, friend, DM, reload and restore with each participant owning once.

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

- 2026-11-30T14:56:54.853247+00:00: start: Prepare deployment/provider acceptance and inspect public version metadata without signing in or changing production data.

## Provider signoff record

After the verified revision is deployed, run:

```sh
node scripts/check_deployment.mjs https://cafetechne.github.io/proxion-messenger/app/ EXPECTED_40_CHARACTER_SHA
```

Keep its JSON output with the acceptance record. A matching manifest confirms the five listed critical assets, not every served
asset or the active worker in either participant's browser.
Record the active worker/cache version on both devices after accepting the update.

Use two consenting participants with their own solidcommunity.net accounts. Each
participant creates one disposable room and invites the other. Record the result
of owner approval without reload, automatic membership on the recipient, exchange
of room text, friendship from member/message menus, bidirectional encrypted DM,
F5 on both sides, tab handoff, and return from an expired session. Repeat with the
other owner. Record OS/browser versions, revision, time and pass/fail per step;
omit credentials, tokens and private message content. A failure stays open with
the precise last successful step. No production acceptance was performed here.

- 2026-11-30T14:58:15.007497+00:00: verify: Static assembly and 11 build tests passed, including version/asset-hash metadata. Pages stamps the exact CI revision. Read-only public parity check found build-info.json HTTP 404, so deployed parity cannot be established yet. Added the two-owner solidcommunity.net acceptance procedure; no sign-in or production data changes. Evidence: artifacts/remediation/GAP-01/.

- 2026-11-30T14:58:17.665296+00:00: commit: 014ad5637cfc5c791bcc6293f3e55701a9fa10a7

- 2026-11-30T14:58:17.696791+00:00: external: Preparation committed. Public build-info.json is not deployed; exact live asset parity, both active workers and the real two-person solidcommunity.net journey remain unverified.
