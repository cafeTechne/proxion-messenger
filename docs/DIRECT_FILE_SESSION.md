# Direct file session controller

Status: the milestone 2 session layer and [protected DM transport](DIRECT_FILE_DM.md)
are implemented. The opt-in [browser composer](DIRECT_FILE_UI.md) also supports
durable checkpoints and explicit missing-tail resume. Normal release file sending
still uses its current pod/native routes. The [roadmap](DIRECT_FILE_TRANSFER_ROADMAP.md)
tracks retention and migration work.

## Ownership and adapters

`web/direct-file-session.js` owns one offer, one accepted recipient device and one
data-only `RTCPeerConnection`. It uses the [version 1 controls](DIRECT_FILE_PROTOCOL.md)
and pure completion model. The sender creates the offer description; the recipient
creates the answer. Repeated acceptance does not start another connection or reset
progress. A changed accepted session or remote description cannot replace the
established identity.

The host provides these trust boundaries:

| Adapter | Required contract |
| --- | --- |
| `authenticatedFrom` | An independently authenticated WebID/device principal for the initial offer |
| `receive(control, authenticatedFrom)` | The independently authenticated sender of each protected control; never derive this argument from the control body alone |
| `current()` and `dispose()` | Bind the lifetime to the account, device, auth generation and allowed peer; dispose on logout, account change, block or transfer removal |
| `publish(control)` | Pass only metadata to the durable direct-file outbox and protected message adapter; return `{ok: true}` for metadata submission, not file delivery |
| `loadSource({offer, current})` | Read retained local bytes for this exact offer, with the supplied lifetime fence |
| `commitReceived({offer, blob, sessionId, current})` | Idempotently commit verified bytes and readable local history before returning the exact commit acknowledgement |
| `onState` / `onError` | Render observations; callback failure does not alter file custody |

The commit acknowledgement contains `committed: true`, `transferId`, `offerEventId`,
`sessionId`, `digest` and `size`. A boolean, a transport acknowledgement, a promise
that has not settled, or a mismatched file identity cannot mark receipt. The
adapter must check `current()` at the actual transaction boundary. Session state
does not itself persist application history or perform identity verification.

`authorizes(control)` accepts exact controls issued by this session for the
direct-file outbox's non-offer authorization hook. It does not authenticate an
incoming message. The host must negotiate peer version 1 before creating the
outbox context; the session layer does not assume compatibility with old clients.
Reconnect additionally requires explicit peer resume support, authenticated
request/acknowledgement journals and `startResume()`. Its fresh channel is bound
to both event challenges while retaining the original accepted session.

## Data path and bounds

`web/direct-file-frames.js` frames bytes only for the data channel. Frames are at
most 16,384 bytes, including a 12-byte version/magic, sequence and length header.
Chunks must arrive in order with the exact expected lengths. The explicit end
frame binds the transfer, accepted session, total size and digest. Missing,
duplicate, altered, oversized, extra or wrongly bound frames cannot commit.

The current file cap stays at 2 MiB. The sender rechecks retained source bytes
before sending. The recipient checks size, blocked file signatures and SHA-256
before requesting local commit. The sender keeps at most 64 KiB in the channel's
send buffer, waits for low-buffer notification, and releases waiters on close,
cancellation or disposal. Early remote and local ICE candidates are bounded at
32 per side. The serialized control/action queue admits at most 64 pending jobs;
cancellation can still run while publication is stalled.

Only the intended, ordered, reliable channel is accepted. Its label binds the
transfer and accepted session, and its initial protocol is `proxion-direct-file-v1`.
Resumed channels use `proxion-direct-file-v2` and include the fresh source ACK ID
in their label. The receiver starts from a verified prefix snapshot; both v2
signaling and the end frame bind the new connection pair.
An extra channel, unreliable delivery or a negotiated message size below the
frame limit fails the connection. Transfers never call capture APIs or share
the call media connection.

By default the session uses STUN with no call-default TURN relay. TURN settings,
relay-only policy and relay candidates require explicit file relay permission.
Descriptions containing relay candidates are refused under the direct-only
policy. No failure path uploads the file to a pod or another content store.
Selected-route labels remain part of application integration.

## Completion and recovery boundaries

After sending the end frame, the sender waits for the authenticated recipient
receipt. Full progress, metadata submission and a closed channel do not establish
delivery. A valid exact receipt can still confirm a transfer after a connection
timeout; cancellation remains final.

On recipient storage refusal, the controller closes the connection and retains
the complete bounded file in memory for explicit `retryCommit()`. It rechecks the
file before each attempt. No receipt is issued while storage is unconfirmed.
After commit, the recipient is saved even if receipt publication fails.
`retryReceipt()` reuses the exact event ID and metadata. The durable outbox retains
the pending control; the protected adapter must preserve the original encrypted
envelope across retries and lost acknowledgements.

The [application recovery layer](DIRECT_FILE_RECOVERY.md) now persists prefixes,
discovers pending receipts, supports source reselection and negotiates explicit
fresh connections after reload. Old version-1 SDP or a previous reconnect's IDs
cannot enter the new connection. The sender re-verifies the complete source and
prefix, sends only missing sequential chunks, and waits for the same original
session's full-file receipt. Complete device loss remains [GAP-06](remediation/GAP-06.md).

Cancellation and decline stop local activity immediately. If their metadata
acknowledgement is lost, `endPending` remains visible in the session snapshot.
Repeating the same action retries its original control ID/text rather than making
a new cancellation or reviving the transfer.

## Local browser journey

`npm run smoke:direct-file-session` exercises the actual controller, framing,
outbox and IndexedDB modules between independent browser contexts. It covers
exact bytes through the full 2 MiB limit, a lost receipt acknowledgement,
storage refusal/retry, empty files, decline and cancellation of an established
connection. It measures the actual send buffer against the 64 KiB ceiling and
asserts no media tracks, microphone/camera use or HTTP writes.
Set `PROXION_DIRECT_FILE_FIREFOX` to a Firefox executable for a Chromium-to-Firefox
run. The case also runs in the required UI group.

The control bridge is a controlled transport double. These results do not stand
in for the pending signed-in Solid DM journey or physical device/NAT acceptance.
The separate protected-DM journey now exercises the actual authenticated route
and durable encrypted-control ownership. The opt-in
[composer prototype](DIRECT_FILE_UI.md) now connects capability advertisement and
offer/history presentation. Its signed-in file-picker journey audits pod writes
and transfers exact bytes without attachment resources on the pod. Accepted
connection resume now has signed-in browser and Firefox transport journeys;
confirmed journal compaction now retires settled metadata while preserving pending
session and cryptographic ownership. Original-sender availability now has an
explicit, separately negotiated report action; recipient serving and alternate
sources remain milestone 3 work.

Final source hashes, test counts and raw-log provenance are recorded in the
[December 2 local session acceptance](acceptance/direct-file-session-2026-12-02.json).
