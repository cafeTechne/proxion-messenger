"""Device-signed X-Wing keys for native accounts.

Byte-identical to web/dmsig.js deviceXwingBytes: three length-prefixed (4-byte
big-endian) fields joined by "|", signed by the device's Ed25519 did:key. The
proof is "<did:key>|<standard base64 signature>". The signature says nothing
about accounts: delegation certs tie the device to one (see device_certs).
"""
from __future__ import annotations

import base64
import re

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .didkey import did_to_pub_key

DOMAIN = "proxion-device-kem-v2"
KEM_PUB_BYTES = 1665
XWING_PUB_BYTES = KEM_PUB_BYTES


def device_xwing_bytes(device: str, xwing_pub: str) -> bytes:
    parts = [p.encode() for p in (DOMAIN, device, xwing_pub)]
    return b"|".join(len(p).to_bytes(4, "big") + p for p in parts)


def _b64u_len(value: str) -> int:
    if not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        return -1
    try:
        return len(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)))
    except Exception:
        return -1


def verify_device_xwing(device: str, xwing_pub, proof) -> bool:
    """True when *proof* is *device*'s signature over its X-Wing key."""
    try:
        if not (isinstance(xwing_pub, str) and isinstance(proof, str) and len(proof) <= 512):
            return False
        if not device.startswith("did:key:") or _b64u_len(xwing_pub) != XWING_PUB_BYTES:
            return False
        signer, _, sig = proof.partition("|")
        if signer != device or not sig:
            return False
        pub = Ed25519PublicKey.from_public_bytes(did_to_pub_key(device))
        pub.verify(base64.b64decode(sig, validate=True), device_xwing_bytes(device, xwing_pub))
        return True
    except Exception:
        return False
