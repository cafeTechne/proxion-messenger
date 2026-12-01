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

## Local rejoin follow-up

The expanded local WAC journey caught `RemoteProtocolError` while the gateway
saved a joiner's pending marker. This write precedes the request to the owner,
so its failure correctly prevented publication but left that attempt undelivered.
It was an unconditional PUT, outside the gateway's guarded transport retry path.

Pending markers now use create-only `If-None-Match: *`. A lost response or
temporary upstream failure triggers a read of that exact room/owner marker. A
matching durable record permits publication; an absent record permits one more
conditional attempt with identical bytes. Conflicts with mismatched/malformed
records, denied access, exhausted retry and account changes fail without sending
the request. Existing records are never overwritten by this recovery path.

The local room journey now injects a failure before dispatch and a lost response
after a real gateway write. It asserts those cases actually execute and then
exercises owner approval, reload, removal and rejoin under WAC and ACP. These
fixture results remain separate from the live provider/device acceptance above.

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

- 2026-12-01T01:29:13.254924+00:00: start: The expanded local journey found an upstream disconnect during pending-join persistence. Make marker creation conditional and reconcile a committed/lost response before publishing the request, without replaying arbitrary mutations. Preserve the failed WAC evidence and rerun both WAC/ACP room joins.

- 2026-12-01T01:32:27.642584+00:00: action: Conditional pending-join creation and readback reconciliation pass 91 focused tests, including lost replies, bounded retry, conflict/refusal and account changes. Add real-gateway pre-commit and post-commit reply-loss cases to the WAC/ACP room journey, then rerun both models.

- 2026-12-01T01:37:53.347875+00:00: action: The first live fault tests completed rejoin but failed their injection assertion: the connection binds WebSocket.send before the test replaces its prototype. Move fault injection to a fresh production podio instance using the real gateway fetch, and assert both injected failures actually execute.

- 2026-12-01T01:43:30.115543+00:00: verify: Conditional pending markers and bounded lost-response reconciliation passed 3283 full frontend tests plus the added concurrency regression in 92 focused checks; lint/i18n/whitespace passed. Both WAC and ACP full room journeys passed with asserted pre-dispatch and post-write response loss, automatic join/rejoin, owner retry after reload, two-way files/voice/polls, removal and closure. The 16 optional live-pod integration cases also passed without skips. The separate 25-case UI/cross-gateway/native run completed with no failures. Initial WAC upstream failure and unsuccessful test-hook attempts remain retained. Public/provider and physical-device parity remain unverified. Evidence: artifacts/remediation/GAP-01/rejoin/ and GAP-06/.

- 2026-12-01T01:43:33.696509+00:00: commit: 7fe5a2bd5356c3fa1c8891b9dbf61479db6eb929

- 2026-12-01T01:43:33.727310+00:00: external: Local WAC/ACP join and rejoin recovery is committed and tested through lost responses. User deferred physical/provider testing. Exact public deployment parity, active device workers and real solidcommunity.net two-person acceptance remain pending.
