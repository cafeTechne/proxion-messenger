# Direct file transfer with pod rendezvous

Design of the direct-transfer path: pods hold bounded metadata, devices hold and
send the bytes. Implemented and enabled by default for browser DMs, Solid rooms
and desktop. Because bytes are not uploaded to pods or gateways, downloading a
direct file needs the sender or a member who already has a copy to be online.
Specifications: [protocol](DIRECT_FILE_PROTOCOL.md), [session](DIRECT_FILE_SESSION.md),
[DM adapter](DIRECT_FILE_DM.md), [UI](DIRECT_FILE_UI.md),
[recovery](DIRECT_FILE_RECOVERY.md). Branch state: [handoff](DIRECT_FILE_ROLLOUT_HANDOFF.md).
Physical-device and separate-network checks: [open gaps](OPEN_GAPS.md).

## Outcome and scope

Use Solid pods to exchange small, authenticated file offers, availability and
connection information. Transfer attachment bytes between authorized user devices
over encrypted WebRTC data channels. Cover documents, images, GIFs, recorded voice
notes and derived previews. Encoding a file as JSON, base64 or encrypted content
does not turn its payload into metadata.

Build a separate transfer service with resumable local state. Reuse verified
identity, receipt and connection primitives, keeping `main.js` as composition and
UI wiring. File delivery has an independent lifecycle from voice calls. The
existing text-message storage model is a separate concern.

## Current paths

| Path | Current behavior | Planned role |
| --- | --- | --- |
| `web/room-attachments.js`, `web/room-media.js` | Read/download of older received pod room files; legacy draft store deleted on startup | Legacy read compatibility only; new sends use `room-direct-files.js` |
| `web/dm-attachments.js`, `web/dm-media.js` | Read/download and forward of older received pod DM files; legacy draft store deleted on startup | Legacy read compatibility only; new sends use `direct-files.js` |
| `web/dm-outbox.js` | Prepared DM sends, gateway edit custody, receipts and recovery | Reuse proven ownership and receipt contracts where compatible; gateway file custody is removed |
| `web/voice.js`, `web/webcalls.js`, `web/callsec.js`, `web/connectivity.js` | WebRTC media, verified signaling and ICE configuration | Shared primitives for a separate data-only connection |
| `web/asset-inventory*.js`, `web/asset-cleanup.js` | Review and cleanup of stored room files | Legacy management during and after migration |

The completed storage meter and refusal handling remain useful for messages,
bounded control records and existing files. They do not implement direct delivery.

## Data placement contract

| Data | Location | Constraints |
| --- | --- | --- |
| Transfer ID, version, identities, recipient scope and expiry | Authenticated messages or pod rendezvous records | Bounded schemas, deduplication and expiration |
| Name, size, MIME, digest and file-key capability | Recipient-protected offer metadata | Document visibility; never put plaintext keys in public pod records |
| Connection negotiation and ICE candidates | Recipient-bound signaling | Short lifetime and bounded candidate count |
| Coarse source availability | Small, scoped availability leases | A hint to try a source, not proof of possession or delivery |
| File bytes, encrypted chunks, thumbnails and generated previews | Endpoint storage and the data channel | No pod payload resources in the new protocol |
| Detailed progress, verified chunk map and prepared ciphertext | Local transfer store | Account/device scoped; no per-chunk pod updates |
| Completion receipt | Local journal and bounded control metadata | Exact transfer, recipient and verified file identity |

Give typed control publication and byte transport separate APIs. The pod writer
must not accept arbitrary attachment bodies. Audit decoded control schemas and
network requests: a size limit alone cannot prove that an encrypted or small file
was not hidden inside a metadata envelope.

## Proposed flow

```mermaid
sequenceDiagram
    participant S as Sender device
    participant P as Solid pod rendezvous
    participant R as Recipient device
    S->>S: Retain source and prepare transfer identity
    S->>P: Publish bounded protected offer
    R->>P: Discover and accept offer
    S->>P: Exchange verified connection metadata
    R->>P: Exchange verified connection metadata
    S->>R: Encrypted chunks over WebRTC data channel
    R->>R: Verify and commit bytes and readable history
    R-->>S: Exact durable completion receipt
    S->>S: Apply source-retention policy
```

1. Freeze a transfer identity and retain its source or recoverable local handle
   before advertising it. Bind the offer to the conversation, account, sender
   device and recipients. Keep existing size limits until larger-file streaming
   has separate implementation and evidence.
2. Deliver a versioned offer through the authenticated message route. Acceptance
   follows an explicit action or documented per-contact policy. Receiving an
   offer does not imply accepting an unbounded download or serving it to others.
3. Establish a data-only `RTCPeerConnection` without requesting microphone or
   camera access. Bind its signaling and connection identity to the offer and
   accepted device. Transfers must coexist with calls and screen sharing.
4. Send bounded chunks with sequence identifiers, negotiated message limits and
   flow control using `bufferedAmount` and `bufferedAmountLowThreshold`. Bind
   verified chunks and the final digest to the protected manifest. Reuse reviewed
   encryption primitives with a documented key/nonce design.
5. Save verified progress locally and request only missing ranges after an
   interruption. Resume against the exact same source identity and preserve
   prepared keys/ciphertext and ratchet ownership.
6. Confirm delivery after the recipient verifies the complete file, durably
   commits bytes and readable history, and returns the matching receipt. Pod
   acceptance, an open channel and transport acknowledgements are distinct states.

## Availability without pod file hosting

Use a small source catalog. The sender, followed by recipient devices that
explicitly agree to retain and serve a verified copy, can advertise short-lived
leases. A downloader can try an authorized online source and resume from another
eligible source holding the same exact content.

- Start with the original sender. Add alternative sources after single-source
  custody and authorization pass their tests.
- Keep discovery private to the intended conversation. A content digest is an
  integrity identifier, not permission to fetch a file.
- Track progress and completion per recipient/device in rooms. One completed
  download does not establish delivery to every member.
- Retaining a received file and agreeing to serve it are distinct choices.
  Explain device storage use and removal of the last known source.
- If all devices with the bytes are offline, show **Waiting for a source**.
  If the only source is deleted or lost, show **Source unavailable** and allow
  exact-file reselection or a new transfer.
- Metadata and keys cannot recreate missing bytes. A closed or suspended browser
  must not be presented as an always-online source. An optional always-on
  user-owned device is a later source capability, not an assumed service.

Tie retention and recovery to [GAP-06](OPEN_GAPS.md#gap-06). Keep complete
device-loss recovery open until its separate format and restore design is built.

## Network policy

Prefer a direct ICE candidate pair and inspect the selected route before labeling
a transfer **Direct**. Some networks require a relay to connect peers.

The initial policy is direct-only unless an explicit file-transfer relay policy
is configured. Optional TURN can forward live encrypted packets without providing
durable file hosting. Review its operator, bandwidth and configuration requirements
before enabling it. Label that path **Relayed**. Existing call relay settings are
inputs to review, not automatic permission to change file-transfer policy.

When no allowed route exists, preserve the transfer and explain that it is waiting
for a connection. The new protocol must not fall back to uploading file bytes to
a pod or a content-storing relay.

## References

- [WebRTC data-channel API and flow control](https://www.w3.org/TR/webrtc/#rtcdatachannel)
- [RFC 8831: WebRTC data channels](https://www.rfc-editor.org/rfc/rfc8831.html)
- [RFC 8656: TURN and networks that require a relay](https://www.rfc-editor.org/rfc/rfc8656.html)
- [Current capabilities](CAPABILITIES.md)
- [Completed storage work](POD_STORAGE_PLAN.md)
- [Remaining custody/recovery design](OPEN_GAPS.md#gap-06)
