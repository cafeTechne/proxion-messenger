# Plan round 551: Room and native direct-transfer migration contracts

Status: planned design and implementation workstream after the browser-DM
default. This round groups the already existing roadmap milestones 4 and 5; it
does not add unrelated features or block the browser-DM release.

## Outcome

Define mode-specific contracts that can subsequently replace room/native payload
uploads while retaining current files and accepted/prepared work. Implement each
mode only after its protocol and acceptance matrix are explicit.

## Solid room specification

- R551-01: Bind file offers and per-device sessions to the signed room ID, sender,
  intended downloader, offer manifest and current verified membership/authority.
  A digest or a cached roster is insufficient authorization.
- R551-02: Specify where room control metadata/key material lives, who may read
  it, how devices are discovered and which existing message signatures and
  membership transitions are authoritative. Keep file bytes out of pod messages,
  previews, thumbnails and encrypted control bodies.
- R551-03: Define bounded fanout, per-device progress, queue fairness and source
  retention/consent. One member's receipt must not imply delivery to others.
- R551-04: Specify history and late-join eligibility, removal, room closure,
  source opt-out and expiry. Stop future serving when authorization ends;
  previously downloaded copies stay with their recipients.
- R551-05: Reuse verified chunking/backpressure/checkpoints where possible, while
  keeping the existing DM principal and recovery schemas immutable. Introduce
  separately negotiated room extensions with strict bounded schemas.

## Native and existing-file specification

- R551-06: Inventory actual gateway/native byte custody, prepared ratchet jobs,
  restart behavior, cross-mode commands and linked-device fanout. Map each to an
  explicit compatible protocol or an unavailable result; do not relabel gateway
  custody as recipient delivery.
- R551-07: Preserve existing files, exact encrypted retries, media kinds and
  readable history. Define an explicit re-share/cleanup path. No automatic
  deletion, signed-message rewriting or conversion of prepared payloads.
- R551-08: Roll out one supported mode at a time with its own capability,
  limits and evidence. Do not broaden browser-DM capability to claim room/native
  support. Native release packaging and real platform acceptance stay distinct.

## Acceptance matrix and implementation order

First write concrete schemas and state transitions, then executable authorization
tests, then one real room offer/download, then durable resume/revocation and
bounded multi-recipient fanout. Exercise owner/member send, late join, removal,
closure, device replacement, stale membership, source loss, concurrent voice and
screen sharing, both endpoint reloads and local storage refusal under WAC/ACP.
Next implement one native/cross-mode adapter and repeat custody, pending-send and
linked-device journeys with live gateway harnesses.

## Boundaries and exit

This is not authorization to invent a third-party file hosting service, upload
attachments to pods as an automatic fallback, or provision production relay
accounts. Any necessary server/operator choice must first be made concrete in
the decision log. Exit means a separately specified and tested supported mode;
an implementation sketch or a passing DM journey is not room/native completion.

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
