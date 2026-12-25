"""PXE1 relay envelope, signed inbound key descriptors and the gateway ML-DSA-87 key.

A sender seals every relay to the recipient gateway's current inbound key
(MLKEM1024-P384, see :mod:`pq_kem`). The inbound key is published in a
descriptor signed by the recipient's identity: Ed25519 (its did:key) and
ML-DSA-87 (``pq_sig_pub``, bound to the did by :func:`build_pq_sig_binding`).
A sender only seals to a descriptor that verifies against the keys it pinned.

The format is specified in ``docs/RELAY_ENVELOPE.md``; this module is the
reference. Every failure to open raises the single :class:`EnvelopeError`, with
no detail that could tell a prober which check failed.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import struct
from typing import Mapping, Optional

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA87PrivateKey, MLDSA87PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA384
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .didkey import did_to_pub_key
from .pq_kem import (
    MLKEM1024_P384_CT_BYTES,
    MLKEM1024_P384_PUB_BYTES,
    MLKEM1024_P384_SEED_BYTES,
    kem1024_decapsulate,
    kem1024_encapsulate,
)

# ── constants ──────────────────────────────────────────────────────────────

MAGIC = b"PXE1"
HKDF_INFO = b"proxion-relay-envelope-v1"
NONCE_BYTES = 12
TAG_BYTES = 16
BUCKETS = (1024, 4 * 1024, 16 * 1024, 64 * 1024, 128 * 1024)
MAX_INNER_BYTES = BUCKETS[-1] - 1  # one byte for the 0x80 pad marker
_BOX_FIXED = len(MAGIC) + 4 + MLKEM1024_P384_CT_BYTES + NONCE_BYTES + TAG_BYTES
_BOX_SIZES = {_BOX_FIXED + b: b for b in BUCKETS}
MAX_BOX_CHARS = -(-(_BOX_FIXED + BUCKETS[-1]) * 4 // 3)
ADM_BYTES = 16
ADM_KEY_BYTES = 32
ADM_LABEL = b"PXE1-adm"
MAX_EPOCH = 2**32 - 1
MAX_INNER_DEPTH = 32

ROUTES = frozenset({"/relay", "/relay/receipt", "/invite", "/invite/decline", "/invite/withdraw"})

_OUTER_REQUIRED = frozenset({"pxe", "epoch", "eph", "box"})
_OUTER_OPTIONAL = frozenset({"adm"})

DESCRIPTOR_DOMAIN = "proxion-inbound-key-v2"
DESCRIPTOR_ALG = "MLKEM1024-P384"
DESCRIPTOR_VERSION = 2
MAX_DESCRIPTOR_VALIDITY = 32 * 86400
DESCRIPTOR_SKEW = 300
_DESCRIPTOR_FIELDS = frozenset({"v", "did", "alg", "epoch", "not_before", "not_after", "pub", "caps"})
_SIG_FIELDS = frozenset({"sig", "pq_sig"})
_MAX_TIME = 2**53 - 1

BIND_DOMAIN = "proxion-pq-sig-bind-v2"
BIND_VERSION = 2
_BIND_FIELDS = frozenset({"v", "ed25519", "mldsa87"})
MLDSA_SEED_SALT = b"proxion-gw-mldsa87-v1"
MLDSA_SEED_INFO = b"mldsa87-seed"
MLDSA87_PUB_BYTES = 2592
MLDSA87_SIG_BYTES = 4627
ED25519_SIG_BYTES = 64


class EnvelopeError(Exception):
    """Any failure to seal, open or verify. Carries no detail on purpose."""


# ── base64url (no padding, canonical) ──────────────────────────────────────

_B64U_ALPHABET = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def unb64u(s: object, max_chars: int) -> bytes:
    """Strict decode: str, alphabet only, no padding, canonical trailing bits."""
    if not isinstance(s, str) or not s or len(s) > max_chars or len(s) % 4 == 1:
        raise EnvelopeError()
    if not _B64U_ALPHABET.issuperset(s):
        raise EnvelopeError()
    try:
        raw = base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    except (binascii.Error, ValueError):
        raise EnvelopeError() from None
    if b64u(raw) != s:
        raise EnvelopeError()
    return raw


def _is_int(v: object, lo: int, hi: int) -> bool:
    return type(v) is int and lo <= v <= hi


# ── the gateway ML-DSA-87 identity key ─────────────────────────────────────


def derive_mldsa87_seed(ed25519_seed: bytes) -> bytes:
    """The gateway's ML-DSA-87 seed: HKDF-SHA-384 of its Ed25519 identity seed."""
    if not isinstance(ed25519_seed, (bytes, bytearray)) or len(ed25519_seed) != 32:
        raise ValueError("Ed25519 seed must be 32 bytes")
    return HKDF(SHA384(), 32, salt=MLDSA_SEED_SALT, info=MLDSA_SEED_INFO).derive(bytes(ed25519_seed))


def derive_mldsa87_key(ed25519_seed: bytes) -> MLDSA87PrivateKey:
    return MLDSA87PrivateKey.from_seed_bytes(derive_mldsa87_seed(ed25519_seed))


def _bind_message(did: str, pq_sig_pub: bytes) -> bytes:
    return BIND_DOMAIN.encode() + b"\x00" + did.encode("utf-8") + b"\x00" + pq_sig_pub


def build_pq_sig_binding(did: str, ed_priv: Ed25519PrivateKey, pq_priv: MLDSA87PrivateKey) -> dict:
    """``{"v": 2, "ed25519": sig, "mldsa87": sig}`` over the did and the ML-DSA
    public key. ML-DSA signs with the empty context: the domain is the message
    prefix (docs/RELAY_ENVELOPE.md)."""
    pub = pq_priv.public_key().public_bytes_raw()
    msg = _bind_message(did, pub)
    return {
        "v": BIND_VERSION,
        "ed25519": b64u(ed_priv.sign(msg)),
        "mldsa87": b64u(pq_priv.sign(msg)),
    }


def is_current_binding(binding: object) -> bool:
    """Whether *binding* has the shape of the current binding version (no
    signature check): what a gateway uses to tell a stored binding of an older
    version, which it signs again."""
    return (isinstance(binding, dict) and set(binding) == _BIND_FIELDS
            and type(binding["v"]) is int and binding["v"] == BIND_VERSION)


def verify_pq_sig_binding(did: str, pq_sig_pub_b64u: object, binding: object) -> bool:
    """Whether *pq_sig_pub_b64u* is the ML-DSA-87 key of the identity *did*."""
    try:
        if not is_current_binding(binding):
            return False
        pq_pub = unb64u(pq_sig_pub_b64u, 4 * MLDSA87_PUB_BYTES)
        if len(pq_pub) != MLDSA87_PUB_BYTES:
            return False
        ed_sig = unb64u(binding["ed25519"], 128)
        pq_sig = unb64u(binding["mldsa87"], 2 * MLDSA87_SIG_BYTES)
        if len(ed_sig) != ED25519_SIG_BYTES or len(pq_sig) != MLDSA87_SIG_BYTES:
            return False
        msg = _bind_message(did, pq_pub)
        Ed25519PublicKey.from_public_bytes(did_to_pub_key(did)).verify(ed_sig, msg)
        MLDSA87PublicKey.from_public_bytes(pq_pub).verify(pq_sig, msg)
        return True
    except Exception:
        return False


# ── the envelope ───────────────────────────────────────────────────────────


def _bucket_for(n: int) -> int:
    for b in BUCKETS:
        if n + 1 <= b:
            return b
    raise EnvelopeError()


def _derive_key(ss: bytes, kem_ct: bytes, inbound_pub: bytes) -> bytes:
    info = HKDF_INFO + hashlib.sha384(inbound_pub).digest()
    return HKDF(SHA384(), 32, salt=MAGIC + kem_ct, info=info).derive(ss)


def _aad(recipient_did: str, epoch: int, eph: int, kem_ct: bytes, bucket: int) -> bytes:
    did = recipient_did.encode("utf-8")
    if len(did) > 0xFFFF:
        raise EnvelopeError()
    return (MAGIC + struct.pack(">H", len(did)) + did + struct.pack(">IB", epoch, eph)
            + kem_ct + struct.pack(">I", bucket))


def _refuse_nested(inner: Mapping) -> None:
    if "pxe" in inner or inner.get("content_type") == "sealed_dm":
        raise EnvelopeError()


def _encode_inner(inner: dict, route: str) -> bytes:
    if not isinstance(inner, dict) or route not in ROUTES or "route" in inner:
        raise EnvelopeError()
    _refuse_nested(inner)
    _check_depth(inner)
    body = dict(inner)
    body["route"] = route
    try:
        raw = json.dumps(body, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (TypeError, ValueError):
        raise EnvelopeError() from None
    if len(raw) > MAX_INNER_BYTES:
        raise EnvelopeError()
    return raw


def _seal_with(inner_json: bytes, recipient_did: str, epoch: int, eph: int,
               inbound_pub: bytes, kem_ct: bytes, ss: bytes, nonce: bytes) -> bytes:
    """The box, from a given encapsulation and nonce (deterministic; test vectors)."""
    bucket = _bucket_for(len(inner_json))
    plain = inner_json + b"\x80" + b"\x00" * (bucket - len(inner_json) - 1)
    key = _derive_key(ss, kem_ct, inbound_pub)
    ct = AESGCM(key).encrypt(nonce, plain, _aad(recipient_did, epoch, eph, kem_ct, bucket))
    return MAGIC + struct.pack(">I", epoch) + kem_ct + nonce + ct


def seal(inner: dict, route: str, recipient_did: str, epoch: int, inbound_pub: bytes,
         *, eph: int = 0, adm: Optional[bytes] = None) -> dict:
    """Seal relay JSON *inner* for *route* to the recipient's inbound key of *epoch*.

    *eph* = 1 marks a relay the recipient may drop when nobody can take it now
    (typing, presence, voice signalling). *adm* is the 16-byte admission tag;
    it is carried outside the box and not computed or checked here.
    """
    if not _is_int(epoch, 0, MAX_EPOCH) or eph not in (0, 1) or type(eph) is not int:
        raise EnvelopeError()
    if not isinstance(recipient_did, str) or not recipient_did.startswith("did:key:"):
        raise EnvelopeError()
    if not isinstance(inbound_pub, (bytes, bytearray)) or len(inbound_pub) != MLKEM1024_P384_PUB_BYTES:
        raise EnvelopeError()
    inner_json = _encode_inner(inner, route)
    try:
        kem_ct, ss = kem1024_encapsulate(bytes(inbound_pub))
    except ValueError:
        raise EnvelopeError() from None
    box = _seal_with(inner_json, recipient_did, epoch, eph, bytes(inbound_pub), kem_ct, ss,
                     os.urandom(NONCE_BYTES))
    outer: dict = {"pxe": 1, "epoch": epoch, "eph": eph}
    if adm is not None:
        if not isinstance(adm, (bytes, bytearray)) or len(adm) != ADM_BYTES:
            raise EnvelopeError()
        outer["adm"] = b64u(bytes(adm))
    outer["box"] = b64u(box)
    return outer


def admission_tag(key: bytes, epoch: int, box: bytes, *, box_digest: Optional[bytes] = None) -> bytes:
    """``HMAC-SHA-384(key, "PXE1-adm" || u32(epoch) || SHA-384(box))[:16]``.

    *box_digest*: SHA-384 of the box when the caller has it already (a
    recipient computes it once and tries every key)."""
    if not isinstance(key, (bytes, bytearray)) or len(key) != ADM_KEY_BYTES or not _is_int(epoch, 0, MAX_EPOCH):
        raise EnvelopeError()
    digest = hashlib.sha384(box).digest() if box_digest is None else box_digest
    return hmac.digest(bytes(key), ADM_LABEL + struct.pack(">I", epoch) + digest, "sha384")[:ADM_BYTES]


def parse_outer(outer: object) -> tuple[int, int, Optional[bytes], bytes]:
    """Check the outer object's shape -> ``(epoch, eph, adm, box)``. No key needed;
    a locked gateway runs this before it stores an envelope."""
    if not isinstance(outer, dict):
        raise EnvelopeError()
    keys = set(outer)
    if not _OUTER_REQUIRED <= keys or not keys <= _OUTER_REQUIRED | _OUTER_OPTIONAL:
        raise EnvelopeError()
    if outer["pxe"] != 1 or type(outer["pxe"]) is not int:
        raise EnvelopeError()
    epoch, eph = outer["epoch"], outer["eph"]
    if not _is_int(epoch, 0, MAX_EPOCH) or not _is_int(eph, 0, 1):
        raise EnvelopeError()
    adm = None
    if "adm" in outer:
        adm = unb64u(outer["adm"], -(-ADM_BYTES * 4 // 3))
        if len(adm) != ADM_BYTES:
            raise EnvelopeError()
    box = unb64u(outer["box"], MAX_BOX_CHARS)
    if len(box) not in _BOX_SIZES or box[:4] != MAGIC:
        raise EnvelopeError()
    if struct.unpack(">I", box[4:8])[0] != epoch:
        raise EnvelopeError()
    return epoch, eph, adm, box


def _check_depth(value: object) -> None:
    stack = [(value, 1)]
    while stack:
        v, d = stack.pop()
        if isinstance(v, (dict, list)):
            if d > MAX_INNER_DEPTH:
                raise EnvelopeError()
            stack.extend((x, d + 1) for x in (v.values() if isinstance(v, dict) else v))


def _no_dupes(pairs: list) -> dict:
    out: dict = {}
    for k, v in pairs:
        if k in out:
            raise EnvelopeError()
        out[k] = v
    return out


def _no_constants(_name: str) -> None:
    raise EnvelopeError()


def open_envelope(outer: object, recipient_did: str,
                  keys_by_epoch: Mapping[int, tuple[bytes, bytes]]) -> tuple[str, dict]:
    """Open *outer* -> ``(route, inner)``; *inner* no longer holds ``route``.

    *keys_by_epoch* maps an epoch to ``(kem_seed_32B, inbound_pub_1665B)``.
    """
    try:
        epoch, eph, _adm, box = parse_outer(outer)
        pair = keys_by_epoch.get(epoch)
        if pair is None:
            raise EnvelopeError()
        seed, pub = pair
        if len(seed) != MLKEM1024_P384_SEED_BYTES or len(pub) != MLKEM1024_P384_PUB_BYTES:
            raise EnvelopeError()
        bucket = _BOX_SIZES[len(box)]
        off = 8
        kem_ct = box[off:off + MLKEM1024_P384_CT_BYTES]
        off += MLKEM1024_P384_CT_BYTES
        nonce = box[off:off + NONCE_BYTES]
        ct = box[off + NONCE_BYTES:]
        ss = kem1024_decapsulate(kem_ct, bytes(seed))
        key = _derive_key(ss, kem_ct, bytes(pub))
        plain = AESGCM(key).decrypt(nonce, ct, _aad(recipient_did, epoch, eph, kem_ct, bucket))
        end = plain.rstrip(b"\x00")
        if not end or end[-1] != 0x80:
            raise EnvelopeError()
        inner_json = end[:-1]
        if bucket != _bucket_for(len(inner_json)):
            raise EnvelopeError()  # padded beyond the smallest bucket that fits
        inner = json.loads(inner_json.decode("utf-8"), object_pairs_hook=_no_dupes,
                           parse_constant=_no_constants)
        if not isinstance(inner, dict):
            raise EnvelopeError()
        _check_depth(inner)
        route = inner.pop("route", None)
        if not isinstance(route, str) or route not in ROUTES:
            raise EnvelopeError()
        _refuse_nested(inner)
        return route, inner
    except EnvelopeError:
        raise
    except Exception:  # InvalidTag, malformed key or JSON, deep nesting: all the same
        raise EnvelopeError() from None


# ── inbound key descriptors ────────────────────────────────────────────────


def _printable(s: str) -> bool:
    return all(" " <= c <= "~" for c in s)


def canonical_json(obj: object) -> bytes:
    """The signed encoding: sorted keys, no whitespace, ASCII only, integers and
    strings (printable ASCII) and objects only (see docs/RELAY_ENVELOPE.md)."""
    def check(v: object) -> None:
        if isinstance(v, dict):
            for k, x in v.items():
                if not isinstance(k, str) or not _printable(k):
                    raise EnvelopeError()
                check(x)
        elif isinstance(v, str):
            if not _printable(v):
                raise EnvelopeError()
        elif type(v) is int:
            if abs(v) > _MAX_TIME:
                raise EnvelopeError()
        else:
            raise EnvelopeError()
    check(obj)
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def _descriptor_message(body: dict) -> bytes:
    return DESCRIPTOR_DOMAIN.encode() + b"\x00" + canonical_json(body)


def build_descriptor(did: str, epoch: int, not_before: int, not_after: int, inbound_pub: bytes,
                     ed_priv: Ed25519PrivateKey, pq_priv: MLDSA87PrivateKey) -> dict:
    """A signed inbound key descriptor (version 2: ML-DSA with the empty
    context, the domain is the message prefix)."""
    if len(inbound_pub) != MLKEM1024_P384_PUB_BYTES or not _is_int(epoch, 0, MAX_EPOCH):
        raise EnvelopeError()
    if not (0 <= not_before < not_after <= _MAX_TIME) or not_after - not_before > MAX_DESCRIPTOR_VALIDITY:
        raise EnvelopeError()
    body = {
        "v": DESCRIPTOR_VERSION, "did": did, "alg": DESCRIPTOR_ALG, "epoch": epoch,
        "not_before": not_before, "not_after": not_after, "pub": b64u(bytes(inbound_pub)),
        "caps": {"pxe": 1},
    }
    msg = _descriptor_message(body)
    body["sig"] = b64u(ed_priv.sign(msg))
    body["pq_sig"] = b64u(pq_priv.sign(msg))
    return body


def verify_descriptor(desc: object, pinned_did: str, pinned_pq_sig_pub: bytes, now: int,
                      last_epoch: Optional[int] = None) -> tuple[int, bytes]:
    """Verify a descriptor against the sender's pins -> ``(epoch, inbound_pub)``.

    Both signatures must verify, the did must be the pinned did, *now* must lie
    in the validity window (with :data:`DESCRIPTOR_SKEW` either side), and the
    epoch must not be older than *last_epoch*.
    """
    try:
        if not isinstance(desc, dict) or set(desc) != _DESCRIPTOR_FIELDS | _SIG_FIELDS:
            raise EnvelopeError()
        body = {k: desc[k] for k in _DESCRIPTOR_FIELDS}
        if body["v"] != DESCRIPTOR_VERSION or type(body["v"]) is not int:
            raise EnvelopeError()
        if body["did"] != pinned_did or body["alg"] != DESCRIPTOR_ALG:
            raise EnvelopeError()
        epoch, nb, na = body["epoch"], body["not_before"], body["not_after"]
        if not _is_int(epoch, 0, MAX_EPOCH) or not _is_int(nb, 0, _MAX_TIME) or not _is_int(na, 0, _MAX_TIME):
            raise EnvelopeError()
        if not nb < na or na - nb > MAX_DESCRIPTOR_VALIDITY:
            raise EnvelopeError()
        caps = body["caps"]
        if not isinstance(caps, dict) or caps.get("pxe") != 1 or type(caps.get("pxe")) is not int:
            raise EnvelopeError()
        if any(not _is_int(v, 0, 2**31 - 1) for v in caps.values()):
            raise EnvelopeError()
        pub = unb64u(body["pub"], 4 * MLKEM1024_P384_PUB_BYTES)
        if len(pub) != MLKEM1024_P384_PUB_BYTES:
            raise EnvelopeError()
        ed_sig = unb64u(desc["sig"], 128)
        pq_sig = unb64u(desc["pq_sig"], 2 * MLDSA87_SIG_BYTES)
        if len(ed_sig) != ED25519_SIG_BYTES or len(pq_sig) != MLDSA87_SIG_BYTES:
            raise EnvelopeError()
        msg = _descriptor_message(body)
        Ed25519PublicKey.from_public_bytes(did_to_pub_key(pinned_did)).verify(ed_sig, msg)
        MLDSA87PublicKey.from_public_bytes(bytes(pinned_pq_sig_pub)).verify(pq_sig, msg)
        if not nb - DESCRIPTOR_SKEW <= now < na + DESCRIPTOR_SKEW:
            raise EnvelopeError()
        if last_epoch is not None and epoch < last_epoch:
            raise EnvelopeError()
        return epoch, pub
    except EnvelopeError:
        raise
    except Exception:  # InvalidSignature, malformed did or key: all the same
        raise EnvelopeError() from None
