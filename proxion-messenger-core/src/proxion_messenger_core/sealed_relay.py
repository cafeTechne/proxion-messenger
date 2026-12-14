"""Gateway-to-gateway sealed relay encryption.

Wraps the relay payload so `from_webid` is hidden from HTTP intermediaries.
The receiving gateway decrypts with its X25519 private key; the sender is
revealed only to the receiving gateway.

Wire format (sealed_payload field value):
    base64url( ephemeral_pub_32 || nonce_12 || chacha20poly1305(json_payload) )
"""
from __future__ import annotations

import base64
import json
import os

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.hashes import SHA256, SHA384
from cryptography.hazmat.primitives.ciphers.aead import AESGCM, ChaCha20Poly1305

from .pq_kem import (
    MLKEM1024_P384_CT_BYTES,
    MLKEM1024_P384_PUB_BYTES,
    kem1024_decapsulate,
    kem1024_encapsulate,
)

_INFO = b"proxion-relay-seal-v1"
_INFO_V2 = b"proxion-relay-seal-v2"
_MAGIC_V2 = b"PXR2"


def seal_relay_payload(payload: dict, peer_x25519_pub_b64: str) -> str:
    """Encrypt *payload* for the peer gateway identified by its X25519 (32 B) or
    MLKEM1024-P384 (1665 B) public key.
    """
    pad = "=" * (-len(peer_x25519_pub_b64) % 4)
    peer_pub_bytes = base64.urlsafe_b64decode(peer_x25519_pub_b64 + pad)
    plaintext = json.dumps(payload).encode()
    nonce = os.urandom(12)

    if len(peer_pub_bytes) == MLKEM1024_P384_PUB_BYTES:
        kem_ct, shared = kem1024_encapsulate(peer_pub_bytes)
        key = HKDF(SHA384(), 32, salt=None, info=_INFO_V2).derive(shared)
        ct = AESGCM(key).encrypt(nonce, plaintext, _MAGIC_V2 + kem_ct)
        raw = _MAGIC_V2 + kem_ct + nonce + ct
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    peer_pub = X25519PublicKey.from_public_bytes(peer_pub_bytes)
    ephemeral_priv = X25519PrivateKey.generate()
    ephemeral_pub_bytes = ephemeral_priv.public_key().public_bytes_raw()
    shared = ephemeral_priv.exchange(peer_pub)
    key = HKDF(SHA256(), 32, salt=None, info=_INFO).derive(shared)
    ct = ChaCha20Poly1305(key).encrypt(nonce, plaintext, None)
    raw = ephemeral_pub_bytes + nonce + ct
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def unseal_relay_payload(sealed: str, own_x25519_priv_bytes: bytes, *, pq_seed: bytes | None = None) -> dict:
    """Decrypt a sealed relay payload using the gateway's X25519 key or 32-byte
    MLKEM1024-P384 seed.
    """
    try:
        pad = "=" * (-len(sealed) % 4)
        raw = base64.urlsafe_b64decode(sealed + pad)
        if raw.startswith(_MAGIC_V2) and len(raw) >= 4 + MLKEM1024_P384_CT_BYTES + 12 + 16:
            kem_ct = raw[4:4 + MLKEM1024_P384_CT_BYTES]
            nonce = raw[4 + MLKEM1024_P384_CT_BYTES:4 + MLKEM1024_P384_CT_BYTES + 12]
            ct = raw[4 + MLKEM1024_P384_CT_BYTES + 12:]
            shared = kem1024_decapsulate(kem_ct, pq_seed if pq_seed is not None else own_x25519_priv_bytes)
            key = HKDF(SHA384(), 32, salt=None, info=_INFO_V2).derive(shared)
            plaintext = AESGCM(key).decrypt(nonce, ct, _MAGIC_V2 + kem_ct)
            return json.loads(plaintext)

        if len(raw) < 44:
            raise ValueError("sealed payload too short")
        ephemeral_pub_bytes = raw[:32]
        nonce = raw[32:44]
        ct = raw[44:]

        own_priv = X25519PrivateKey.from_private_bytes(own_x25519_priv_bytes)
        ephemeral_pub = X25519PublicKey.from_public_bytes(ephemeral_pub_bytes)
        shared = own_priv.exchange(ephemeral_pub)
        key = HKDF(SHA256(), 32, salt=None, info=_INFO).derive(shared)

        chacha = ChaCha20Poly1305(key)
        plaintext = chacha.decrypt(nonce, ct, None)
        return json.loads(plaintext)
    except Exception as exc:
        raise ValueError(f"unseal failed: {exc}") from exc
