# Browser key backup (format v2)

A key backup lets the browser build restore its account keys after the
device's browser storage is lost or cleared. It is one encrypted file, opened
with a generated recovery code or a passphrase the user chooses. The user
decides where copies go: their own pod, a downloaded file, or both. Nothing is
created automatically.

Code: `web/key-backup.js` (format, parser, encrypt and decrypt; no DOM, network
or storage) and `web/key-backup.test.js`. Argon2id comes from `web/argon2-wasm.js`
(the same WebAssembly build App Lock uses, with its JS fallback), passed in by
the caller.

Status: the format, the pod copy, and the browser settings to create, save,
download, delete, restore a backup and change the code of the pod copy exist
(`web/key-backup-ui.js` and `web/key-backup-restore.js`; Settings, Backup and
recovery). Restore is also offered at sign-in. A device that sees its keys
published with a higher epoch shows that they were restored or replaced on
another device and stops publishing them (see
[Restored on another device](#restored-on-another-device)). **Replace my keys**
makes new keys for the browser (see [Replacing keys](#replacing-keys)).

The desktop gateway writes the same v2 format with a `desktop-agent` section
(see [Desktop gateway](#desktop-gateway)); its older ProxionBackup v1
(`persist.py`) stays the default of `/backup` and is a separate format that v2
does not read or write.

`proxion_messenger_core/key_backup_v2.py` is the Python implementation of the
format. Shared fixtures in `proxion-messenger-core/tests/fixtures/key-backup-v2/`
(made by `web/scripts/gen-key-backup-fixtures.mjs`, plus one made by the Python
side) are opened by both `web/key-backup.test.js` and
`tests/test_key_backup_v2.py`, so a file written by either opens on the other
and both refuse the same broken files.

## Envelope

The file is one JSON object with exactly these four members:

```json
{"@type":"ProxionKeyBackup","v":2,"hdr":"<b64u(H)>","ct":"<b64u(C)>"}
```

- `hdr` is the base64url encoding of the header bytes `H`.
- `ct` is the base64url encoding of the AES-256-GCM ciphertext `C` with its
  16-byte tag appended.
- base64url is unpadded and canonical: padding, `+` or `/`, impossible lengths
  and nonzero unused trailing bits are refused.
- Any other member, a missing member or a wrong type makes the file unreadable.
- The envelope string is at most about 1.4 MB (the largest bucket below, plus
  the header).

## Header

`H` is UTF-8 JSON in exactly this form and key order, with no whitespace:

```json
{"v":2,"kdf":{"alg":"argon2id","m":65536,"t":3,"p":1,"salt":"<b64u 16 bytes>"},"aead":"A256GCM","iv":"<b64u 12 bytes>","secret":"code"}
```

| Field | Meaning | Accepted values |
| --- | --- | --- |
| `v` | header version | `2` |
| `kdf.alg` | password hash | `"argon2id"` (version 0x13) |
| `kdf.m` | Argon2id memory in KiB | integer, 65536 (64 MiB) to 1048576 (1 GiB) |
| `kdf.t` | Argon2id passes | integer, 3 to 16 for codes, 4 to 16 for passphrases |
| `kdf.p` | Argon2id lanes | `1` |
| `kdf.salt` | Argon2id and HKDF salt | 16 random bytes |
| `aead` | cipher | `"A256GCM"` |
| `iv` | AES-GCM nonce | 12 random bytes, new for every encryption |
| `secret` | what opens it | `"code"` or `"passphrase"` |

The header holds no WebID, pod address, names or times. The parser re-serialises
what it read and requires the same bytes, so reordered keys, whitespace and
duplicate keys are refused. Headers over 512 bytes are refused.

Parameters below the minimums are refused before Argon2id runs. A copy of the
file edited to cheaper settings therefore does not open; it cannot be made
cheaper to try codes against, because the header is also authenticated (next
section). Upper bounds keep a hostile file from asking a phone for gigabytes of
memory or minutes of work.

## Keys and encryption

```
pass  = UTF-8(NFKC(secret))            code: the 28 symbols without separators
ikm   = Argon2id(pass, salt, m, t, p=1, 32 bytes)
key   = HKDF-SHA-384(ikm, salt, info = "proxion-key-backup-v2", 32 bytes)
C     = AES-256-GCM(key, iv, plaintext, additional data = H)
```

- The additional data is the exact header bytes, so any change to the header
  (parameters, salt, nonce, secret kind) makes decryption fail.
- The AES key is imported into WebCrypto as non-extractable. The Argon2id output,
  the HKDF output and the passphrase bytes are overwritten after use.
- Defaults: codes use m = 64 MiB, t = 3. Passphrases use m = 64 MiB, t = 4, and
  callers may raise m where the device has the memory.
- The derived key can be kept (sealed by App Lock) to re-encrypt an updated
  backup without asking for the secret again. Each re-encryption uses a new
  nonce under the same salt and key.

## Recovery codes

- 28 symbols from `23456789ABCDEFGHJKMNPQRSTVWXYZ` (digits and capitals without
  0, 1, I, L, O and U), shown as 7 groups of 4: `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`.
- 28 x log2(30) = 137.4 bits, generated with `crypto.getRandomValues` and
  rejection sampling (bytes 240 and above are discarded), so every symbol is
  equally likely.
- Typed input is NFKC-normalised, upper-cased, and spaces, hyphens, dashes,
  dots and underscores are removed. Lower case, full-width forms and pasted
  codes with other separators give the same 28 symbols. Anything else (wrong
  length, a lookalike such as `O` or `1`) is not a code.

Passphrases are NFKC-normalised and otherwise used as typed (no trimming, no
case folding), at most 1024 characters.

## Plaintext

The decrypted bytes are UTF-8 JSON:

```json
{"v":2,"sections":[{"type":"browser-account", ...}],"pad":"000...0"}
```

- `pad` is a run of `0` characters that brings the plaintext to exactly one
  bucket size: 16 KiB, 64 KiB, 256 KiB or 1 MiB, the smallest that fits. The
  ciphertext length shows only the bucket. A ciphertext whose length is not a
  bucket plus 16 is refused without decrypting.
- `sections` holds 1 to 16 objects, each with a string `type`. Exactly one is
  an account section: `browser-account`, or `desktop-agent` for a gateway
  backup. At most one is `browser-retired-xwing` (below). Sections of other
  types are kept as they are, for later versions.

`browser-account` has exactly these members (`peers` optional):

| Member | Content |
| --- | --- |
| `webId` | the account's WebID (http or https URL) |
| `podRoot` | the pod root URL |
| `epoch` | key epoch, integer from 0; see restore rules |
| `keys` | `ed25519_seed`, `x25519_priv`, `xwing_seed`, `mldsa87_seed`: 32 bytes each, base64url |
| `pubs` | `ed25519` (32), `x25519` (32), `xwing` (MLKEM1024-P384, 1665), `mldsa87` (2592) bytes, base64url |
| `peers` | optional map from peer id to `{x25519, xwing?, verified}`, at most 2000 entries |

`peers` (contacts and verification marks) is off by default. Verification marks
record that two people compared keys, which usually means they met, so the user
has to choose to include them.

`browser-retired-xwing` has exactly these members:

| Member | Content |
| --- | --- |
| `type` | `"browser-retired-xwing"` |
| `seeds` | 1 to 8 X-Wing seeds the account used before its keys were replaced or restored, newest first: 32 bytes each, base64url |

A browser writes it only when it keeps such seeds (see
[Replacing keys](#replacing-keys)), so room key files wrapped to them still
open after a restore. It is a section of its own, not a member of
`browser-account`, so a reader that predates it keeps it as it is and still
restores the account. Both readers refuse a malformed one (no seeds, more than
8, a seed that is not 32 bytes of canonical base64url, another member, or two
such sections) with the uniform error.

## Desktop gateway

`GET /backup?format=v2` exports the gateway's keys as a v2 file
(`proxion-key-backup.json`). It has the same access checks, rate limit and
daily budget as the v1 export. The secret is required and is sent as the v1
passphrase is (`X-Proxion-Passphrase` header, or the `passphrase` query
parameter): `secret=passphrase` (the default, t = 4) or `secret=code` (the
value must be a recovery code, t = 3). There is no unencrypted v2 export and no
`recipient_key` mode for v2. Without `format`, `/backup` still writes v1.

`POST /restore` takes a v2 file as well as a v1 kit, with the passphrase or
code in the same header. Every failure to open it answers 400 with the one
`KeyBackupError` message.

The `desktop-agent` section has exactly these members:

| Member | Content |
| --- | --- |
| `keys` | `ed25519_seed` (identity) and `x25519_store` (store key): 32 bytes each, base64url |
| `pubs` | `ed25519` (32), `x25519_store` (32), `mldsa87` (2592), `pq_seal` (MLKEM1024-P384, 1665) bytes, base64url |

The gateway's X25519 seal key, its ML-DSA-87 identity key and its
MLKEM1024-P384 seal key are derived from the Ed25519 seed, so the seed restores
them; `mldsa87` and `pq_seal` are their public keys, which restore recomputes
and compares (a mismatch is the uniform error). The daily inbound KEM keys are
left out, like ratchet state: they rotate, and a restored gateway makes new
ones. The section holds no WebID, pod address or names.

The browser module does not read `desktop-agent` yet and refuses such a file
with its uniform error; a gateway backup is for a gateway.

## What is in a backup and what is not

Included: the account identity and key-agreement seeds above, their public keys
for checking, the X-Wing seeds the account replaced (when there are any), and
optionally peer keys and verification marks.

Left out, on purpose:

- **Ratchet state.** It would let anyone holding the backup and its code read
  past DMs, undoing forward secrecy. It is also always stale: resuming old
  chains would reuse message keys. After a restore every DM session starts with
  a fresh X-Wing handshake to the same identity, which peers do not see as a key
  change.
- **Solid room keyrings.** Room key files in the pod are wrapped to the account
  X-Wing key, so restoring `xwing_seed` (and the retired seeds, for files
  wrapped before a replace) opens them again from the pod.
- **Native room epoch keys, DM history and prepared media.** History that lives
  only on the lost device is gone. What can come back: pod room messages,
  pod-archived DMs if that option was on, and a downloaded transcript.

## Pod copy

The pod copy is stored at `{podRoot}proxion/recovery/key-backup.json`
(`web/key-backup-pod.js`). Before the file is first written, the app creates
`proxion/recovery/` and writes its access control, so the file is owner-only
from the moment it exists:

- WAC: one authorization for the owner's WebID (read, write, control) on the
  container and, through `acl:default`, everything in it. No public or
  authenticated-agent grant. The nearest ACL replaces inherited ones, so a
  broader grant on `proxion/` does not reach the file.
- ACP: grants add up down the tree, so the access control resource allows the
  owner and also denies every mode to any agent that is not the owner, on the
  container and its members. A deny overrides inherited allows.

`web/key-backup-pod.integration.test.js` checks both models against a local
Community Solid Server: anonymous requests get 401 and a second WebID gets 403
for the file, its container and its access control, also when `proxion/` grants
public read to its members.

The first write uses `If-None-Match: *` and later ones `If-Match`, so two
devices do not overwrite each other; a 412 is reported as a conflict and the
caller re-reads. Background re-encryption is debounced (2 s), retries once
after re-reading on a conflict, and only updates an existing pod copy: it
never recreates one that was deleted. Changing the code re-encrypts the pod
copy under a new code or passphrase (new salt and key, `If-Match` on the etag
just read, one retry after re-reading on a conflict); the old code no longer
opens the pod copy. Downloaded files keep opening with the code they were made
with until the keys inside them are replaced. Deleting the backup deletes the
pod copy and forgets the kept derived key.

## In the browser app

Settings, Backup and recovery, Key backup (`web/key-backup-ui.js`; the desktop
app keeps its own recovery kit and does not show this):

- **Create key backup** shows a new recovery code once. Saving is enabled after
  the user ticks that they wrote it down. A passphrase can be chosen instead;
  the dialog then states that a weak passphrase on a pod copy can be guessed
  offline by whoever holds the pod.
- **Include contacts and verification marks** is off each time the dialog
  opens.
- **Save to my pod** and **Download file** can both be used for one backup:
  Argon2id runs once and both get the same file. If the pod already has a
  copy, the user is asked before it is replaced.
- After a save to the pod, the derived key, the KDF settings, the peers choice
  and a SHA-256 of the backed-up section are kept in App Lock sealed storage
  (`proxion_key_backup_key`, per account). At sign-in, when a peer key changes
  and when a contact is verified, the app compares that hash with the current
  keys and re-encrypts the pod copy only when they differ. Nothing is kept when
  the backup was only downloaded.
- **Change code** is for an existing pod copy (without one it says so and opens
  nothing). It opens the create dialog with a new code, or a passphrase, and
  the contacts choice of this browser's last save; there is no download from
  it. The dialog says that the old code no longer opens the pod copy and that
  downloaded files keep their own code. Saving replaces the pod copy with
  `If-Match` and keeps the new derived key in place of the old one.
- **Delete pod copy** asks first, deletes the file and forgets the kept key.
- **Replace my keys**: see [Replacing keys](#replacing-keys).
- `epoch` is the key epoch this browser holds: 0 until a restore or a replace.

Restore (`web/key-backup-restore.js`):

- **At sign-in.** Before any key is made, a browser that holds no keys for the
  signed-in account checks for a pod copy. If there is one, it offers
  **Restore from key backup** and **Restore from a file** next to **Start
  fresh**. Escape does not choose. Without a pod copy nothing is shown and new
  keys are made as before.
- **In Settings.** **Restore keys** offers the pod copy (when there is one) and
  a file. It always asks before replacing this browser's keys, and the page
  reloads after the restore.
- The dialog asks for a recovery code or a passphrase, whichever the file's
  header names. A file that is not a key backup, a wrong secret and another
  account's backup each get their own plain message (the last only after the
  backup has opened, rule 3).
- If the account publishes other keys than the backup holds, the dialog says
  the backup is probably older and that contacts would see a key change. The
  user restores anyway or cancels.
- After a restore, each contact gets a new session with the next message the
  user sends. Messages a contact sent to the old session before that cannot be
  read in the restored browser; each shows once in the thread as "Could not
  decrypt this message on this device." and stays in the inbox, where a device
  that still holds the old session can read it.

## Restore rules

1. The user signs in to their pod. If no keys exist locally and a pod copy
   exists, Restore is offered next to Start fresh. A downloaded file can be
   imported the same way.
2. The backup is opened with the code or passphrase. Every failure to open it
   (unparseable file, refused parameters, wrong secret, edited header, changed
   or truncated ciphertext, malformed plaintext) gives one error,
   `KeyBackupError`, with one message. The error does not say which check
   failed.
3. The `browser-account` section's `webId` must equal the signed-in WebID.
   Otherwise restore stops with `KeyBackupAccountMismatchError`. This error is
   only reachable after a successful decryption with the right secret, so it
   tells a guesser nothing.
4. Public keys are recomputed from the seeds and compared with `pubs` (a
   mismatch is the uniform `KeyBackupError`) and with the published
   `proxion/identity/x25519-pub.json`. If the published X25519 or X-Wing key
   differs from the backup's, the backup is older than the keys currently
   published: the user is told and chooses.
5. The Ed25519 seed, the X25519 key and the post-quantum seeds are stored
   sealed under App Lock, CryptoKeys are imported as non-extractable, and a
   fresh state key is made. This account's ratchet sessions and queued DM sends
   in the browser are dropped, old state blobs in the pod no longer decrypt and
   are ignored, and a kept backup key is forgotten. The backup's retired X-Wing
   seeds are kept with the X-Wing seed the browser used last (at most 8 in all,
   sealed the same way). Peers in the backup are cached again with their
   verification marks; a peer whose key the browser already knows as a
   different one keeps that key.
6. The restoring device publishes `epoch` = max(published epoch, backup epoch)
   + 1 in `x25519-pub.json`. A device that sees a higher epoch than it holds
   shows "Keys were restored on another device" (its own key is published) or
   "Your keys were replaced on another device" (another key is) and stops
   publishing, so it does not take the document back. This keeps one
   publishing copy of the identity, and it alerts the owner if someone else
   restored their backup. A browser that makes its first keys while the
   document holds another key at a higher epoch takes that epoch, so it is not
   counted as behind.
7. Contacts keep their sessions until the restored device writes. Its first
   message starts a new session (an X-Wing handshake to the same identity, so
   no key change and no lost verification mark). A contact's established
   session is replaced by such a start only if the envelope is signed by the
   sender's published signer and the sender's `x25519-pub.json`, read at that
   moment, names the same key with a higher epoch than the session started
   under. A replayed older start therefore cannot take a session over.

## Restored on another device

`web/key-clone-notice.js`, `web/e2e.js` (`keyEpochStatus`, `refreshKeyEpochStatus`,
`mayPublishKeys`).

- **Detection.** The browser compares the published `x25519-pub.json` with its
  own keys. A higher `epoch` than this browser holds means another device now
  publishes for the account: with the same X25519 key the keys were restored
  there (`keyEpochStatus().ahead`), with another key they were replaced there
  (`ahead` and `replaced`). Another key at the same or a lower epoch (a fresh
  start elsewhere without a restore) changes nothing here.
- **When it is read.** At start (the read before publishing), when the app
  comes back to the foreground (focus or visibility, at most once per 30 s), and
  every 15 minutes while the page is visible. Each read is one `GET` with
  `cache: no-store` and writes nothing. A failed read keeps what was known; a
  missing document clears it.
- **What stops.** While the published epoch is ahead the browser does not write
  `x25519-pub.json` or `signer.json` (every path asks `mayPublishKeys` first and
  waits for keys that are still loading), and it does not re-encrypt the pod
  backup copy. A backup the user saves by hand is still allowed.
- **What goes on.** The browser keeps its keys and keeps reading: pod rooms open
  and DMs on its old sessions still decrypt until each contact moves to the
  restored device's new session (rule 7); a DM it reads is removed from the
  inbox as on any device. Nothing is wiped automatically. If
  the restore was someone else, the owner still has working keys on this
  device to act with.
- **The notice.** A banner, not a dialog: "Keys were restored on another
  device." and one line on what that means (this browser stopped publishing; if
  the user did not restore them, someone has the backup and its code: delete the
  pod copy, then replace the keys or restore again). For replaced keys it reads
  "Your keys were replaced on another device." (if the user did not do that,
  someone else can write to the pod: change the pod password, then replace the
  keys here). **Replace my keys** starts that flow from the banner, and **Key
  backup settings** opens Settings, Backup and recovery. Closing it hides it for this browser
  session; only the dismissed epoch is kept in `sessionStorage`, so a later
  restore or replace at a higher epoch shows it again.
- **Restoring here again** publishes an epoch above the other device's, which
  then sees the notice in turn.

## Replacing keys

`web/key-replace.js`, `newAccountKeys` and `importRecoveredKeys` in `web/e2e.js`.
Settings, Backup and recovery, Key backup, **Replace my keys** (also on the
notice above). For a browser whose keys, or a backup and its code, may be in
someone else's hands.

- **Confirmation.** One dialog, with a check the user has to tick: this browser
  makes new keys and publishes them; contacts see a key change and the
  verification marks they have for the user are cleared; key backups made
  before no longer match; messages sent to the old keys that this browser has
  not read cannot be read; a device that still has the old keys stops
  publishing them.
- **Keys.** New random seeds for Ed25519, X25519, X-Wing and ML-DSA-87, stored
  as at first run: the Ed25519 seed sealed in the identity store
  (`storeIdentitySeed`), the X25519 key with a fresh state key and the
  post-quantum seeds sealed under App Lock in one IndexedDB transaction. The
  browser's own contacts and their verification marks stay.
- **Epoch.** The published `x25519-pub.json` is read first (a pod that cannot
  be read stops the replace); the new keys get `epoch` = max(published, local)
  + 1. Any other device with the old keys, including one that restored a stolen
  backup, then sees another key at a higher epoch and stops publishing.
- **Sessions.** This account's ratchet sessions and queued DM sends are dropped
  and a kept backup key is forgotten (its code may be the one that leaked), so
  the pod copy is never re-encrypted under it. The page reloads; the new keys
  are then published in `x25519-pub.json` and `signer.json`.
- **After the reload.** If the pod still has a key backup, the app asks whether
  to delete it (it holds the old keys), then whether to make a key backup of the
  new keys. Both can be declined. Nothing else is shown about it later.
- **Rooms.** Room key files in the pod are wrapped to the X-Wing key they were
  made for. The replaced X-Wing seed is kept, sealed like the current one (at
  most 8 earlier seeds), only to open those wraps (`openRoomKeyWrap`). Before
  the new keys are stored, the key files of the user's own rooms are read and
  verified against the signer still published, and their URL, ETag, SHA-256
  and signer are listed (sealed under App Lock). Right after the new keys are
  stored, exactly those files are signed again with the new signer
  (`If-Match`), so members can verify them against the new `signer.json`. If
  a file cannot be read before the replace, nothing is replaced and the app
  says so. If the pod does not take a file afterwards, it stays listed and is
  signed again at a later start, but only while its bytes and ETag are the
  ones listed. The replaced signer is never trusted for anything else: a key
  file signed by it that was not listed, or that changed, is rejected and not
  signed again, so a key file planted with a stolen backup's signer is
  refused. A key backup made after a replace carries the kept X-Wing seeds in
  its `browser-retired-xwing` section, so restored elsewhere it still opens
  room keys wrapped to the keys from before.
- **Room descriptors.** `room.json` is signed with the owner's Ed25519 key
  (`px:signer`, `px:sig`), but only a gateway checks that signature, when the
  owner asks it to rehost the room, and it requires the signer to be the
  requester. Browser members never verify it, so nothing they read breaks after
  a replace, and the next descriptor the owner writes is signed with the new
  key. "Replace my keys" exists only in the browser build, which does not
  rehost rooms on a gateway, so descriptors are not listed for re-signing.
- **Room messages, deletes, edits and reactions.** Each is signed with the
  author's Ed25519 key in the room's day files (`YYYY/MM/DD/chat.ttl`): a
  message's `sec:proofValue`, a delete tombstone's `px:deleteProof`, and a
  signed change (`px:changePayload`: edit, delete, reaction, poll vote), each
  checked against the signer the author publishes now. Before the new keys
  are stored, the day files of every room the user is in (their own and the
  ones they joined) are read newest first, and the user's entries that verify
  for the signer still published are listed: day file URL, signer, and the
  SHA-256 of each entry's signed fields and proof (sealed under App Lock,
  `web/room-resign.js`). Right after the new keys are stored, exactly those
  entries are signed again with the new signer. Day files are shared and
  members hold only Append, so nothing is rewritten: each entry gets one more
  statement with the same signed fields under the new signer (a
  `px:resignProof` next to the message's `sec:proofValue`, a second
  `px:deleteProof`, or a second `px:changePayload` on the same change), one
  PATCH per day file with `If-Match` on the version just read, so a deleted
  message stays deleted for every member, edits and reactions stay, and the
  user's messages keep the verified mark. A lost `If-Match` race is read and
  tried again; what the pod does not take stays listed and is tried at a later
  start. Readers try the proofs of a node as described in
  [POD_DATA_MODEL.md](POD_DATA_MODEL.md) ("Planted proofs"), so values other
  members append cannot hide a genuine one. An entry signed by the
  replaced signer that was not listed, or whose bytes changed since, is not
  signed again and not accepted, so an entry planted with a stolen backup's
  signer after the replace started is refused. Until a listed entry is signed
  again, this browser reads it as before. The work is bounded (200 rooms, 400
  days per room, 1500 day files, 48 MiB and 4000 entries in all; four reads
  at a time); entries past a bound keep their old proof. If the user's own pod
  cannot be read, nothing is replaced and the app says so; a joined room whose
  pod cannot be read is skipped. The replace shows "Making new keys…" while
  this runs.
- **Room file offers.** An offer names the sending device (its signer
  did:key) inside the signed offer, and a transfer is a live connection to
  that device or to a member holding the file. An offer from before a replace
  names a device that no longer exists, and changing it would make a new
  offer, not a new proof of the old one, so these offers are not signed again:
  the message itself keeps its verified mark, but the file cannot be
  downloaded and has to be shared again (offers last at most seven days).
- **Room pins.** The pins of the user's own rooms (`pins.json`, one file
  signed by the owner) are listed and signed again like room key files: URL,
  ETag, SHA-256 of the exact bytes and signer, then `PUT` with `If-Match` while
  the file is byte for byte the listed one. Pins of a joined room belong to its
  owner and are not touched.
- **Not signed again.** Reactions written by older versions as
  `schema:LikeAction` mirrors, which the app no longer reads.
- **Call signals.** A call-inbox drop sealed to the replaced X-Wing key (a
  contact who had not yet read the new keys) is opened with the kept seeds too
  (`openSealedDrop`).
- **Contacts.** A contact who reads the new `x25519-pub.json` caches the new key
  (`cachePeerPub`): the verification mark for the old key is cleared and the
  app says that the contact has new keys. Before a DM the contact's browser
  reads the key document again without the cache when its last such read is
  more than 10 minutes old, or when a DM drop to that contact failed
  (`refreshPeerKeyIfStale`, `markPeerKeyStale`; no polling in the background).
  The desktop app does the same for a browser-build contact, reading through
  its gateway's pod bridge (`crossmode.js` `refreshPeerPub`).
  A session records the key it was made with (`peerKey`), and a send to a
  contact whose cached key is now another starts a new session to the new key,
  with the X-Wing handshake as at any start. Sealed edits and reactions, which
  cannot carry the handshake, wait for the next message to start it. A pod that
  cannot be read leaves the cached key in use and does not hold up the send. A signed first message from the new
  keys replaces the contact's session only when the contact's `freshPeerKeyEpoch`
  read gives a higher epoch than the session started under, and for another
  key that read is the key change itself, so a session never moves to an
  unannounced key. Signer documents are read again without the cache when an
  envelope names another signer than the one read.
- **Unreadable DMs.** A message the browser with new keys cannot read because no
  session it holds could have produced it (none, or only its own unanswered
  start) shows once in the thread as "Could not decrypt this message on this
  device." It is not tried again in that page and stays in the inbox, since a
  device that restored the same keys may still hold the session. The same holds
  for a copy sent to a linked device (a fanout copy) on a session that device
  does not hold: shown once when the sender is verified, left in the inbox, not
  tried again in that page.
- **Limits.** A contact who writes within 10 minutes of their last read of the
  key document still uses the old session; those messages cannot be read with
  the new keys, and a device holding the old session state could read them.
  The browser with new keys cannot ask the contact to start again: its own next
  message does that. Room keys wrapped to the old X-Wing key stay readable to
  whoever has that key until the room's key is rotated (weekly, or when a
  member leaves).

Anything signed with the old key before the replace counts as yours and is signed again. Someone who held a stolen backup and could write to a room's pod could have added entries in your name before you replaced your keys, and those are signed again too. Check recent activity in shared rooms after replacing keys because of a theft.

## Threat model

**Pod host, or someone who seized the pod.** They hold the pod copy and can try
secrets offline. Against a generated code this means searching 137 bits, each
guess costing 64 MiB and three Argon2id passes. Against a passphrase the cost
per guess is the same order but the search space is whatever the user chose:
a weak passphrase can be found. This is why the code is the default and the
passphrase option carries a one-line warning in the app. The file reveals the
bucket size and the KDF settings, not the WebID or contents.

**Someone with a downloaded file.** Same as above. A file cannot be revoked:
it stays usable until the keys inside it are rotated.

**Script injection in the page (XSS).** Code running in the app's origin while
the account is unlocked can read the seeds, as it can read the PQ seeds today.
A backup does not widen this.

**Coercion.** Someone who forces the user to hand over the code and can read
the pod copy gets the identity and all pod room history the account key opens.
They do not get past DMs (no ratchet state in the backup). Mitigations: backups
are opt-in and can be deleted; rotating keys makes old copies useless; a
restore elsewhere bumps the epoch, which the user's own devices show when they
are next online and open. A device that is closed, offline or seized never sees
it: the notice is an alert, not a revocation. **Replace my keys** is the
answer: the copied keys stop matching what the account publishes, and the
device holding them stops publishing.

**Device destruction no longer ends access.** Without a backup, destroying the
device destroys the keys. With one, the code plus a copy restores them. Users
who want the first property should not make a backup, or should delete the pod
copy and keep no file.

## Checks

`web/key-backup.test.js` runs real Argon2id (64 MiB, t = 3 and t = 4) and covers:
round trips with codes and passphrases, wrong secrets, a header with lowered
memory, passes or lanes (refused before Argon2id runs), a header changed to
other valid values (refused by authentication), flipped ciphertext and tag
bytes, truncation, unknown, missing and mistyped fields in the envelope and the
header, non-canonical base64url and JSON, oversized fields, bucket sizes,
authenticated but malformed plaintext, WebID mismatch, the code alphabet,
length and symbol distribution, and NFKC equivalence for codes and
passphrases.

`web/key-backup-restore.test.js` covers opening a backup for restore (wrong
code, another account, seeds that do not match their public keys, older than
published, the next epoch) and the restore dialog. `web/e2e-key-restore.test.js`
checks that restored seeds give the same public keys on a wiped browser, that
sessions and queued sends are dropped, the published epoch, peers and
verification marks, and that a device whose keys were restored elsewhere stops
publishing: re-reading the epoch with one GET, a failed read keeping the state,
waiting for keys still loading, and no write after a reload.
`web/key-clone-notice.test.js` covers the banner (shown, restored or replaced
text, Settings action, dismissed per session and per epoch) and when the epoch
is read again; `web/key-backup-ui.test.js` that the pod copy is not re-encrypted
meanwhile, and Change code (no pod copy, `If-Match` on the etag read, a retry
after a conflict, the old code no longer opening it, the kept key replaced).
`web/key-replace.test.js` covers the replace confirmation, the epoch, failures
that change nothing, and the two offers after the reload.
`web/e2e-key-replace.test.js` checks new keys at the next epoch with sessions
and queued sends dropped and the new keys published, a device with the old keys
going silent, first keys taking the published epoch, old room key wraps still
opening, and a contact's key change before its epoch counts;
`web/room-e2e-keys.test.js` that the files listed at replace time are signed
again (also later, from the sealed list, while unchanged), that a listed file
whose bytes changed is rejected, and that a key file planted after the replace
and signed by the old signer is rejected and never signed again. `web/e2e-pq.test.js` checks that a contact takes a restored
sender's new session only on a higher key epoch. `web/smoke_key_backup_restore.mjs`
runs it end to end against a local Community Solid Server: a backup saved on one
browser profile is restored in a new one, the encrypted room's pod history
opens, and the DM continues both ways without a key change on either side.
The first profile stays open: it shows the notice when it comes back to the
foreground, and after a reload it still shows it and has rewritten neither
`x25519-pub.json` nor `signer.json` (their ETags do not change). The restored
browser then replaces its keys: epoch 2 is published with a new signer, the old
pod copy is deleted on request, the old profile shows that the keys were
replaced and stays silent after a reload, and the room's history still opens.
Bob then writes first: within 10 minutes of his last read of Alice's key
document his DM goes to the old session and shows once as "could not decrypt"
in the new browser; for his next DM (the window passed) he reads the key
document again, sees the key change (verification cleared) and starts a new
X-Wing session, which Alice reads, and the DM continues both ways on the new
keys. `web/e2e-pq.test.js` also covers that restart (handshake present, save
counter rising, sealed reactions waiting, sessions from before `peerKey`) and
which failures count as unreadable; `web/e2e-key-replace.test.js` the
freshness window, call drops sealed to the old key, and the retired seeds
exported for a backup and kept by a restore.

`tests/test_key_backup_v2.py` opens the shared fixtures (every valid one with
each listed form of its secret; every refused one with the uniform error, and
Argon2id runs only for the cases that need the secret; `retired.json` and the
malformed sections in `retired-invalid.json` are opened by both sides), mirrors
the parser and code checks, and runs the gateway export and restore over HTTP.
