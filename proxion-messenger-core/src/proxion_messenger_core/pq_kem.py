"""Hybrid post-quantum key encapsulation: X-Wing (ML-KEM-768 + X25519).

Implements draft-connolly-cfrg-xwing-kem on the OpenSSL-backed ML-KEM in
``cryptography``. The browser uses the same construction (``web/pq-kem.js``);
both are checked against the IETF and NIST vectors in
``web/test-vectors/pq-kem.json``.

The shared secret stays safe if either ML-KEM-768 or X25519 holds.
"""

from __future__ import annotations

import hashlib
import os

from cryptography.hazmat.primitives.asymmetric import mlkem
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey

SEED_BYTES = 32
PUBLIC_KEY_BYTES = 1216
CIPHERTEXT_BYTES = 1120
SHARED_SECRET_BYTES = 32

_MLKEM_PUBLIC = 1184
_MLKEM_CIPHERTEXT = 1088
_LABEL = b"\\.//^\\"  # bytes 5c 2e 2f 2f 5e 5c


def _expand(seed: bytes) -> tuple[mlkem.MLKEM768PrivateKey, X25519PrivateKey]:
    if not isinstance(seed, (bytes, bytearray)) or len(seed) != SEED_BYTES:
        raise ValueError("Invalid X-Wing seed")
    expanded = hashlib.shake_256(bytes(seed)).digest(96)
    return mlkem.MLKEM768PrivateKey.from_seed_bytes(expanded[:64]), X25519PrivateKey.from_private_bytes(expanded[64:96])


def _raw(public_key: X25519PublicKey) -> bytes:
    from cryptography.hazmat.primitives import serialization

    return public_key.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def _combine(ss_m: bytes, ss_x: bytes, ct_x: bytes, pk_x: bytes) -> bytes:
    return hashlib.sha3_256(ss_m + ss_x + ct_x + pk_x + _LABEL).digest()


def keypair(seed: bytes | None = None) -> tuple[bytes, bytes]:
    """Return ``(secret_key, public_key)``; the secret key is the 32-byte seed."""
    seed = os.urandom(SEED_BYTES) if seed is None else bytes(seed)
    sk_m, sk_x = _expand(seed)
    return seed, sk_m.public_key().public_bytes_raw() + _raw(sk_x.public_key())


def encapsulate(public_key: bytes) -> tuple[bytes, bytes]:
    """Return ``(ciphertext, shared_secret)`` for ``public_key``."""
    if not isinstance(public_key, (bytes, bytearray)) or len(public_key) != PUBLIC_KEY_BYTES:
        raise ValueError("Invalid X-Wing public key")
    pk_m = mlkem.MLKEM768PublicKey.from_public_bytes(bytes(public_key[:_MLKEM_PUBLIC]))
    pk_x = bytes(public_key[_MLKEM_PUBLIC:])
    ss_m, ct_m = pk_m.encapsulate()
    ephemeral = X25519PrivateKey.generate()
    ct_x = _raw(ephemeral.public_key())
    ss_x = ephemeral.exchange(X25519PublicKey.from_public_bytes(pk_x))
    return ct_m + ct_x, _combine(ss_m, ss_x, ct_x, pk_x)


def decapsulate(ciphertext: bytes, secret_key: bytes) -> bytes:
    """Return the shared secret; a tampered ciphertext yields an unrelated one."""
    if not isinstance(ciphertext, (bytes, bytearray)) or len(ciphertext) != CIPHERTEXT_BYTES:
        raise ValueError("Invalid X-Wing ciphertext")
    sk_m, sk_x = _expand(secret_key)
    ct_m, ct_x = bytes(ciphertext[:_MLKEM_CIPHERTEXT]), bytes(ciphertext[_MLKEM_CIPHERTEXT:])
    ss_m = sk_m.decapsulate(ct_m)
    ss_x = sk_x.exchange(X25519PublicKey.from_public_bytes(ct_x))
    return _combine(ss_m, ss_x, ct_x, _raw(sk_x.public_key()))
