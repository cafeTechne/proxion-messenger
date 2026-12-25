# PXE1: the sealed relay envelope

Every gateway-to-gateway delivery (`/relay`, `/relay/receipt`, `/invite`,
`/invite/decline`, `/invite/withdraw`) can travel as a PXE1 envelope: the whole
relay JSON, sender, type and timestamps included, encrypted by the sender to the
recipient gateway's current inbound key. The recipient's network edge and a
locked recipient gateway see only the recipient, an epoch number and a size
bucket.

The inbound key is published in a descriptor signed by the recipient's identity
with both Ed25519 (its `did:key`) and ML-DSA-87. A sender seals only to a
descriptor that verifies against keys it has pinned, so neither a writer of the
recipient's `public.json` nor anyone in the TLS path can substitute a key.

The reference implementation is
`proxion-messenger-core/src/proxion_messenger_core/relay_envelope.py`; test
vectors are in `proxion-messenger-core/tests/vectors/relay_envelope.json` and
are reproduced by `tests/test_relay_envelope.py`.

Status: format, descriptor, gateway ML-DSA-87 key, the inbound key schedule
(`inbound_keys.py`), the per-peer pins (ML-DSA-87 key, highest epoch, PXE
flag), sending (`_send_to_peer` in `_gateway_pod.py`) and receiving, locked
and unlocked, are implemented and tested (`tests/test_pxe_relay.py`).
Admission tags and the receive-side downgrade rule are specified here and not
wired yet.

## Notation

- `||` is byte concatenation.
- `u8`, `u16`, `u32` are unsigned big-endian integers of 1, 2 and 4 bytes.
- `b64u` is base64url (RFC 4648 section 5) with no padding. Decoders accept
  only the URL-safe alphabet, reject `=`, reject a length of `1 mod 4`, and
  reject non-canonical trailing bits (the decoded bytes must re-encode to the
  same string).
- Strings in labels are ASCII bytes.

## Primitives

| Use | Algorithm |
|---|---|
| Key encapsulation | MLKEM1024-P384 (`pq_kem.py`): public key 1665 bytes, ciphertext 1665 bytes, shared secret 32 bytes, private key a 32-byte seed |
| Key derivation | HKDF-SHA-384, 32-byte output |
| Encryption | AES-256-GCM, 12-byte nonce, 16-byte tag |
| Signatures | Ed25519 (RFC 8032) and ML-DSA-87 (FIPS 204, with context string) |
| Hash | SHA-384 |

## Envelope

### Outer object

The HTTP body is a JSON object with exactly these members:

| Member | Type | Meaning |
|---|---|---|
| `pxe` | integer `1` | format version |
| `epoch` | integer, 0 to 2^32-1 | the inbound key epoch the box is sealed to |
| `eph` | integer `0` or `1` | `1`: the recipient may drop it when nobody can take it now (typing, presence, voice signalling); `0`: durable |
| `adm` | optional, b64u, exactly 16 bytes | admission tag, outside the box (see Admission) |
| `box` | b64u | the sealed box below |

Any other member, a missing member, a boolean or float where an integer is
required, or a non-canonical `b64u` string is refused.

### Box

```
box = "PXE1" || u32(epoch) || kem_ct (1665) || nonce (12) || ciphertext (bucket + 16)
```

The `epoch` inside the box must equal the outer `epoch`. The box length must be
exactly `1701 + bucket` (1685 bytes of header and 16 of tag) for one of the
buckets, so a box is one of five sizes: 2725, 5797, 18085, 67237 or 132773
bytes.

### Buckets and padding

Buckets of plaintext: 1024, 4096, 16384, 65536 and 131072 bytes.

```
inner_json = UTF-8 JSON of the inner object (below)
bucket     = the smallest bucket >= len(inner_json) + 1
plaintext  = inner_json || 0x80 || 0x00 * (bucket - len(inner_json) - 1)
```

The largest inner JSON is 131071 bytes. On open, the receiver strips trailing
zero bytes, requires the last remaining byte to be `0x80`, and requires the
bucket to be the smallest that fits what remains. Padding into a larger bucket
than needed is refused, so every message has one valid encoding.

### Key and associated data

```
ss, kem_ct = MLKEM1024-P384.Encaps(inbound_pub)
k   = HKDF-SHA-384(ikm  = ss,
                   salt = "PXE1" || kem_ct,
                   info = "proxion-relay-envelope-v1" || SHA-384(inbound_pub),
                   L    = 32)
aad = "PXE1" || u16(len(did)) || did || u32(epoch) || u8(eph) || kem_ct || u32(bucket)
ciphertext = AES-256-GCM(k, nonce, plaintext, aad)
```

`did` is the recipient gateway's `did:key` string as UTF-8. Binding the did,
epoch, `eph` flag and bucket in the AAD means a box cannot be replayed to
another gateway, moved to another epoch, or have its drop permission flipped.
The nonce is 12 random bytes; the key is fresh for every envelope because
`kem_ct` is.

### Inner object

The inner object is the relay JSON a gateway sends today, plus one member:

- `route`: one of `/relay`, `/relay/receipt`, `/invite`, `/invite/decline`,
  `/invite/withdraw`. The receiver dispatches on it as if the inner object had
  been posted to that path.

The receiver refuses an inner object that:

- is not a JSON object, has duplicate keys, or uses `NaN`/`Infinity`;
- is nested more than 32 objects or arrays deep (the inner object counts as 1);
- has no `route`, or a route not on the list;
- carries a `pxe` member, or has `content_type` equal to `sealed_dm`
  (no envelope inside an envelope, and no sealed relay inside one).

Senders follow the same rules.

### Errors

Every failure to open (shape, sizes, unknown epoch, decapsulation, tag,
padding, JSON, route, nesting) is one error with no detail.

### Receiving

A PXE1 outer object is posted to `/relay`; it may be up to 176 KiB, while any
other `/relay` body stays limited to 128 KiB. The answer depends only on the
outer object, so the network cannot tell an envelope that opened from one that
did not, or an unlocked gateway from a locked one:

| Case | Answer |
|---|---|
| outer object malformed (member set, types, `b64u`, box size, magic, epoch) | `400 {"error":"invalid_envelope"}` |
| a box with the same SHA-384 was taken recently | `200 {"status":"duplicate"}` |
| `eph` 1 | `200 {"status":"received"}` |
| `eph` 0, gateway busy (inner handler answered `429` or `5xx`, or the locked spool is full) | `429` |
| `eph` 0, otherwise (opened or not) | `202 {"status":"stored"}` |

An unlocked gateway opens the box with the inbound key of its epoch and runs
the inner object through the handler of its route, as if posted there, with
that endpoint's body limit; the handler's own answer is not returned. A locked
gateway drops `eph` 1 envelopes and keeps `eph` 0 ones unopened in its spool
(`docs/AT_REST_SPOOL.md`); they are opened and dispatched the same way after
unlock.

### Sending

A sender seals to a peer it has recorded as PXE-capable and sends nothing else
to it. Every route goes to the peer's `/relay` inside the envelope. When no
current descriptor can be fetched, or the peer's pinned key changed, nothing
is sent: durable deliveries stay on the outbound relay queue, which keeps the
inner object and its route (never a box) and seals again with the then current
key on each retry; ephemeral ones are dropped. A peer not known to be
PXE-capable gets the earlier path for the route, and is rediscovered in the
background (at most every 10 minutes) so it is upgraded once it serves a
descriptor. Friend requests and their notices do not trigger that discovery,
so a new contact's key is pinned from the signed invite and acceptance.

## Inbound key descriptor

### Fields

```json
{
  "v": 1,
  "did": "did:key:z6Mk...",
  "alg": "MLKEM1024-P384",
  "epoch": 7,
  "not_before": 1767225600,
  "not_after": 1767398400,
  "pub": "<b64u, 1665 bytes>",
  "caps": {"pxe": 1},
  "sig": "<b64u, 64 bytes>",
  "pq_sig": "<b64u, 4627 bytes>"
}
```

- `epoch`: integer 0 to 2^32-1. `not_before`, `not_after`: integer Unix
  seconds, `not_before < not_after`, at most 32 days apart.
- `caps`: an object of integer capabilities (0 to 2^31-1). `pxe` must be `1`.
  Other members are allowed and signed. Because `caps.pxe` sits inside the
  signed descriptor, an attacker cannot strip the capability to force a
  downgrade without breaking both signatures.
- The object has exactly these ten members.

### Canonical encoding

The signed body is the descriptor without `sig` and `pq_sig`, encoded as:

- JSON object members sorted by key (byte order; all keys are ASCII);
- no whitespace (`,` and `:` separators only);
- all strings and keys printable ASCII (0x20 to 0x7E); `"` and `\` are
  escaped as `\"` and `\\`, nothing else is escaped;
- values are objects, strings or integers with absolute value at most 2^53-1;
  no floats, booleans, nulls or arrays.

```
signed = "proxion-inbound-key-v1" || 0x00 || canonical_json(body)
sig    = Ed25519.Sign(identity key, signed)
pq_sig = ML-DSA-87.Sign(gateway ML-DSA key, signed, context = "proxion-inbound-key-v1")
```

### Sender rules

A sender accepts a descriptor only if all of these hold:

1. The member set is exact and every field parses as above.
2. `did` equals the pinned did of the recipient gateway, and `alg` is
   `MLKEM1024-P384`.
3. `sig` verifies under the Ed25519 key of the pinned did.
4. `pq_sig` verifies under the pinned `pq_sig_pub` (ML-DSA-87, context
   `proxion-inbound-key-v1`).
5. `not_before - 300 <= now < not_after + 300` (5 minutes of clock skew).
6. `epoch` is not lower than the highest epoch already accepted for this did
   (epochs never roll back; the same epoch again is fine).

Then it seals to `pub` with that `epoch`.

## The gateway ML-DSA-87 key

Each gateway derives an ML-DSA-87 key from its Ed25519 identity seed, so it
needs no new secret and follows a restored identity:

```
mldsa_seed = HKDF-SHA-384(ikm = ed25519_seed, salt = "proxion-gw-mldsa87-v1",
                          info = "mldsa87-seed", L = 32)
mldsa_key  = ML-DSA-87.KeyGen(seed = mldsa_seed)    (FIPS 204 seed form)
```

Discovery (`/.well-known/proxion`, and the same document served while locked
from `public.json`) carries:

```json
"pq_sig_pub": "<b64u, 2592 bytes>",
"pq_sig_bind": {"ed25519": "<b64u, 64 bytes>", "mldsa87": "<b64u, 4627 bytes>"}
```

The binding proves that the ML-DSA key belongs to the did:

```
m       = "proxion-pq-sig-bind-v1" || 0x00 || did || 0x00 || pq_sig_pub (2592 bytes)
ed25519 = Ed25519.Sign(identity key, m)
mldsa87 = ML-DSA-87.Sign(mldsa_key, m, context = "proxion-pq-sig-bind-v1")
```

A verifier that holds the did checks both signatures. The Ed25519 signature
ties the ML-DSA key to the did; the ML-DSA signature shows the publisher holds
the ML-DSA private key. ML-DSA signing is randomised, so a gateway with a data
key signs the binding once, keeps it in `inbound.keys` beside the inbound keys
and reuses it, and discovery stays byte-identical between requests, across
restarts and between the locked and unlocked states.

## Inbound key schedule

- Epochs are one day long and follow the clock, not the owner: epoch `n`
  covers Unix time `[n * 86400, (n + 1) * 86400)`, and its descriptor has
  exactly that `not_before` and `not_after`. Rotation is driven by the date, so
  it never reveals when the owner unlocked.
- At every unlock, and every hour while it runs, the gateway makes sure keys
  exist for the current epoch and the next 30, generating what is missing. Each
  descriptor is signed once, when its key is made, and stored. The private keys
  (32-byte KEM seeds) are sealed under the data key in `inbound.keys` (label
  `inbound-keys`).
- Discovery carries `"inbound_keys": [current, next]`: the stored descriptor
  for the clock's epoch and the one after it. This is a function of the stored
  set and the date only; topping up adds epochs far ahead, so nothing visible
  changes at the moment of an unlock. `public.json` keeps every stored
  descriptor, and a locked gateway applies the same rule by its own clock.
  Past the last stored epoch the last descriptor stays current, alone.
- A private key is kept until 2 days after its epoch ends, so an envelope that
  was sealed late in its epoch, or waited in a sender's queue, still opens.
  Older keys are deleted.
- A sender seals to the descriptor whose window contains its clock. If the
  recipient stays locked past the end of its pre-generated keys, senders queue
  and retry; they never fall back to plaintext.

## Admission

A locked gateway cannot open envelopes, but it must not let a stranger fill its
spool. The admission tag lets it tell its contacts' envelopes from strangers'
without learning which contact sent one.

- Each gateway gives each contact a random 32-byte admission key `K_c`, in a
  sealed control message (a PXE1 `/relay` whose inner object carries the key).
  The sender stores `K_c` per recipient.
- The sender computes, after sealing the box:

  ```
  adm = HMAC-SHA-384(K_c, "PXE1-adm" || u32(epoch) || SHA-384(box))[:16]
  ```

  The tag covers the exact box, so it cannot be moved to another envelope.
- The recipient keeps its admission keys in `admission.keys`, outside the vault
  so the locked phase can read it: the keys only, with no contact names or
  dids, in shuffled order. The unlocked gateway rewrites the file when keys
  change.
- Both phases (locked and unlocked) try every key. A tag that matches charges
  that key's quota; an absent or unmatched tag charges the shared stranger
  quota. The tag is then removed: the spool and the delivery path store the
  envelope without `adm`, so the stored item does not say which key admitted
  it.
- Quotas per lock period: 200 items per admission key; 100 items and 8 MiB in
  total for untagged or unmatched envelopes. Over quota, the gateway answers
  as an unlocked gateway answers a busy sender (`429`), and senders retry.

## Pinning and downgrade

- **Pinning the ML-DSA key.** A sender pins a peer's `pq_sig_pub` the first
  time it sees a valid `pq_sig_bind` for the peer's did (trust on first use).
  For existing contacts that happens on the first discovery after either side
  upgrades. New contacts pin at first contact, as they pin the did: the
  friend request carries `pq_sig_pub` and `pq_sig_bind` in its signed `issuer`
  object, and the acceptance carries them as `from_pq_sig_pub` and
  `from_pq_sig_bind`. Peers that send neither are pinned later from discovery.
- **A changed pinned key.** If discovery later shows a different `pq_sig_pub`
  for a pinned did, even with a valid binding, the sender stops sealing to that
  peer, logs a security event (`peer_pq_sig_key_changed`) and warns the user
  with a `peer_pq_key_changed` gateway event, once per new key. Nothing is sent
  to the peer until the user accepts the new key. A different key whose binding
  does not verify is ignored.
- **No downgrade.** Once a peer has served a verified descriptor with
  `caps.pxe = 1`, the sender records the peer as PXE-capable and never sends it
  anything but PXE1 again. A descriptor that is missing, expired or fails to
  verify means queue and retry, never plaintext.
- **Receiving.** A plaintext relay or a `sealed_dm` claiming to come from a
  contact recorded as PXE-capable is dropped, with a security event, both at
  drain time and on an unlocked gateway. Peers that have never advertised
  `caps.pxe` keep the current rules.

## Test vectors

`proxion-messenger-core/tests/vectors/relay_envelope.json` holds:

- `identity`: an Ed25519 seed (`00 01 .. 1f`), its did, the derived ML-DSA-87
  seed and public key, the binding message and the binding.
- `envelopes`: two envelopes (a 1 KiB bucket durable relay, and a 4 KiB bucket
  ephemeral invite with an admission tag) sealed to the inbound seed
  `40 41 .. 5f`, with the KEM ciphertext, shared secret, nonce, derived key,
  AAD and outer object. Given the KEM output and nonce, sealing is
  deterministic and must reproduce `box` exactly.
- `descriptor`: a signed descriptor for epoch 7, its canonical JSON and signed
  message, and a `now` inside its window.

Ed25519 signatures are deterministic and are compared byte for byte. ML-DSA-87
signatures are randomised and are checked by verification.
