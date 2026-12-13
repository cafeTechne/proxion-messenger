"""Per-device identity helpers.

Each device generates an Ed25519 keypair and proves ownership via an
attestation signature over (owner_webid, device_id, timestamp).
The gateway verifies the attestation before storing the device record.
"""
from __future__ import annotations

import base64

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey


def _attest_message(owner_webid: str, device_id: str, timestamp: float) -> bytes:
    """Canonical byte string to sign/verify for a device attestation."""
    parts = [owner_webid.encode(), device_id.encode(), str(int(timestamp)).encode()]
    return b"|".join(len(p).to_bytes(2, "big") + p for p in parts)


def verify_device_attestation(
    pub_b64: str,
    owner_webid: str,
    device_id: str,
    timestamp: float,
    sig_b64: str,
) -> bool:
    """Verify an attestation signature. Returns False on any failure."""
    try:
        pub = Ed25519PublicKey.from_public_bytes(base64.b64decode(pub_b64))
        sig = base64.b64decode(sig_b64)
        msg = _attest_message(owner_webid, device_id, timestamp)
        pub.verify(sig, msg)
        return True
    except (InvalidSignature, Exception):
        return False
