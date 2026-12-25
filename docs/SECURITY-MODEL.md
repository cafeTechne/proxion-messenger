# Security model: interop and calls

This describes the trust boundaries added by the cross-app interop features (chat
discovery, invitations, notifications) and by calls, the attacker each one assumes, and
the mitigation. It complements `docs/CALLS.md` and `docs/NOTIFICATIONS.md`.

## Principles

- The gateway relays and coordinates; it is not trusted with DM text or call media.
  DM text is end-to-end encrypted once the sender has the peer's key (scope and limits
  in `docs/E2E_ENCRYPTION.md`), and 1:1 call media is DTLS-SRTP encrypted between the
  peers.
- Data written to a pod is protected by that pod's ACLs. Proxion grants the narrowest
  access that makes a feature work and no more.
- Anything read from another pod or another app is untrusted input. It is parsed
  defensively and rendered as text, never as markup.

## The Solid inbox (Linked Data Notifications)

The inbox is public-Append: any agent may drop a notification, and only the owner can
read, list, or delete. That is the LDN norm and it is what lets any Solid app invite you.

- **Flooding.** Because anyone can write, an inbox can be flooded. The client processes
  at most a fixed number of notifications per read (100), so a flood cannot hang the app
  or trigger an unbounded number of fetches. Pruning the inbox is the pod operator's
  lever.
- **Hostile notifications.** Notification JSON is attacker-controlled. The parser reads a
  bounded, non-recursive shape and only surfaces entries that reference a chat container;
  anything else is ignored. Sender WebIDs and titles reach the DOM only as text.
- **Accepting an invite.** Accept only ever runs the access-checked join. A spoofed
  invite to a chat you were never granted simply fails to open. There is no auto-join.

## Closed-app push

When the gateway is publicly reachable, the pod's server calls a gateway webhook on
inbox change; the gateway relays a content-free Web Push.

- **Webhook token.** The token is an HMAC over the WebID keyed by the gateway's VAPID
  key, compared in constant time. A token for one WebID cannot push another, and a
  missing or altered token pushes nothing.
- **Open endpoint.** The webhook path is reachable by anyone, but without a valid token
  it does nothing, the request body is never parsed or trusted, and the push it can
  cause carries only a type, no sender or content. Pushes to one WebID are rate-limited,
  so a flood collapses to one notification.

## Behind-NAT poll

When the gateway is not reachable, it can instead poll a user's inbox over an outbound
connection and push on change. This needs the user to grant the gateway's WebID read
access to their inbox.

- **Delegation scope.** The grant is read-only and inbox-scoped. Owner control and the
  public-Append rule are preserved; the gateway never receives write or broader read.
- **No SSRF.** The gateway only fetches an inbox that is same-origin as the WebID, so a
  profile cannot point the gateway's authenticated fetch at an internal or attacker host.
- **Bounded state.** The gateway tracks only an inbox's current notifications, not every
  one ever seen, so long-running memory stays bounded. The first poll seeds silently, so
  pre-existing invitations do not fire a spurious push.

## Calls

1:1 call media is DTLS-SRTP encrypted end to end; the gateway relays only signaling and a
TURN relay sees only ciphertext. See `docs/CALLS.md` for the full description.

- **Built-in TURN relay visibility.** When `PROXION_TURN_ENABLED=1` is set on the
  gateway, the built-in first-party TURN relay sees both peers' IP addresses, packet
  timing, and packet sizes while forwarding allocations; it never sees call media
  plaintext (which remains DTLS-SRTP encrypted end to end). It refuses loopback,
  private, link-local, and its own gateway IPs by default, and enforces per-allocation
  and global rate limits.

- **Media authentication.** Each peer signs its DTLS fingerprint with its Ed25519
  identity key, bound to the role, and the other peer verifies it against every
  fingerprint in the SDP it received (a swapped or split fingerprint fails to verify).
  A signature from a linked device or a gateway-certified browser is accepted when its
  device cert chains to the contact's account identity.
- **Enforcement.** The call is **refused** when the signature is bound to the contact but
  the fingerprint does not match, when an offered device cert does not chain to the
  contact, or when a contact already known to sign calls sends a call with no binding
  proof (a downgrade). A peer whose identity is unknown, or the first call from a
  contact not yet known to sign calls, connects as Unverified: that first call is
  trust-on-first-use. A verified call marks the contact as call-signing, so later
  unsigned calls from them are refused. The logic is `classifyPeerSdp` in
  `web/callsec.js`, applied in `web/voice.js`.
- **Scope.** This covers 1:1 and group calls (each group peer is checked and refused on
  its own), including cross-gateway calls (the answer and ICE candidates route by WebID,
  gated on a stored relationship).
- **Capture.** Camera and screen capture require an explicit action and the browser's
  permission prompt. A self-view and an on-air indicator show what is being sent.
  Nothing is recorded.

## Seized devices and at-rest encryption

An attacker who seizes a powered-off device or copies the browser profile directory
can read IndexedDB, `localStorage`, OPFS, and Cache Storage directly.

- **App Lock is required (`web/applock.js`, `web/applock-ui.js`).** Every account
  has an App Lock: a passphrase of at least 8 characters, a WebAuthn PRF device
  unlock (passkey), or both. A new device sets it up on its first start, before
  the web client creates its identity keys. An existing profile without one is
  shown the same setup screen at its next start and cannot be used until it is
  set. No setting turns App Lock off, and the last unlock method cannot be
  removed. There is no reset or recovery for it: losing every unlock method
  means erasing local data on this device and starting a new account.
- **Key hierarchy (`web/applock-vault.js`, `web/applock.js`).** Setting up App Lock
  generates a random 256-bit data key held only in memory while unlocked. On disk,
  the data key is stored wrapped inside `proxion_applock_vault` by an Argon2id
  passphrase slot (`64 MiB`, `t = 3`, `p = 1`) and WebAuthn PRF device unlock
  slots. From the raw data key, HKDF-SHA-384 derives separate keys for
  AES-256-GCM record encryption and HMAC-SHA-384 index tags.
- **Boot and relock (`web/applock-ui.js`).** At startup `requireUnlockAtBoot()`
  locks all stores before authentication, sockets, or databases open, then shows
  the setup screen (no vault yet) or the lock screen (vault present). Neither can
  be dismissed. Inactivity or hiding the tab past the configured idle timeout
  zeroes the in-memory data key, clears decrypted message/room caches, and
  re-locks all stores.
- **Data stored before App Lock (`web/main.js` `_sealAppLockLeftovers`).** After
  setup or unlock, and again once the signed-in account is known, each sealed
  store is swept with the open data key: records still stored in plain form are
  sealed, records already sealed are left as they are. Account-scoped databases
  are swept once per account, and the sweep marks are HMAC tags that name no
  account. A store that fails is retried at the next unlock.
- **Sealed stores.** DM history and cached native files (`web/dmhistory.js`),
  saved bookmarks (`web/saved.js`), offline send queue (`web/sendqueue.js`),
  native reactions (`web/native-reaction-store.js`), Solid and native room E2E
  keyrings (`web/room-e2e-keys.js`, `web/native-room-keys.js`), Double Ratchet
  state, DM send jobs, and `MLKEM1024-P384`/`ML-DSA-87` seeds (`web/e2e.js`), and OPFS
  received stream files (`web/direct-file-stream.js`, 64 KiB AES-256-GCM chunks
  with per-file keys sealed in the stream cursor).
- **Limits.** Non-extractable WebCrypto `CryptoKey` objects (`x25519Priv`,
  `stateKey`, `_identityPrivKey`) cannot be exported or wrapped by JavaScript and
  remain in IndexedDB. An attacker with live memory access while the app is
  unlocked can read the in-memory data key until the app locks or closes.
