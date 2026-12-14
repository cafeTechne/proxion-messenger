"""CNSA 2.0 hybrid post-quantum KEM: MLKEM1024-P384 (draft-irtf-cfrg-concrete-hybrid-kems)."""
from __future__ import annotations

import hashlib
import os

from cryptography.hazmat.primitives.asymmetric import ec, mlkem
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

MLKEM1024_PUB_BYTES = 1568
MLKEM1024_CT_BYTES = 1568
P384_SCALAR_BYTES = 48
P384_POINT_BYTES = 97
MLKEM1024_P384_PUB_BYTES = MLKEM1024_PUB_BYTES + P384_POINT_BYTES  # 1665
MLKEM1024_P384_CT_BYTES = MLKEM1024_CT_BYTES + P384_POINT_BYTES    # 1665
MLKEM1024_P384_SEED_BYTES = 32
MLKEM1024_P384_SS_BYTES = 32

_LABEL = b"MLKEM1024-P384"
_P384_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFC7634D81F4372DDF581A0DB248B0A77AECEC196ACCC52973


def _expand_seed(seed: bytes) -> tuple[bytes, int]:
    if not isinstance(seed, (bytes, bytearray)) or len(seed) != MLKEM1024_P384_SEED_BYTES:
        raise ValueError("Invalid MLKEM1024-P384 seed")
    expanded = hashlib.shake_256(seed).digest(64 + P384_SCALAR_BYTES)
    scalar = int.from_bytes(expanded[64:], "big")
    if scalar == 0 or scalar >= _P384_N:
        raise ValueError("P-384 rejection sampling failed")
    return expanded[:64], scalar


def _combine(ss_pq: bytes, ss_ec: bytes, ct_ec: bytes, pk_ec: bytes) -> bytes:
    return hashlib.sha3_256(ss_pq + ss_ec + ct_ec + pk_ec + _LABEL).digest()


def kem1024_keypair(seed: bytes | None = None) -> tuple[bytes, bytes]:
    """Return `(public_key_1665B, seed_32B)` for MLKEM1024-P384."""
    sk_seed = os.urandom(MLKEM1024_P384_SEED_BYTES) if seed is None else bytes(seed)
    mlkem_seed, scalar = _expand_seed(sk_seed)
    mlkem_priv = mlkem.MLKEM1024PrivateKey.from_seed_bytes(mlkem_seed)
    ec_priv = ec.derive_private_key(scalar, ec.SECP384R1())
    pk_pq = mlkem_priv.public_key().public_bytes_raw()
    pk_ec = ec_priv.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    return pk_pq + pk_ec, sk_seed


def kem1024_encapsulate(public_key: bytes) -> tuple[bytes, bytes]:
    """Encapsulate to a 1665-byte MLKEM1024-P384 public key -> `(ciphertext_1665B, shared_secret_32B)`."""
    if not isinstance(public_key, (bytes, bytearray)) or len(public_key) != MLKEM1024_P384_PUB_BYTES:
        raise ValueError("Invalid MLKEM1024-P384 public key")
    pk_pq = bytes(public_key[:MLKEM1024_PUB_BYTES])
    pk_ec = bytes(public_key[MLKEM1024_PUB_BYTES:])
    mlkem_pk = mlkem.MLKEM1024PublicKey.from_public_bytes(pk_pq)
    ec_pk = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP384R1(), pk_ec)
    ss_pq, ct_pq = mlkem_pk.encapsulate()
    ec_eph = ec.generate_private_key(ec.SECP384R1())
    ct_ec = ec_eph.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    ss_ec = ec_eph.exchange(ec.ECDH(), ec_pk)
    return ct_pq + ct_ec, _combine(ss_pq, ss_ec, ct_ec, pk_ec)


def kem1024_decapsulate(cipher_text: bytes, secret_key: bytes) -> bytes:
    """Decapsulate a 1665-byte MLKEM1024-P384 ciphertext with the 32-byte seed."""
    if not isinstance(cipher_text, (bytes, bytearray)) or len(cipher_text) != MLKEM1024_P384_CT_BYTES:
        raise ValueError("Invalid MLKEM1024-P384 ciphertext")
    mlkem_seed, scalar = _expand_seed(bytes(secret_key))
    mlkem_priv = mlkem.MLKEM1024PrivateKey.from_seed_bytes(mlkem_seed)
    ec_priv = ec.derive_private_key(scalar, ec.SECP384R1())
    pk_ec = ec_priv.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    ct_pq = bytes(cipher_text[:MLKEM1024_CT_BYTES])
    ct_ec = bytes(cipher_text[MLKEM1024_CT_BYTES:])
    ss_pq = mlkem_priv.decapsulate(ct_pq)
    ec_ct_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP384R1(), ct_ec)
    ss_ec = ec_priv.exchange(ec.ECDH(), ec_ct_pub)
    return _combine(ss_pq, ss_ec, ct_ec, pk_ec)
