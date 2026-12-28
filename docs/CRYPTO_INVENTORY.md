# Cryptography inventory

Every primitive Proxion uses, where it is used, and its status against a
quantum-capable adversary and against NSA's CNSA 2.0 suite (ML-KEM-1024,
ML-DSA-87, AES-256, SHA-384/512). Kept current with each change to a format.

`proxion-mcp` uses the same formats from Python: `room_e2e.py` and
`agent_e2e.py` for rooms, `dm_ratchet.py` and `agent_dm.py` for DMs. Tests read
and write each against the web modules. Its stored state (`e2e_store.py`) is
AES-256-GCM under a key sealed with the agent identity.

Status columns:

- **PQ**: holds against a quantum computer (`yes`), holds only through a hybrid
  partner (`hybrid`), or relies on classical public-key crypto alone (`no`).
- **CNSA 2.0**: uses the suite's algorithm and level (`yes`), a lower level of a
  suite algorithm (`level`), or an algorithm outside the suite (`no`).

## Symmetric encryption and hashing

| Use | Where | Primitive | PQ | CNSA 2.0 |
|---|---|---|---|---|
| Room messages (Solid and native rooms) | `web/room-e2e.js` | AES-256-GCM, HKDF-SHA-384 | yes | yes |
| Room key fingerprints | `web/room-e2e-keys.js` | SHA-384, 192-bit truncation | yes | yes |
| Call-inbox sealed drops | `web/sealed-drop.js` | AES-256-GCM, HKDF-SHA-384 | yes | yes |
| Direct-file channels | `web/pq-channel.js` | AES-256-GCM, HKDF-SHA-384 | yes | yes |
| App lock vault and records | `web/applock-vault.js` | AES-256-GCM, HKDF-SHA-384 | yes | yes |
| App lock passphrase | `web/applock-vault.js` | Argon2id, 64 MiB, 3 passes | yes | no (not in suite) |
| App lock device unlock | `web/applock-vault.js` (WebAuthn PRF) | HMAC-SHA-256 inside the authenticator | yes | no (fixed by WebAuthn) |
| DM ratchet | `web/e2e.js` | AES-256-GCM, HKDF-SHA-384 (v2) / HKDF-SHA-256 (v1) | yes | yes (v2) |
| DM attachments | `web/e2e-secondary.js`, `attachment_crypto.py` | AES-256-GCM, fresh key per file | yes | yes |
| Gateway sealed envelopes, relay, room rekey | `sealed.py`, `sealed_relay.py`, `room_rekey.py` | AES-256-GCM / ChaCha20-Poly1305, HKDF-SHA-384 (v2) / HKDF-SHA-256 (v1) | yes | yes (v2) |
| Gateway key bundle at rest | `key_envelope.py` | scrypt (N=2^15, r=8), AES-256-GCM | yes | no (not in suite) |
| Gateway tokens | `tokens.py` | HMAC-SHA-384 (HMAC-SHA-256 legacy verify) | yes | yes |
| Gateway vault slots (data key wrap) | `gateway_vault.py` | AES-256-GCM, slot-bound AAD | yes | yes |
| Gateway vault passphrase slot | `gateway_vault.py` | Argon2id, 64 MiB, 3 passes | yes | no (not in suite) |
| Gateway vault device slot KEK | `gateway_vault.py` | HKDF-SHA-384 over App Lock KEK and keychain secret | yes | yes |
| Gateway data-key subkeys | `gateway_vault.py` | HKDF-SHA-384 per label | yes | yes |
| Gateway sealed files (keys, outbox, stash, log, credentials) | `gateway_vault.py`, `data_seal.py` | AES-256-GCM, per-label subkey | yes | yes |
| Gateway partial downloads | `sealed_part.py` | AES-256-GCM 64 KiB chunks, HKDF-SHA-384 per-file key, HMAC-SHA-256 header check | yes | yes (header check: level) |
| Gateway database at rest | `_store/_sqlcipher.py` | SQLCipher 4: AES-256-CBC, HMAC-SHA-512 per page, raw 256-bit key | yes | level (CBC, not GCM) |
| Gateway spool public key binding | `gateway_vault.py` | HMAC-SHA-384 under a data-key subkey | yes | yes |
| Locked-gateway delivery spool | `locked_spool.py` | MLKEM1024-P384 + HKDF-SHA-384 + AES-256-GCM | hybrid | yes |
| Key backup v2 encryption (browser and gateway) | `web/key-backup.js`, `key_backup_v2.py` | HKDF-SHA-384 (salt = the Argon2id salt, info `proxion-key-backup-v2`, 32 bytes), AES-256-GCM, 96-bit random nonce, additional data = the exact header bytes | yes | yes |
| Key backup v2 secret | `web/key-backup.js`, `key_backup_v2.py` | Argon2id v0x13, p = 1, 16-byte salt; recovery code: 64 MiB, 3 passes; passphrase: 64 MiB, 4 passes; files asking for less than 64 MiB or 3 passes are refused | yes | no (not in suite) |

A 256-bit symmetric key keeps about 128 bits of strength against Grover's
algorithm. SHA-256 inside HKDF and HMAC is not broken by known quantum attacks;
the `level` entries move to SHA-384 when their formats next change version.

## Key agreement

| Use | Where | Primitive | PQ | CNSA 2.0 |
|---|---|---|---|---|
| Room epoch-key wraps, sealed drops, device keys, direct files, DM ratchet PQ step | `web/pq-kem.js` | MLKEM1024-P384 (ML-KEM-1024 + P-384, 1665 B pub/ct) | hybrid | yes |
| DM ratchet DH steps | `web/e2e.js` | X25519 | no (PQ step mixes in MLKEM1024-P384 on web, pod, and native gateway paths) | no |
| Gateway sealed envelopes, relay, room rekey | `sealed.py`, `sealed_relay.py`, `room_rekey.py` | MLKEM1024-P384 (v2) / X25519 (v1) | hybrid (v2) | yes (v2) |
| Calls (media) | WebRTC DTLS-SRTP | browser ECDHE | no | no |

## Signatures

| Use | Where | Primitive | PQ | CNSA 2.0 |
|---|---|---|---|---|
| Identity, device certs, DM and room envelopes, call signals | `web/dmsig.js`, `web/device-cert.js`, `web/callsec.js`, `didkey.py`, `pop.py` | Ed25519 | no | no |
| Pod DM envelopes, device certs, and room keyrings (next to Ed25519) | `web/pq-sign.js`, `web/device-cert.js`, `web/dmsig.js` | ML-DSA-87 (2592 B pub, 4627 B sig) | yes | yes |
| Web Push (VAPID) | `webpush.py` | ECDSA P-256 | no | no (protocol fixed) |

## Planned changes

1. CNSA 2.0 `MLKEM1024-P384`, `ML-DSA-87` (pod DM envelopes, device certs, room keyrings), native gateway DM PQ handshakes, `HKDF-SHA-384` DM ratchet v2, `HMAC-SHA-384` capability tokens, and `MLKEM1024-P384` + `HKDF-SHA-384` gateway sealed relay (`pq_seal_pub`), `sealed.py`, and `room_rekey.py` are active.

Outside the app's control: WebRTC DTLS key exchange (browser), WebAuthn
credentials (platform), Web Push (protocol), TLS to pods and gateways (server
configuration; TLS 1.3 with a hybrid ML-KEM group is recommended).
