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
  a fresh keypair so the next lock period does not seal to the suspect key. A
  vault with no `spool` field but leftover items, or a private key that matches
  no bound key, is handled the same way.
- After a full drain with an empty spool the keypair is rotated, so the key
  that sealed past items stops existing. `spool.key.next` makes the rotation
  crash safe: the key whose public half matches the verified vault field wins.
- Vault rekey re-MACs the field under the new DEK after checking the old MAC,
  and drops a field whose MAC does not hold.

## Locked listener

Only when the vault has a `spool` field, `PROXION_LOCKED_SPOOL` is not `0`,
and the unlocked gateway would serve HTTP on that port. TLS is used when
`PROXION_SSL_CERT`/`PROXION_SSL_KEY` are set or the auto TLS files exist.
With auto TLS on and no certificate yet there is no listener, since peers
expect HTTPS there.

Accepted, as `POST` with a JSON body:

| Path | Check while locked (public material only) |
| --- | --- |
| `/relay`, plain DM and `dm_fanout` | Ed25519 relay signature from a `did:key`, freshness |
| `/relay`, envelope-signed durable types (room ops, DM edits, reactions, deletes, pins, timers, contact removal) | full envelope signature and freshness |
| `/relay`, `sealed_dm` | opaque: only shape and size (the sender is sealed to the gateway key) |
| `/invite` | invite signature and expiry |
| `/invite/decline`, `/invite/withdraw` | notice signature and 24 h window |

Everything else, including ephemeral relays (voice, typing, presence, native
media queries, direct control), `/invite/accept` (the acceptor creates the
contact only on our live answer), receipts, discovery, the UI and WebSocket
upgrades, gets the same `503` with `Retry-After: 60` and a fixed body. Senders
already queue and retry on any non-2xx answer. Accepted items get the same
`200 {"status":"received"}` an unlocked gateway gives a blocked or offline
target.

Limits: the unlocked body limits (128 KiB for `/relay`, 64 KiB for `/invite`,
4 KiB for notices), 2000 items, 64 MiB on disk, 30 items per minute
per source address and 600 per minute in all, 32 open connections, 10 s to
send headers and body. A full spool answers `503`, so senders keep the item.

Logging stays in the memory ring and records counts only, never addresses,
sender ids or bodies.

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
   invite handlers) with signature freshness checked against the arrival time,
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
- A remote prober can tell a locked gateway apart from an unlocked one by
  asking for a non-delivery endpoint (`503` versus an answer). It learns that
  the gateway has not been unlocked since it started, not when the device is
  in use, because the gateway stays unlocked when the UI relocks.
- Read receipts and ephemeral events sent while locked are not kept.
