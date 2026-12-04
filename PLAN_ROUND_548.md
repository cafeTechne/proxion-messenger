# Plan round 548: Direct connection diagnostics and explicit relay boundary

Status: planned. Depends on round 547's candidate artifact and uses the existing
versioned metadata/data-channel protocol.

## Outcome

A user can understand whether file transfer is waiting for the other device,
connecting, using a verified direct route, or unable to establish an allowed
connection. Network failure retains recoverable work and never invokes a pod
payload fallback.

## Requirements

- R548-01: Describe connection configuration in a pure, testable file-specific
  network policy. Preserve STUN defaults and direct-only behavior. Do not inherit
  call TURN settings or credentials as implicit permission to relay files.
- R548-02: Inspect the selected candidate pair through bounded WebRTC statistics
  only after a route exists. Label Direct only from actual candidate evidence.
  Unknown/unavailable statistics stay unknown. A configured relay must be labeled
  Relayed; connecting and metadata submission do not establish either.
- R548-03: Route changes, failed ICE, timeout and permission/account changes must
  dispose old observers and connections. Bind diagnostics to the active fresh
  request/session generation; an old statistics promise cannot update a new file.
- R548-04: Provide bounded connection-failure feedback and retain sources,
  checkpoints and metadata retry owners. Distinguish connection failure from
  integrity failure, recipient refusal, unavailable history and source loss.
- R548-05: Specify optional relay configuration before implementing it: supported
  URL schemes, explicit file permission, operator configuration, credential
  lifetime/redaction, live encrypted forwarding and no durable payload storage.
  No public relay service or account is provisioned by this round.
- R548-06: Existing direct-only candidate and SDP filters remain enforced in
  normal transfers, resumes and reverse recovery. Enabling relay in one mode
  cannot authorize it in another without an explicit shared policy.
- R548-07: Automated loopback success is recorded separately from real
  separate-network connectivity. Physical iOS, macOS, Linux and provider
  acceptance remain open until genuine evidence exists.

## Implementation and test boundaries

Start in `web/direct-file-session.js` and extract file-network configuration and
generation-owned diagnostics into dedicated modules. Wire a coarse route/status
model through `direct-files.js` and the panel. Keep raw addresses and credentials
out of user-facing status, pod records and logs. Prefer event-driven/bounded
observation; do not create per-chunk pod writes or unbounded polling.

## Acceptance examples

1. Host/server-reflexive selected pair yields Direct only while that exact
   session is current; relay or unknown evidence never yields Direct.
2. Simulate failed ICE and a real browser timeout. No receipt is generated; the
   exact verified prefix/source remains reviewable after reload.
3. Resolve an old `getStats` promise after cancellation, account replacement or a
   resumed generation; the new card remains untouched.
4. Direct-only rejects configured TURN/relay candidates. An explicit isolated
   relay fixture may verify the approved path without changing ordinary builds.
5. Voice/screen sharing and file activity remain independent.

## Verification and exit

Unit tests for policy, route evidence, stale callbacks and bounded teardown;
real local browser connection and failure journeys; required cross-gateway/call
and native regression tiers when session/composition paths change. Record any
relay acceptance as configured local evidence only. Exit: network behavior and
remaining external acceptance are explicit enough for round 550 to make a
browser-DM release decision.

## Shared contract and evidence

Read [rollout decisions](docs/DIRECT_FILE_ROLLOUT_DECISIONS.md) and
[handoff](docs/DIRECT_FILE_ROLLOUT_HANDOFF.md) before changing code. The existing
[transfer roadmap](docs/DIRECT_FILE_TRANSFER_ROADMAP.md) remains the architecture
contract. Baseline: `ba79207`, pushed to `origin/main`; 3,980 frontend tests,
70 optional skips and 37 required browser cases passed in the preceding
[acceptance](docs/acceptance/direct-file-repair-2026-12-03.json).

Record each completed requirement, product commit, exact command, result, raw
evidence path and remaining limitation in the handoff. Preserve failures and
replays. A passing test that uses injected sessions or a compatibility fixture
does not establish the production default. Do not mark a round complete from a
test count alone. Do not increase the 2 MiB limit, rewrite signed history,
delete cryptographic recovery state, or silently upload new attachment bytes
to pods. Physical-device, provider and separate-network signoff have separate
statuses and cannot be inferred from local browser automation.
