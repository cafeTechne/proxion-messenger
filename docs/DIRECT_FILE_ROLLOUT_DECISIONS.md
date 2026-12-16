# Direct-file default rollout decisions

Baseline: `ba79207`, pushed December 3, 2026. This document records current
decisions; earlier acceptance records remain historical evidence.

## Decision log

| ID | Decision | Reason and consequence |
| --- | --- | --- |
| D01 | Promote browser DMs independently of room/native migration. | The implemented DM custody contract is narrower than room membership and gateway fanout. Supported modes get independent release gates. |
| D02 | Normal static builds default to direct; explicit 1 remains compatible. | A working supported feature must not require an indefinite opt-in. The actual default must be tested, not only a forced prototype build. |
| D03 | Explicit 0 pauses new outgoing file offers. | Rollback must preserve accepted work and must not secretly reinstate new pod payload uploads. Pause is not deletion or a global network kill switch. |
| D04 | Unknown build settings fail before output; unknown browser markers fail closed. | Typos or mixed cached assets must not select a different custody route. Emit one mode marker plus an additive build-info feature manifest. |
| D05 | Separate receive/control support from creation of new outgoing offers. | A paused capable client still needs exact receipts, metadata retry, download, checkpoints and local save. History opt-out and unsupported cryptography still withdraw capability. |
| D06 | Preserve a marked development-only legacy media fixture. | Existing admitted legacy sends and read compatibility need coverage. Test helpers are excluded from builds; no ordinary production setting selects legacy upload. |
| D07 | Keep 2 MiB, exact original-device identity, source quotas and wire versions fixed for inline v1-v3 media. | Inline IndexedDB-backed chat attachments retain their 2 MiB contract (see D16 for separately negotiated v4 disk-to-disk streaming up to 2 TiB). |
| D08 | No automatic fallback to pod attachment storage. | A capability/network/storage failure retains or refuses work explicitly. Ordinary text signaling and old stored-file reads remain independent. |
| D09 | Direct-only file networking stays the default until explicit relay policy exists. | Call TURN settings are not file relay permission. Any approved relay forwards live encrypted packets and is labeled accurately. |
| D10 | Local history is required for current durable file custody. | Do not advertise durable acceptance when bytes and history cannot be retained. Disabled/failed storage must produce a precise recovery action. |
| D11 | Preserve old prepared sends, signed history and cryptographic ownership. | A routing change cannot rewrite admitted work, advance encryption twice or delete pending jobs to reclaim capacity. |
| D12 | Track implementation, local verification, push, CI and deployment separately. | Successful push is not proof of CI/deployment; local browsers do not establish physical iOS, public provider or separate-network support. |
| D13 | Update these records before ending a work session. | Each requirement needs an implementation pointer, evidence and next command so progress is recoverable without conversation history. |
| D14 | Keep implementation on `feature/browser-dm-direct-default` until release acceptance. | Main deploys automatically after successful CI. A feature-branch push preserves reviewable progress without publishing an unfinished default; CI/deployment state remains separate. |
| D15 | Reuse `connectivity.js` as the single ICE/route source of truth; keep direct-only default without third-party relays. | Avoids duplicating STUN/TURN rules, isolates file transfers from `DEFAULT_TURN`, and reports selected-route evidence (`direct`, `relayed`, `unknown`) strictly from generation-fenced `getStats()`. |
| D16 | Add a separately negotiated v4 streaming tier (`direct_file_stream_v: 1`) for files above `DIRECT_FILE_BYTES` up to 2 TiB. | Inline v1-v3 attachments keep D07's 2 MiB IndexedDB contract, while large files stream disk-to-disk (`File.slice` to File System Access, OPFS or native 64-bit sinks) verified per 1-4 MiB block via a SHA-256 Merkle root with O(blockSize) RAM. |
| D17 | Hybrid post-quantum key agreement is X-Wing (ML-KEM-768 + X25519, draft-connolly-cfrg-xwing-kem); signatures move to ML-DSA-65 alongside Ed25519 later. | Recorded traffic must not become readable once large quantum computers exist. X-Wing stays safe if either component holds, has a fixed IETF construction with published vectors, and needs no protocol-specific combiner. Browser: `@noble/post-quantum` 0.8.0 pinned and bundled with provenance (`pq.bundle.js`, `check:authn`). Gateway: ML-KEM from `cryptography` 48+ (OpenSSL 3.5). Both pass the NIST ACVP and IETF vectors in `web/test-vectors/pq-kem.json` and agree with each other in a live test. |

## Mode contract

A new static build emits `proxion-direct-files=1` and
`proxion-room-direct-files=1` for direct, or `0` for paused.
The feature manifest identifies both `browserDmAttachments` and
`browserRoomAttachments` modes and policy versions.
Desktop/gateway mode routes all DM and room files directly too. In browser mode,
absent, malformed or conflicting metadata fails closed to paused.

Paused means no new outgoing original offer, including Forward/Send again.
Previously admitted work, incoming offers, protocol controls and local custody
remain available. Capability describes supported receive/control protocol, not
permission to create an outgoing offer. This distinction avoids stranding existing
negotiations on rollback.

The default mode applies to new supported browser DM and room files, voice notes
and GIFs. Because bytes travel device to device rather than through a pod or
gateway, downloading a direct file needs the sender or a member who already has
a copy to be online. An older peer or unsupported mode gets an explicit
explanation. Previously received pod-backed files remain readable and
downloadable; old unsent draft stores (`proxion-dm-media-v1`,
`proxion-room-media-v1`) are removed on startup.

## Release sequence and authorization

The user authorized committing/pushing the existing work, detailed plan documents
and beginning implementation. The existing 123 local commits were pushed to
`origin/main` at `ba79207`. Plans may be pushed independently. Keep the runtime
default candidate off main until its release acceptance passes, because a
successful main push can trigger Pages deployment after CI. The implementation
branch is `feature/browser-dm-direct-default`; it can be pushed after local
candidate verification to preserve reviewable progress. Do not introduce
another approval requirement for actions already authorized.

Physical/provider/network checks remain explicitly open where unavailable.
Record what was exercised and the actual supported boundary; do not turn a
mobile viewport or local CSS provider into physical-device evidence.

## Change procedure

Append a dated decision with its motivation, alternatives, affected requirement
IDs and tests before changing an established contract. Preserve superseded
decisions with their replacement pointer. Use client dates in acceptance names.
No unresolved design option should silently become an implementation default.

## Implementation decisions, December 3, 2026

The shared pure policy uses the .mjs extension so both the Node build CLI and
browser import the same rules without a package-wide module-format change.
Gateway static serving and offline fixtures must serve that extension with an
executable JavaScript MIME type; service-worker install and runtime caching must
both include it. Actual gateway/offline failures established these dependencies,
which now have live HTTP, worker and browser regression coverage.

The explicit legacy fixture updates its test build-info mode to
`legacy-fixture` and recomputes hashes after the local CSP/client-document
rewrites. It cannot masquerade as the normal production artifact. Its three
callers have a specific purpose; broad new fixtures must justify the old path
rather than globally disabling the new default.

## Implementation decisions, December 4, 2026

Rounds 547 through 550 were retired
after Phases 1-3 completed locally (`proxion-shell-v406`, 4,028 passing unit
tests, static build verifier `web/scripts/verify-web-build.mjs` wired into CI
and Pages workflows, typed schema-v6 repair `outcome` persistence, readiness
gating on DM open, caption-preserving reselection via `dmHistoryRestoreDirectFile`,
and in-place DOM attachment refresh).

Large-file transfers (> 2 MiB, targeting 2 GiB in browsers and up to 2 TiB on
disk-backed sinks) proceed under v4 `stream-*` controls
(`web/direct-file-stream.js`) rather than stretching IndexedDB blob storage.
Direct WebRTC DataChannel remains the default without mandatory relays; optional
frame padding (`padToBytes`) obscures trailing chunk sizes on the direct path.

## Implementation decisions, December 10, 2026

The streaming tier planned in round 553 is complete; its last item (R553-06,
a large real-browser run with a heap measurement) passed in round 577: a 512 MiB
DM stream with a recipient reload resumed the remaining 504 MiB in 7.7 s with a
recipient peak JS heap of 12.4 MiB in Chromium, and the same reload case passes
with a Firefox recipient.

Storage persistence is requested when the first large download starts but never
awaited. Firefox answers `navigator.storage.persist()` only after the user
responds to a prompt, and waiting for it stalled downloads.

Room copy sharing is pull-based. A member's shared copy is revealed only in
answer to a `room-source-query` from a member who may download it; nothing is
broadcast, so neither the room nor its members' pod hosts learn who holds which
file unless someone asks. Sharing is per file, off by default and lasts 30
minutes.

Recovered DM files are recognised from the restored file itself after a reload,
because the file commit (DM history) and the control outbox live in different
databases and cannot share a transaction.

## Implementation decisions, December 10, 2026 (post-quantum)

D17 adopts X-Wing rather than a project-specific combination of ML-KEM and
X25519, so both implementations can be checked byte for byte against the IETF
draft's vectors (three cases) and the ML-KEM component against NIST ACVP
(key generation, encapsulation and ten decapsulation cases, five of them
modified ciphertexts that must hit implicit rejection). WebCrypto has no ML-KEM
in the supported browsers yet, so the browser uses the vendored bundle; the
bundle is rebuilt and compared in CI like the Solid authentication bundle.

Gateway TLS keeps OpenSSL's default groups, which from OpenSSL 3.5 put
X25519MLKEM768 first; current browsers then agree a hybrid TLS key. A gateway
whose Python links an older OpenSSL logs that its key exchange is classical
only. Direct file transfers do not rely on this: they get their own X-Wing
layer above WebRTC DTLS in the next round.

## Post-quantum DM handshake, December 10, 2026

Each browser device now has a static X-Wing key next to its X25519 identity. The
seed lives in IndexedDB encrypted under the device's state key, and the public
key is published as `xwing_pub` in `proxion/identity/x25519-pub.json`. When a pod
DM session starts and the peer has published an X-Wing key, the sender
encapsulates to it and the first root key is derived from the X25519 result and
the X-Wing shared secret together (`kdfRk(0, dh || ss)`). The ciphertext travels
as `kem` on every message until the peer replies, is covered by the envelope
signature when present (signed bytes are unchanged without it), and the
receiver refuses a pod-delivered first message without it from a peer known to
publish an X-Wing key (a sticky record, like the file-channel one).

Limits, stated plainly:

- Only pod-delivered browser DMs use it. Gateway, native and cross-mode DMs and
  per-device fanout keep the classical start until the gateway's Python ratchet
  implements the same handshake; their transports do not carry `kem`.
- Existing sessions stay classical until they restart. The post-quantum ratchet
  step (next round) upgrades running sessions and heals after compromise.
- The X-Wing key is long-term, as the X25519 identity is. Recorded traffic stays
  safe unless ML-KEM is broken or the device key leaks; after a device key leak,
  only later ratchet steps add protection, classically until the post-quantum
  ratchet exists.
- The DM header shows `PQ` and says so in its tooltip only for sessions that
  actually began with the handshake.

## Post-quantum ratchet step, December 10, 2026

Pod DM sessions now take a post-quantum step alongside the X25519 ratchet. Each
side advertises a short-lived X-Wing key (`pq_pub`) until the peer uses it. When
a side starts a new sending chain it encapsulates to the peer's latest key and
derives that root-key step from both the X25519 result and the X-Wing secret;
every message of the chain carries `pq_ct` and the key it used (`pq_ref`). The
receiver mixes the same secret and rotates its key, keeping the previous one for
chains already in flight. The fields are covered by the envelope signature when
present, and an advertised key is only learned from a message whose sender was
authenticated, because ratchet headers are not bound by the message key.

Consequences: classical sessions started before round 580 become post-quantum
after the first full exchange; after a device compromise, the first step taken
with fresh keys again protects later messages against a quantum attacker. A
receiver's first reply chain is derived when the session starts, so the first
step happens one direction change later. Gateway, native and per-device fanout
DMs still do not carry these fields.

## Hybrid signatures, December 12, 2026

Pod DM envelopes now carry an ML-DSA-65 signature (`pq_sig`, context
`proxion-dm-envelope-v1`) next to the Ed25519 one, over the same canonical bytes.
Each device keeps an ML-DSA seed sealed under its state key, like the X-Wing
seed, and publishes the public key as `pq_signer` in its signer document. Once a
signer has published one, every later envelope from it must carry a valid
`pq_sig`; that record is sticky per account, so a suppressed or stale identity
fetch cannot downgrade it. Classical-only signers (older clients) still verify.
The browser (`pq-sign.js` over the pinned bundle) and the gateway
(`cryptography`) both pass the NIST ML-DSA-65 key generation and signature
verification vectors in `web/test-vectors/pq-dsa.json` and verify each other's
signatures.

Not yet covered: room control signatures, device delegation certificates, read
receipts, and gateway-relayed DMs still use Ed25519 only.

## CNSA 2.0 parameter sets, December 14, 2026

The X-Wing and ML-DSA-65 entries above are superseded. Every post-quantum key
agreement now uses MLKEM1024-P384 (draft-irtf-cfrg-concrete-hybrid-kems) and
every post-quantum signature uses ML-DSA-87, so the browser bundle no longer
ships X-Wing, ML-KEM-768 or ML-DSA-65. The wire names `xwing_pub` and
`device_xwing` are kept and carry MLKEM1024-P384 keys. The known-answer vectors
in `web/test-vectors/` now cover ML-KEM-1024 and ML-DSA-87 from the same NIST
ACVP files; see `docs/CRYPTO_INVENTORY.md` for current sizes.

## Browser rooms direct by default, December 16, 2026

Browser files in Solid pod rooms now go device to device by default, matching
browser DMs and desktop rooms. `PROXION_ROOM_DIRECT_FILES` unset or `1` selects
`direct`; `0` keeps the operator kill switch (`paused`) for new outgoing room
offers, and `legacy` is no longer a valid build mode. The room pod-upload send
path and drafts panel are removed, and `proxion-room-media-v1` is deleted once
on startup without prompting. Received pod room files keep rendering and
downloading. Because file bytes are no longer uploaded to pods, a direct file
needs the sender or a member who already has a copy to be online.
