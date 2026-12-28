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

Data at rest on the desktop (vault, SQLCipher, sealed files, locked startup, limits): [AT_REST_DESKTOP.md](AT_REST_DESKTOP.md).

An attacker who seizes a powered-off device or copies the browser profile directory
can read IndexedDB, `localStorage`, OPFS, and Cache Storage directly.

- **App Lock is required (`web/applock.js`, `web/applock-ui.js`).** Every account
  has an App Lock: a passphrase of at least 12 characters, a WebAuthn PRF device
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
- **Require both (`web/applock-vault.js` `addBothSlot`, `web/applock.js`
  `requireBoth`).** An optional mode in Settings, offered once a passphrase and
  at least one device unlock exist. Each `both` slot's key is
  HKDF-SHA-384(Argon2id(passphrase) || PRF output, info
  `proxion-applock-slot:both`), with the slot's kind and id in the AES-GCM AAD
  like the other slots. Turning it on rewraps the same data key into one `both`
  slot per confirmed device unlock and removes the passphrase and `prf` slots,
  so neither factor alone opens the vault; sealed stores and the desktop
  gateway KEK do not change. Turning it on, turning it off, and adding a device
  unlock while it is on each need the passphrase and a device unlock, even when
  unlocked; device unlocks not confirmed during a switch are dropped. While it
  is on, no single-factor slot can be added and the passphrase cannot be
  changed until the mode is turned off. The lock screen asks for the
  passphrase, then the device unlock, shows one error for either being wrong,
  and counts tries against the same backoff. A copy of the vault taken before
  the switch still opens with the factors it had then.
- **Boot and relock (`web/applock-ui.js`).** At startup `requireUnlockAtBoot()`
  locks all stores before authentication, sockets, or databases open, then shows
  the setup screen (no vault yet) or the lock screen (vault present). Neither can
  be dismissed. Auto-lock is off unless the user
  picks a time in Settings; then inactivity or hiding the tab for that long
  zeroes the in-memory data key, clears decrypted message/room caches, and
  re-locks all stores.
- **Data stored before App Lock (`web/main.js` `_sealAppLockLeftovers`).** After
  setup or unlock, and again once the signed-in account is known, each sealed
  store is swept with the open data key: records still stored in plain form are
  sealed, records already sealed are left as they are. Account databases named
  after a WebID are first copied to their tagged name and deleted (below). The
  signed-in account's databases are swept with its scope; every other account's
  databases on the browser, and the ones used without an account, are swept once
  each by name, so their rows are sealed without that account signing in again.
  The sweep marks are HMAC tags that name no account. A store that fails is
  retried at the next unlock.
- **Sealed stores.** DM history and cached native files (`web/dmhistory.js`),
  saved bookmarks (`web/saved.js`), offline send queue (`web/sendqueue.js`),
  the pod write queue of room posts waiting for their pod write
  (`web/podqueue.js`; the message id and queue time stay readable), DM receipts
  (`web/dm-receipts.js`; row key and scope are HMAC tags, the digest, locator
  and commit are sealed, the acknowledged flag and its time stay readable), the
  GIF tray (`web/gifs.js`; keyed by an HMAC tag of the content id), native
  reactions (`web/native-reaction-store.js`), Solid and native room E2E
  keyrings (`web/room-e2e-keys.js`, `web/native-room-keys.js`), Double Ratchet
  state, DM send jobs, and `MLKEM1024-P384`/`ML-DSA-87` seeds (`web/e2e.js`),
  direct-file bytes in IndexedDB (`web/direct-file-db.js`: a source waiting to
  be sent, the received prefix of a transfer and a repair in progress, each
  chunk AES-256-GCM sealed with its digest stored as an HMAC tag), OPFS
  received stream files (`web/direct-file-stream.js`, 64 KiB AES-256-GCM chunks
  with per-file keys sealed in the stream cursor), and localStorage (below).
  While locked these stores refuse to read or write (deleting still works), so
  nothing new is stored plain.
- **Database names (`web/sealed-store.js`).** A database whose rows belong to one
  signed-in account (DM history, saved bookmarks, GIF tray, offline send queue)
  is named `<base>::~<tag>`, where the tag is an HMAC of the WebID under the
  index-tag key, so the browser's database list names no account. Databases from
  before, named `<base>::<WebID>`, are copied to the tagged name and deleted at
  unlock, for every account that was signed in on the browser. The other
  databases have fixed names.
- **Cache Storage.** The service worker (`web/sw.js`) caches only the app shell:
  same-origin static assets fetched by URL. It never stores navigations, gateway
  API or WebSocket traffic, cross-origin (pod) responses or decrypted media, so
  Cache Storage holds nothing to seal. Decrypted media is kept only in the sealed
  stores above or in memory.
- **Seed-held identity keys (`web/seed-keys.js`, `web/e2e.js`).** The X25519 DM key,
  the AES-256 state key and the device's Ed25519 identity are stored as raw seeds
  sealed under the data key and imported as non-extractable `CryptoKey`s after
  unlock. A device whose keys predate this replaces its X25519 and state keys once
  at the first unlock (sessions and post-quantum keys carry over, contacts see one
  key change, `x25519-pub.json` is republished) and shows a one-time notice. In
  the browser build the Ed25519 key only signs (`signer.json` names it), so it is
  replaced the same way; where it is the account (`did:key` on a gateway) or is
  named by a linked-device certificate it is kept.
- **localStorage (`web/sealed-local.js`).** The app reads and writes localStorage
  through one store. Every name outside class (a) below is kept as
  `proxion_sl:<HMAC tag of the name>` with an AES-256-GCM sealed `[name, value]`, so
  neither peer ids nor values are readable. Plain copies from before are sealed
  and removed at the first unlock. While locked, the open tab keeps what it
  already read in memory and seals new writes at the next unlock. The Solid
  sign-in library's session records go through the same store.

  | Class | Names | Why |
  |---|---|---|
  | (a) plain | `proxion_applock_vault` | The wrapped data key; needed to unlock, useless without a passphrase or passkey. |
  | (a) plain | `proxion_applock_idle_ms` | Relock delay, read by the lock itself. A number. |
  | (a) plain | `proxion_applock_swept` | HMAC tags of sealed scopes; they name nothing. |
  | (a) plain | `proxion_theme` | Painted by `theme-boot.js` before any module, so the lock screen matches. |
  | (a) plain | `proxion_locale` | The lock screen is shown in the user's language. |
  | (a) plain | `proxion_i18n_push` | Translated notification strings for the service worker. No user data. |
  | (a) plain | `proxion_mode` | Browser or gateway build; picks the boot path. |
  | (a) sealed by owner | `proxion_sl:*`, `proxion_room_e2e_s:*`, `proxion_nroom_e2e_s:*` | Already sealed, named by HMAC tags. Legacy plain `proxion_room_e2e:*` and `proxion_nroom_e2e:*` are sealed by their stores at unlock. |
  | (a) library | `oidc.*`, `solidClientAuthn:*` | Written by the sign-in library directly: PKCE state of a sign-in in progress (removed on return), a random session id and the app URL. |
  | (a) plain | `proxion_signin:*` | Web app only: the sign-in library's records (provider address, public client id, one-time PKCE values), read before unlock so a reload asks for the passphrase once. No WebID and no tokens. |
  | (b) identity | `proxion_identity_*`, `proxion_delegation_cert`, `proxion_gateway_delegation_cert`, `proxion_account_webid`, `proxion_pod_webid`, `proxion_e2e_legacy_claimed`, `proxion_storage_root_v2`, `proxion_oidc_issuer`, `proxion_css_url`, `proxion_css_default_url`, `proxion_e2e_x25519_*`, `solidClientAuthenticationUser:*`, `issuerConfig:*` | Sealed. |
  | (b) contacts and trust | `proxion_e2e_peer_pub_*`, `proxion_e2e_peer_xwing_*`, `proxion_e2e_peer_pq_*`, `proxion_e2e_verified_*`, `proxion_verified_*`, `proxion_pq_peers_v1`, `proxion_pq_signers_v1`, `proxion_call_capable_peers`, `proxion_dm_plaintext_ok_*`, `proxion_web_blocks`, `proxion_storage_blocks_v1`, `proxion_solid_conversations`, `proxion_hidden_dms`, `proxion_muted_threads`, `proxion_seen_*`, `proxion_name_prompted::*`, `proxion_bridge_actor::*`, joined-room caches | Sealed. |
  | (b) messages and sessions | `proxion_e2e_state_*`, `proxion_e2e_send_job_*`, `proxion_e2e_react_tokens`, `proxion_reauth_draft` (was sessionStorage), `proxion_pending_invite`, `proxion_pending_join`, `proxion_my_address`, `proxion_key_rotation_notice` | Sealed; ratchet state is stored before it is used. |
  | (b) profile | `proxion_display_name`, `proxion_status`, `proxion_status_message` | Sealed. |
  | (b) settings and device state | every other `proxion_*` name (gateway and relay addresses, relay credentials, devices, call and file settings, sync toggles, onboarding and banner flags, push subscription id) and the older `soundEnabled`, `desktopNotifEnabled`, `dmHistoryEnabled`, `notifAskedInContext`, `theme` | Sealed. |

  sessionStorage holds per-tab flags only (`proxion_nat_warned`,
  `proxion_nat_dismissed`, `proxion_open_cert_after_load`, and
  `proxion_key_clone_dismissed`, a key epoch number). The one IndexedDB
  database kept plain on purpose is `proxion-i18n`: the translated notification
  strings the service worker reads, which hold no user data.
- **Limits.** An Ed25519 key that is the account (`did:key` on a gateway) or a
  linked device's certified key, made before seed-held keys, stays a
  non-extractable `CryptoKey` in IndexedDB outside App Lock; replacing it would
  replace the account. Still readable in IndexedDB: the record keys of the E2E
  key database (`proxion-e2e-keys`) end in the WebID, and it records which WebID
  claimed a pre-account identity (the key material itself is sealed). Direct-file
  control records (`proxion-direct-files-v1`: the signed offer and control texts
  with file name, type, size and digest, and scope and archive indexes built from
  the account, device and peer WebIDs) stay plain; only their file bytes are
  sealed. Sealed stores keep message ids, timestamps and sizes readable where
  they index or scan by them, as listed above. Code running in the page (XSS) while unlocked can read the seeds, as it already
  could the post-quantum seeds. An attacker with live memory access while the app
  is unlocked can read the in-memory data key until the app locks or closes.
- **Key backups (`web/key-backup*.js`, [KEY_BACKUP.md](KEY_BACKUP.md)).** A
  browser key backup holds the seed-held classical keys and the post-quantum
  seeds, so code running in the page while unlocked can copy all of them into a
  backup or read them directly; a backup adds no new reach for it. A pod copy is
  encrypted under Argon2id (64 MiB, at least 3 passes) of the recovery code or
  passphrase: a generated code is 137 bits, but a weak passphrase can be guessed
  offline by the pod host or whoever seizes the pod. Someone who coerces the
  user into giving up the code and can read the pod copy gets the identity and
  the pod room history the account key opens, not past DMs (no ratchet state is
  backed up). A backup is opt-in and the pod copy can be deleted. A restore
  publishes a higher key epoch in `x25519-pub.json`; any other browser still
  holding the same keys reads it at start, on returning to the foreground and
  every 15 minutes while visible, shows "Keys were restored on another device",
  and stops writing `x25519-pub.json`, `signer.json` and the pod backup copy. It
  keeps its keys and keeps reading. A device that is offline, closed or seized
  never sees the epoch, so the notice is an alert, not a revocation.
