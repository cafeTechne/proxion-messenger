# Protected direct-file DM transport

Status: the application control adapter and signed-in transport journey are
implemented. The opt-in [composer](DIRECT_FILE_UI.md) supports offers, history,
durable checkpoints and explicit missing-tail resume. Ordinary release clients
retain their current attachment route; the [roadmap](DIRECT_FILE_TRANSFER_ROADMAP.md)
tracks retention and rollout.

## Outgoing ownership

`web/direct-file-dm.js` accepts only canonical version-1 controls and the negotiated
version-2 reconnect extension, with a matching
event/message ID, transfer, conversation and exact account/device principals. A
typed pending control must already exist in `direct-file-store.js`. It rejects
file bodies, changed event contents, missing intents, blocked peers and mismatched
recipient identities before spending an encryption key.

The adapter uses `createDmOutbox` in a separate account/device scope. Its frozen
intent and prepared encrypted frames survive reload and lost pod acknowledgements.
These records do not enter ordinary pending-send UI, chat history, transcript
exports or notifications. The source file stays in endpoint storage; only control
text enters ratchet encryption and the DM pod inbox.

Transport acceptance confirms control metadata only. A confirmed encrypted job
remains retained until the typed outbox durably marks the exact control submitted.
The shared DM outbox's `canRelease` hook supplies this handoff; its default keeps
the existing text/native behavior. If the typed write fails, the next attempt
finds the confirmed original job without re-encrypting or posting another copy.
Background sweeps release eligible confirmed jobs and do not transmit pending
controls without a currently authorized publication attempt.

The adapter always requests a signed, encrypted envelope from `createWebDm`.
Signing failure or an obsolete caller/account/device generation prevents the POST.
Timestamp, display-name fields, ciphertext and ratchet material remain frozen
across retries. Provider version/device discovery and the frozen recipient key
must agree; there is no plaintext, old-attachment or pod-payload fallback.

## Capability boundary

The recipient's owner-published signer document can include `direct_file_v: 1`.
Discovery reads this value together with the primary device signer and obtains
the peer encryption key through the existing pod-key route. The new protocol
remains bound to that exact device.

`podPublishSigner(..., {directFileVersion: 1})` advertises support explicitly.
The normal release build leaves it off. The opt-in composer advertises only when
its account/device owner and local history are ready. The protected transport
probe installs its session owner only on throwaway accounts. Linked-device fanout and native/cross-mode version-1
attachments remain later adapters.

The opt-in build also advertises `direct_file_resume_v: 1` for a ready primary
device with local history enabled. Disabling file support removes both flags.
Fresh peer lookup must confirm this extra capability before spending encryption
keys on a v2 reconnect control. Existing v1 offers, acceptance and receipts retain
their schemas and identities.

## Incoming ownership

`createWebDm` reserves the direct-file text namespace, including unknown versions.
It never presents that namespace as normal chat. Known controls require an
encrypted message and a sender signature independently authorized against the
sender's pod identity. The typed adapter also checks the envelope message ID,
sender device, destination, conversation, schema and canonical text.

The local incoming journal has three stages:

1. **Pending:** authenticated metadata is durable, but ratchet recovery may still
   need to finish. No session owner receives it yet.
2. **Ready:** the exact-envelope receipt and ratchet recovery committed; the
   transfer owner can process the control.
3. **Applied:** the owner accepted responsibility for the control. Duplicate
   envelopes cannot revive it or replace its content.

An inbox or ready-state write failure leaves the pod copy for retry. The durable
receipt recovery path can finish readiness without decrypting the spent envelope
again. Handler failure keeps a ready row pending for its owner. Concurrent ready
notifications request another drain rather than disappearing behind an earlier
callback. Account/device changes fence writes and handler completion.

Known expired controls still require authenticated encryption, exact principals,
canonical schema and durable receive recovery. They commit as metadata, then move
to Applied without entering a live session or opening a connection. Previously
Ready controls that aged while offline follow the same path. This prevents old
signaling from stranding encrypted receive recovery without deleting prepared
send jobs.

Explicit [journal compaction](DIRECT_FILE_RECOVERY.md) acquires a peer send lease
before asynchronous inventory. Existing frozen jobs and raw send preparations
protect their transfers. Confirmed jobs can retire only after exact typed
submission commits. Archived authenticated replay crosses receive recovery without
recreating a hot inbox row or notifying a new session owner. Sources and local
history are preserved.

The availability helper uses the existing protected lease route. Positive reports
require exact source verification, including verified history-only copies without
an extra cache allocation. The publisher fences the initiating view through source
verification, typed admission and transport submission. Reports remain distinct
from byte-session state, acceptance and delivery. Lost acknowledgements and reload
retry the original frozen encrypted report; expired pending work stays retained.

The direct-file database is now schema version 5. Additive migrations preserve
earlier sources, controls, inbox records and checkpoints, and retain consumed
reconnect identities alongside completed summaries and replay fingerprints.
The incoming store is indexed by owner and conversation
scope. Admission is atomic and bounded at 256 rows per
account/device, refuses new work at capacity and preserves pending records. The
first incoming offer fixes its transfer identity. Full local reset clears the
incoming journal with the other owned stores.

## Native contacts on other gateways

Desktop users whose contact is a native account (a `did:key` address on another
gateway) use the same transfer protocol. The account in each principal is the
gateway DID the contact knows you by; the device is the client DID.

- The client registers `native_direct_v: 1` (unless direct files are turned
  off). The gateway answers `native_media_capability` queries that carry
  `native_direct_v: 1` with the contact's device DID, signed by the contact's
  gateway. Accounts on one gateway share its DID, so direct transfers need a
  federated contact and are refused between accounts on the same gateway.
- Controls are ratchet-encrypted like any DM, but travel as
  `native_direct_control`: the sending gateway relays the sealed frame to the
  contact's gateway, which hands it only to the named, opted-in device. Neither
  gateway stores, syncs or pushes it; an offline device means the sender's
  outbox retries.
- The receiving client decrypts it in the gateway DM reader and passes it to the
  transfer journal (`handleControl`), never to chat, history or notifications.
- Files to a native contact without a published key are refused
  (`native_unkeyed`) rather than sent through the gateway unencrypted.
- Proof: `tests/test_native_direct_capability.py` (capability, relay, refusals,
  nothing stored), `native-direct-files.test.js`, `routed-direct-files.test.js`,
  `gateway-dm-receive.test.js`, and `smoke_native_direct_files.mjs` (two
  gateways, exact bytes, composer path, no custody command or plaintext name).

## Verification and next integration

`npm run smoke:direct-file-dm` uses the actual application control adapter, two
Solid-OIDC browser sessions and a throwaway Solid server. It checks a full 2 MiB
file, identical encrypted retry after lost acknowledgement and sender reload,
local history/storage refusal, exact completion receipts, and a retained prefix
resumed after both endpoint pages reload. Chromium-to-Firefox exercises the same
durable store and fresh connection exchange. Pod request inspection rejects attachment-resource writes
and checks that encrypted DM controls remain bounded independently of file size.

This transport journey's session UI driver is a fixture. The separate
[composer prototype](DIRECT_FILE_UI.md) now exercises the actual picker, offer
cards, capability readiness and local file/history presentation. Its opt-in build
routes browser DM files, voice notes, GIFs and forwarding through this adapter.
File-route capability reads bypass the HTTP cache so a withdrawn version cannot
silently select an obsolete route. Old stored files and prepared legacy sends
retain their existing behavior; new prototype sends have no hidden upload fallback.

The December 2 protected-route acceptance (archived under the `docs-archive-2026-12-13` tag)
records source hashes, required browser results, provider/browser variants,
fixture diagnostics and the remaining composer boundary.
