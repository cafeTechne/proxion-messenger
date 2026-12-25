# Receiving while locked: the sealed delivery spool

A gateway with a vault starts locked: it has no data key (DEK), so it cannot
open its database or its identity key. Peers still need to deliver messages,
and a gateway that answered only after unlock would tell every peer when its
owner unlocked it. The spool lets a locked gateway accept deliveries without
being able to read them.

## Keys

- At the first unlock (or the first unlock of an older vault) the gateway makes
  an MLKEM1024-P384 keypair (the same hybrid KEM as sealed relays, `pq_kem.py`).
- The public key goes into `gateway-vault.json` as an optional `spool` field:
  `{"alg": "MLKEM1024-P384", "pub": b64u(1665 bytes), "mac": b64u(48 bytes)}`.
  `mac` is HMAC-SHA-384 under the DEK subkey `spool-pub-mac-v1` over the vault
  id, the algorithm and the key. The parser is strict (exact keys, exact
  lengths, canonical base64url).
- The private key (the 32-byte KEM seed, with its public key) is sealed under
  the DEK in `spool.key` (`data_seal`, label `spool-key`).
- After unlock the gateway checks the MAC before it drains or rotates. A
  mismatch means someone changed the public key on disk. The gateway then
  drains nothing, never re-MACs the suspect key, logs a security event, moves
  the spool and the old private key unopened into `spool.tampered/`, and binds
  a fresh keypair so the next lock period does not seal to the suspect key.
  At most 3 such batches and 128 MiB are kept, the oldest deleted first. The
  launcher prints `PROXION_SPOOL_TAMPERED <count>` (for the desktop app) and
  the owner's web session shows a warning at sign-in. A
  vault with no `spool` field but leftover items, or a private key that matches
  no bound key, is handled the same way.
- After a full drain with an empty spool the keypair is rotated, so the key
  that sealed past items stops existing. `spool.key.next` makes the rotation
  crash safe: the key whose public half matches the verified vault field wins.
- Vault rekey re-MACs the field under the new DEK after checking the old MAC,
  and drops a field whose MAC does not hold.

## Locked listener

Only when the vault has a `spool` field, `PROXION_LOCKED_SPOOL` is not `0`,
and the unlocked gateway would serve HTTP on that port. It binds the HTTP and
WebSocket ports the unlocked gateway will use, with the same TLS certificate
(see below), and keeps them until the unlocked gateway is about to bind, so
the ports are never closed in between.

A prober must not be able to tell a locked gateway from an unlocked one, so
the locked listener runs the unlocked gateway's own HTTP handler
(`locked_front.py`, `LockedGatewayFace`) with no database and no keys:

- The app shell, static files, 404s, CORS answers, security headers, auth and
  origin refusals, rate limits and body limits come from the same code, with
  the same status lines, headers and bodies.
- Requests that need state get what an unlocked gateway gives a caller it does
  not know: an empty room is not found, a profile is the bare shape, a device
  roster is `not_related`, a short invite link is not found.
- The WebSocket port sends the same greeting, answers `ping`, refuses commands
  with `Not registered` and issues the same sign-in challenge. A socket that
  proves its key is closed with `1013 Server at capacity` (an answer a full
  unlocked gateway also gives), since registering it needs the database.
- A few answers need state an unlocked gateway hands to anyone: the discovery
  document, the pod status in the WebSocket greeting, the advertised URLs. The
  unlocked gateway keeps a copy in `public.json` (0600, outside the vault) and
  the locked one serves it. It is kept only by a gateway bound beyond
  loopback (one that requires sign-in); a loopback gateway has no network
  prober and keeps nothing. It also holds every signed inbound key descriptor
  (RELAY_ENVELOPE.md), from which the locked gateway publishes the current and
  next ones by its own clock, and SHA-256 hashes of open invitation
  ids, so the acceptor of our own friend request is asked to retry while a
  made-up id gets the usual "no matching pending invite".
- Per-process values a prober can see (the ephemeral push key, the short
  invite token) are handed from the locked to the unlocked gateway.

Deliveries first go through the unlocked handler, so a malformed or forged one
gets exactly the unlocked answer. The handler is stopped at the first point
where it would act on state (dedup memory, sender binding, fanout, delivery to
a session). What gets that far is checked again with public material only and
sealed into the spool:

| Path | Check while locked (public material only) |
| --- | --- |
| `/relay`, plain DM and `dm_fanout` | Ed25519 relay signature from a `did:key`, freshness |
| `/relay`, envelope-signed durable types (room ops, DM edits, reactions, deletes, pins, timers, contact removal) | full envelope signature and freshness |
| `/relay`, `sealed_dm` | every check before unsealing; the rest waits for unlock (the sender is sealed to the gateway key) |
| `/invite` | invite signature and expiry |
| `/invite/decline`, `/invite/withdraw` | notice signature and 24 h window |
| `/relay`, PXE1 envelope (`docs/RELAY_ENVELOPE.md`) | outer shape only; the box is kept unopened (route kind `pxe1`, body `u8(eph) \|\| box`, admission tag not kept) and opened at drain time with the inbound keys |

A kept delivery gets what an unlocked gateway answers when nobody is online:
`202 {"status":"stored"}` for a DM, `200 {"status":"received"}` for the rest.
Typing, presence and voice signals are dropped with the same `200` an unlocked
gateway gives when nobody can take them. Anything else that passed the checks
but cannot be kept (an HTTPS WebID sender, an ephemeral control message, a
full spool) gets `429` with the unlocked rate limit body, so the sender keeps
it and retries.

A PXE1 envelope is answered by its outer object alone, in both phases: `202`
for a durable one (`eph` 0) that was kept, `200 {"status":"received"}` for an
ephemeral one (dropped while locked), `200 {"status":"duplicate"}` for a box
already taken (both phases remember the SHA-384 of recent boxes), `400` for a
malformed outer object and `429` when full.

Limits: the unlocked body limits (128 KiB for `/relay`, 176 KiB for a PXE1 envelope, 64 KiB for `/invite`,
4 KiB for notices), 2000 items, 64 MiB on disk, 30 items per minute per
source address and 600 per minute in all, on top of the unlocked handler's
own rate limits and timeouts.

Logging stays in the memory ring and records counts only, never addresses,
sender ids or bodies.

## TLS while locked

The locked listener serves TLS before the vault opens, so its private key
cannot be under the DEK. With auto TLS, a vaulted gateway makes a new
self-signed key and certificate at every start, before the locked listener
binds, overwrites the old key and replaces both files. The locked and the
unlocked gateway of that run present the same certificate, so a prober cannot
tell them apart by certificate, and a key copied from the disk stops working
at the next start. The rotation is tied to the start, not to the unlock: a
certificate that changed at unlock would announce the unlock. A prober can
see that the gateway restarted, which it can already see from the port
closing and from the per-process push key.

- Trade-off: a browser that accepted the self-signed certificate asks again
  after each restart. `PROXION_TLS_ROTATE=0` keeps the certificate (and its key
  on disk) across starts.
- A user-supplied `PROXION_SSL_CERT`/`PROXION_SSL_KEY` is used by both phases as
  it is. The locked listener can only use it if the key file is readable
  before unlock, that is, outside the vault; rotating it is up to the owner.
- Nothing pins the gateway certificate. The MCP server trusts
  `tls/cert.pem` as a CA file and reads it at each connection, so it follows
  the rotation. The desktop app talks to its sidecar over loopback without TLS.
- Key exchange is the same in both phases: `make_server_tls_context` keeps
  OpenSSL's default groups, which put X25519MLKEM768 first with OpenSSL 3.5 and
  later. Release builds check that with `--self-test-tls`.

## Item format

One file per item in `spool/`, named by 128 random bits:

```
"PXQ1" || kem_ct (1665) || nonce (12) || AES-256-GCM(key, record || zero pad)
key = HKDF-SHA-384(shared, salt = "PXQ1" || kem_ct, info = "proxion-spool-item-v1")
AAD = "PXQ1" || kem_ct || file size (4 bytes)
record = version, route, item id (16 random bytes), arrival time (ns), body length, body
```

Files are padded to one of three sizes (8 KiB, 40 KiB, 160 KiB), written to a
temporary name, fsynced, renamed and the directory fsynced. Their mtime and
atime are set to 0.

## Drain

After unlock, once the gateway is listening:

1. Verify the spool key MAC, open `spool.key`.
2. Open every item, drop the ones that fail AEAD or arrived more than 2 days
   ago (the sender's retry life), and sort the rest by arrival time.
3. For each item: skip it if its id is already in `relay_seen_ids` as
   `spool:<id>`; otherwise run the normal handler (`_handle_relay_post` and the
   invite handlers; a PXE1 envelope is opened first and its inner object goes to
   the handler of its route) with signature freshness checked against the arrival time,
   record `spool:<id>`, then delete the file. A `5xx` answer stops the drain and
   keeps the rest for the next unlock.

A crash between the handler and the delete re-runs the item at the next
drain. The handlers already dedupe by message id and nonce, and the
`spool:<id>` mark catches the window after it is written, so history does
not get a duplicate.

## What a disk thief still learns

- The number of pending items (file count) and a coarse size class per item.
- Arrival times: the inode change time and the directory mtime cannot be reset
  by an unprivileged process. Only mtime and atime of the item files are
  zeroed. Pre-allocated slot files would hide the count but not the change
  times, at a fixed disk cost, so they are not used.
- That the gateway was locked and listening (the vault `spool` field and the
  `spool/` folder exist).
- On a gateway bound beyond loopback, `public.json`: what the gateway tells any
  caller (its did, display name, pod URL, advertised URLs and keys) and the
  number of open invitations. Without the disk this is learned by asking the
  gateway; with it, it ties the disk to that gateway without the passphrase.
- Deleted spool files may survive on SSDs, copy-on-write file systems and
  snapshots. They stay sealed, and the key that opens them is rotated away
  after each full drain, but the old `spool.key` may survive the same way and
  opens with the DEK.

## Residual risks

- Someone who can write the data dir while it is locked can replace the
  public key. Items received before the next unlock are then readable by them.
  The swap is detected at that unlock and nothing is drained. Most relay bodies
  are end-to-end encrypted, so what such a swap exposes is mainly who sent
  what when, and the content of plaintext relays.
- The same writer can plant items. They still go through the full handler
  checks (signatures, relationships, blocks, dedupe) at drain time, with the
  arrival time they chose bounded to the last 2 days.
- A prober that already holds credentials can tell the phases apart: the
  acceptor of our friend request is asked to retry, a contact's device roster
  request is refused, a room join with a real code is told the code is wrong,
  and a socket that completes the WebSocket sign-in is closed instead of
  registered. A `sealed_dm` whose ciphertext does not open is stored quietly
  in both phases, so junk ciphertext tells a prober nothing. The cost is that
  a sender holding a stale sealing key gets no error; it sees no delivery
  receipt instead.
- The STUN/TURN responder (`PROXION_STUN_PORT`, off by default) only runs
  unlocked, so its UDP port is closed while locked. UPnP mapping is done by
  the unlocked gateway only, so a gateway reachable only through UPnP is not
  reachable while locked once the mapping has lapsed.
- A gateway with no `public.json` yet (bound to loopback, or locked before its
  first unlock as a public gateway) closes the connection on a discovery
  request while locked.
- Timing: kept deliveries are sealed and fsynced, which takes about as long
  as the unlocked gateway's database write, not exactly as long.
- Read receipts and ephemeral events sent while locked are not kept, except a
  read receipt that arrives inside a PXE1 envelope.
