# Desktop data at rest

How the gateway protects its data directory on disk. The gateway starts
locked, has no key until the owner supplies a secret, and from then on writes
only encrypted data. Receiving while locked is covered separately in
[AT_REST_SPOOL.md](AT_REST_SPOOL.md).
Running it on a server that a person unlocks after each boot: [HEADLESS_GATEWAY.md](HEADLESS_GATEWAY.md).

Code: `gateway_vault.py`, `data_seal.py`, `sealed_part.py`, `_store/_sqlcipher.py`,
`_store/_sqlite.py`, `vault_unlock.py`, `vault_migrate.py`, `vault_rekey.py`, `locked_spool.py`,
`vault_transfer.py`, `transfer_bundle.py`, `fsperm.py`, `run_gateway.py` (all under `proxion-messenger-core/src/proxion_messenger_core/`
except the launcher).

## Key hierarchy

One random 256-bit data key (DEK) guards everything. It exists only in memory
after unlock; on disk it is wrapped by one or more vault slots.

| Key | Derivation | Used for |
| --- | --- | --- |
| DEK | 32 random bytes | Root. Never written unwrapped |
| `sqlcipher` | HKDF-SHA-384(DEK, info `proxion-gateway-subkey-v1:sqlcipher`) | SQLCipher raw key for `proxion.db` |
| `localstore-wrap-v1` | same, label `localstore-wrap-v1` | Wraps secret columns inside the database |
| `file:<label>` | same, label `file:` + label | AES-256-GCM key for one kind of sealed file |
| `file:part` | same | Root of per-file keys for partial downloads (`sealed_part`) |
| `spool-pub-mac-v1` | same | HMAC-SHA-384 over the spool public key |

Sealed file labels: `identity`, `store`, `restore-commit`, `outbox`, `stash`,
`blocklist`, `revocation`, `readstate`, `pod-creds`, `log`, `spool-key`,
`inbound-keys`, `vault-migration`, `vault-rekey`. A label is also the AES-GCM associated data, and each
sealed payload starts with a binding name (normally the file name) that is
checked on open, so a sealed file cannot be swapped for another of the same
kind.

## Vault file

`gateway-vault.json` is the only plaintext file the locked gateway reads. It
holds `vault_id` and up to 16 slots. Each slot wraps the DEK with AES-256-GCM
under its own KEK, with a fresh nonce and associated data
`["proxion-gateway-vault-v1", vault_id, kind, slot_id, params]`, so a slot
cannot move between vaults, change kind, or have its parameters lowered.

| Slot kind | KEK | Notes |
| --- | --- | --- |
| `device2` | HKDF-SHA-384(App Lock KEK and a device secret from the OS keychain, salt vault id) | Both factors are required. Desktop app default |
| `passphrase` | Argon2id, 64 MiB, 3 passes, 1 lane, 16-byte salt | Parser refuses stored costs below these; tops at 2 GiB, 32 passes |
| `transfer` | 32 bytes from a security key (hmac-secret or PRF) | Holds the credential id and an optional expiry. Removed after one successful import, so a copied bundle opens once |

Every failure to open (missing file, bad JSON, wrong secret, tampering,
expired slot) raises one error with one message. The last unlock slot cannot
be removed. Writes are atomic (temp file, fsync, rename, directory fsync).

## What is sealed

| Data | Format |
| --- | --- |
| `proxion.db` and its WAL | SQLCipher, see below |
| Secret columns in the database | `localstore-wrap-v1` envelope inside SQLCipher |
| `identity.key`, `store.key` and their `.restore` side files, `restore.commit` | `PXS1 \|\| nonce \|\| AES-256-GCM`, key `file:<label>` |
| Outbox items, stash entries, blocklist, revocations, read state, pod credentials, inbound keys (`inbound.keys`, see RELAY_ENVELOPE.md) | same |
| Log (`logs/proxion.log.sealed`) | One sealed record per line with a session id and sequence number; a torn tail is truncated on open |
| Partial downloads (`downloads/.name.id.part`) | `PXP1`: 64 KiB AES-256-GCM chunks, per-file key, chunk index and final flag in the AAD |
| Locked-period deliveries (`spool/`, `spool.key`) | MLKEM1024-P384 and AES-256-GCM, see AT_REST_SPOOL.md |

Chunked parts use a header check (HMAC under a sibling key) so a wrong DEK or
an edited header fails before any chunk is trusted.

## What is not sealed

| Data | Why |
| --- | --- |
| `gateway-vault.json` | It has to be readable to unlock. It holds wrapped keys, slot parameters and the spool public key |
| `tls/key.pem`, `tls/cert.pem` | The locked listener serves TLS before unlock. With auto TLS a vaulted gateway makes a new self-signed key and cert (0600) at every start, used by both phases of that run, so a copy taken from the disk stops working at the next start (`PROXION_TLS_ROTATE=0` keeps them). A user-supplied `PROXION_SSL_CERT`/`PROXION_SSL_KEY` is used as is. Not an identity key |
| `public.json` | The answers an unlocked gateway gives any caller (discovery document, pod status in the WebSocket greeting, advertised URLs), the signed inbound key descriptors and SHA-256 hashes of open invitation ids, so the locked gateway can give the same answers. Only on a vaulted gateway bound beyond loopback; see AT_REST_SPOOL.md |
| Finished downloads | The user asked for the file; it is written decrypted (a `.dec` file is renamed into place) so other programs can open it. Protect the folder with full-disk encryption |
| `uploads/` | Staging for files the user chose to send |
| Directory names, file counts, sizes, timestamps | Visible to anyone with the disk |

## SQLCipher settings

`connect_encrypted` opens `proxion.db` with `sqlcipher3`:

| Setting | Value |
| --- | --- |
| Cipher | SQLCipher 4 defaults: AES-256-CBC per page, HMAC-SHA-512 per page |
| Key | `PRAGMA key = "x'<64 hex>'"`: a raw 32-byte key, so the passphrase KDF is skipped (the DEK is already uniform) |
| `cipher_memory_security` | ON |
| `secure_delete` | ON |
| `temp_store` | MEMORY, so temporary tables never touch the disk |
| `cipher_log_level` | NONE |
| Journal | WAL (encrypted with the main file) |

The key is applied on every connection (pooled and per-thread). A key with no
SQLCipher driver is an error, never a silent fall back to plaintext. A wrong
key raises `WrongKeyError` with no detail. FTS5 is available in the bundled
driver; `--self-test-sqlcipher` proves it on the frozen binary.

## Locked startup

With a vault in the data dir, or `PROXION_REQUIRE_VAULT=1`, the launcher runs
two phases. Locked: it reads only the vault file, opens no database, writes no
log file (records stay in a memory ring) and binds no port, except the locked
listener on the HTTP and WebSocket ports, which answers like the unlocked
gateway and seals deliveries into the spool. It keeps answering until the
unlocked gateway binds the same ports. Unlocked: it opens the data, replays
the ring into the sealed log, drains the spool and starts the normal gateway.

One command per line on stdin (or one line from `--unlock-fd N`, POSIX only).
On a terminal the launcher prompts instead. No environment variable or file
carries the secret. The desktop app also sends the pod password this way, so
it is not in the sidecar's environment.

| Command | Effect |
| --- | --- |
| `unlock-kek <b64u 32 bytes>` | Open a `device2` slot |
| `unlock-passphrase <b64u utf-8>` | Open a `passphrase` slot |
| `init-kek <b64u 32 bytes>` | First run: create a vault with a `device2` slot |
| `init-passphrase <b64u utf-8>` | First run: create a vault with a `passphrase` slot |
| `pod-password <b64u utf-8>` | Solid pod password for the unlocked gateway, used instead of `PROXION_CSS_PASSWORD`. Not an unlock attempt (no failure, no backoff, no status line) and never logged. Send it before the unlock command |
| `import-transfer <b64u path> <b64u transfer KEK> <b64u device2 KEK>` | First run: import a moved data dir instead of an init (see Moving to a new machine) |
| `shutdown` | Stop without unlocking |

After unlock the gateway takes `export-transfer` and, while an imported
data dir waits, `transfer-confirm-deleted`; other lines are ignored.

| Line printed | Meaning |
| --- | --- |
| `PROXION_GATEWAY_LOCKED` | Vault exists; send `unlock-*` |
| `PROXION_GATEWAY_LOCKED init <b64u vault_id>` | No vault yet; send `init-*`. The new vault gets this 16-byte id, the salt of the `device2` KEK, so the app can derive that KEK before the vault exists. The id stays the same after a failed init |
| `PROXION_UNLOCK_FAILED` | Attempt failed, no reason given. The next attempt waits 1, 2, 4 ... up to 60 seconds |
| `PROXION_MIGRATING` / `PROXION_MIGRATED` | An `init-*` is converting an unvaulted data dir |
| `PROXION_FDE_OFF` | After a conversion, full-disk encryption looks off for the folder |
| `PROXION_SPOOL_TAMPERED <n>` | The spool key on disk was changed while locked: `n` deliveries were set aside unread in `spool.tampered/`. The owner's web session is told at sign-in |
| `PROXION_SPOOL_DRAINED <n>` | Deliveries received while locked were handled |
| `PROXION_GATEWAY_READY` | Unlocked and listening |
| `PROXION_GATEWAY_ERROR needs_migration` / `migration_incomplete` | Plaintext files next to a vault with no conversion journal (never adopted), or a conversion that failed and retries next start |
| `PROXION_IMPORTING`, `PROXION_IMPORTED <bundle_id>`, `PROXION_IMPORT_FAILED <reason>` | An `import-transfer` started, committed, or was refused (`bad_command`, `not_fresh`, `bundle`, `expired`, `failed`); a refusal delays the next attempt like a failed unlock |
| `PROXION_TRANSFER_PENDING <bundle_id>` | An imported data dir waits for `transfer-confirm-deleted <bundle_id>`; it does not go online |
| `PROXION_TRANSFER_CONFIRMED` / `PROXION_TRANSFER_CONFIRM_FAILED` | The confirmation matched (the start goes on) or did not |
| `PROXION_EXPORTED <bundle_id>` / `PROXION_EXPORT_FAILED <reason>` | The bundle was written and the gateway exits, or the export was refused (`bad_command`, `wrong_key`, `bad_header`, `out_path`, `busy`, `spool_not_drained`, `failed`) |
| `PROXION_GATEWAY_ERROR moved_out` | This data dir was exported; it never starts again |
| `PROXION_GATEWAY_ERROR import_incomplete` / `transfer_pending` | A committed import could not be finished (retried next start), or a pending import has no stdin to confirm on |
| `PROXION_GATEWAY_ERROR rekey_incomplete` | A committed data key rotation could not be finished (its journal does not open, or a file operation failed); retried next start, the data is not opened |

Stdin EOF before unlock exits cleanly with status 0.

## Migration

A data dir left by an earlier gateway (plaintext `identity.key`, `store.key`,
`proxion.db`, side files and logs) is converted by the same command that
creates a vault. The vault file is the commit point:

1. Stage in `.vault-migration/`: new vault and DEK, a checkpointed and
   checked copy of the database exported with `sqlcipher_export` (row counts
   and schema compared, secret columns re-wrapped), sealed key and side files,
   and a sealed journal of every rename and wipe.
2. Commit: rename the staged vault to `gateway-vault.json`.
3. Roll forward (idempotent, run after every unlock): each staged file
   replaces its original, which is first overwritten with random bytes.
   Leftover logs, WAL and SHM files, partial downloads, temp files and legacy
   `~/.proxion` copies are overwritten and unlinked.

A crash before the commit leaves the plaintext layout live and discards the
stage. A crash after it is finished on the next unlock; the data is not
opened until the journal is gone. A vault beside plaintext key files without
a journal is refused.

## Rotating the data key

`vault_rekey.rotate_data_key(data_dir, old_dek, slots)` moves an unlocked data
dir to a new random DEK. It is the engine for a periodic rotation and for
re-encrypting an imported data dir under a fresh key (`import-transfer`; the
periodic rotation has no command yet). The caller must hold the data dir alone (no gateway running on
it) and must pass the secrets of every slot the new vault should have: old
slots are not carried over, so the old DEK ends up wrapped nowhere. The vault
id is kept unless another is given.

What it re-encrypts:

| Data | How |
| --- | --- |
| `proxion.db` | `sqlcipher_export` into a copy keyed with the new `sqlcipher` subkey; wrapped columns move to the new `localstore-wrap-v1` key. The copy must pass `integrity_check` and `cipher_integrity_check` with the same tables, schema, row counts, `user_version` and `application_id`, and no wrapped secret may still open under the old key |
| Sealed files | Key files, pod credentials, blocklist and its backup, read state, revocations, outbox, stash, quarantined spool keys: opened under the old DEK, sealed under the new one with the same label and binding name |
| Sealed log | Record by record, keeping session ids and sequence numbers; a torn tail is cut |
| Partial downloads | Chunk by chunk under a fresh per-file key |
| Spool | A new keypair, bound in the new vault under the new DEK |

The spool must be empty: run it after `PROXION_SPOOL_DRAINED`. Items sealed
to the old spool key are not carried over, so a non-empty spool is refused
and nothing changes. An unfinished conversion or restore is settled or
refused first. Sealed files that do not open under the old DEK were
unreadable before and are dropped and reported, except the key files, which
stop the rotation. Unsealed and unknown files are left alone.

The steps follow the migration: stage everything in `.vault-rekey/` (the new
vault first), fsync, seal a journal under the new DEK to
`vault-rekey.journal`, then rename the staged vault over
`gateway-vault.json` (the commit). After every unlock, before the data is
opened, the launcher finishes a committed rotation (each staged file is
renamed over its original, leftovers are unlinked, then the stage and
journal go) or drops an uncommitted stage. A staged vault still in the stage
means uncommitted. At any crash point exactly one of the old and new secrets
opens the vault, and it opens the whole data dir.

Old files are unlinked, not overwritten: they are ciphertext under the old
DEK, and an overwrite does not reach old blocks on an SSD or a copy-on-write
filesystem anyway. Someone who kept the old DEK and a copy of those blocks
can still read them. Full-disk encryption covers that.

## Moving to a new machine

A data dir moves once, authenticated by a security key (`vault_transfer.py`,
bundle format in `transfer_bundle.py`). The desktop app does the security
key work (`fob.rs`, `transfer.rs`, `transfer_flow.rs`) and drives the
gateway on stdin only.

Old machine, unlocked: `export-transfer <device2 KEK> <transfer KEK> <header>
[<out path>]`. The app made a resident credential for this move, asked the
key for an hmac-secret output with the PIN and derived the transfer KEK over
the header's vault id and bundle id. The gateway checks that the device2 KEK
opens the vault to the DEK it runs with (App Lock and keychain both
present), that the header names this vault and was made within the hour,
that the spool is drained and no conversion or rotation is pending. Then it
stops (listeners closed, database checkpointed and closed), writes a
sealed `moved-out` marker, writes the bundle (no logs, no finished or
partial downloads, no TLS, no spool) and exits after `PROXION_EXPORTED`.
The marker comes first, so a crash during the export fails closed; a clean
failure removes it. A data dir with the marker refuses to start.

New machine, fresh data dir announcing `LOCKED init <vault_id>`:
`import-transfer <bundle path> <transfer KEK> <device2 KEK>`, the device2
KEK derived over the announced id. The bundle opens into `.import/`, is
re-encrypted there under a fresh DEK with one `device2` slot and the
announced vault id, and gets `transfer-pending.json` (bundle id, credential
id, relying party id; nothing secret). A plaintext `import.journal` lists
the staged entries; renaming the staged vault into the data dir commits;
the entries are moved in after. At every start `recover_import` drops an
uncommitted stage (the data dir is fresh again) or finishes a committed
one before anything else runs. The old DEK opens nothing in the new data
dir.

While `transfer-pending.json` exists the gateway binds no port, not even the
locked listener. After unlock it prints `PROXION_TRANSFER_PENDING` and waits
for `transfer-confirm-deleted <bundle_id>`, which the app sends only after
deleting the credential from the security key and checking twice (silent
assertion and credential listing) that it is gone, on a key where it was
present first. There is no bypass command. If the security key is lost or
reset before that, the import cannot finish: wipe the data dir (delete the
folder) and start fresh. A damaged pending file blocks the same way.

## File permissions

POSIX: the data dir is 0700 and every file under it 0600. The launcher sets
the process umask to `0o077` before it creates anything, which covers files
that SQLite and other libraries create themselves (the database, `-wal`,
`-shm`, logs, downloads). It then tightens an existing tree (never following
symlinks) at start, after the database opens, and when the gateway reports
ready. Windows: no change; the data dir inherits the ACL of the user profile.

## Limits

| Limit | Detail |
| --- | --- |
| Overwriting is not erasure | SSD wear levelling, copy-on-write file systems (Btrfs, APFS, ZFS), snapshots and backups can keep earlier plaintext. Migration overwrites best effort and says so; full-disk encryption is the real answer |
| Memory zeroing is best effort | Keys are held in `bytearray` and wiped, but the interpreter, the `cryptography` backend, decoded input strings and swap can keep copies |
| While unlocked | The DEK, identity key and decrypted data are in memory and readable by anyone who can read the process (same user, root, debugger, memory dump). Finished downloads and TLS keys are plaintext on disk |
| Metadata | File names, counts, sizes, timestamps and the existence of a spool are visible. See AT_REST_SPOOL.md |
| Secret loss | Losing every unlock slot's secret loses the data. Keychain loss with a `device2`-only vault is data loss; add a `passphrase` slot to keep a way back |
| Single writer | The gateway is the only writer of the vault file |
