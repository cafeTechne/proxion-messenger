"""DPoP proof JWT generation and claim validation (RFC 9449)."""
from __future__ import annotations
import base64
import json
import time
import uuid
from collections import OrderedDict
from typing import Optional
from cryptography.hazmat.primitives.asymmetric.ec import (
    EllipticCurvePrivateKey, SECP256R1, generate_private_key, ECDSA,
)
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.backends import default_backend

# Maximum clock skew tolerated when validating iat (seconds)
_CLOCK_SKEW_S = 30


class DpopReplayCache:
    """In-memory jti replay cache with TTL-based eviction.

    Keeps jti values for *ttl* seconds (default 120) to detect replayed proofs
    within the validity window. Thread-safe via simple dict operations (GIL).

    Optionally backed by durable storage via hook callables.
    """

    def __init__(
        self,
        ttl: int = 120,
        seen_lookup=None,   # Callable[[str], bool]
        seen_record=None,   # Callable[[str], None]
        prune=None,         # Callable[[float], None]
    ) -> None:
        self._ttl = ttl
        self._seen: OrderedDict[str, float] = OrderedDict()
        self._seen_lookup = seen_lookup
        self._seen_record = seen_record
        self._prune = prune

def _b64url(data: bytes) -> str:
    """Encode bytes as base64url without padding."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _extract_dpop_nonce(www_authenticate: str) -> Optional[str]:
    """Extract the dpop-nonce value from a WWW-Authenticate header string.

    Returns the nonce string or None if not present.
    """
    import re as _re
    m = _re.search(r'nonce="([^"]+)"', www_authenticate, _re.IGNORECASE)
    return m.group(1) if m else None


def generate_ec_dpop_key() -> EllipticCurvePrivateKey:
    """Generate a fresh P-256 private key for ES256 DPoP proofs."""
    return generate_private_key(SECP256R1(), default_backend())


def make_dpop_proof_es256(
    ec_key: EllipticCurvePrivateKey,
    method: str,
    url: str,
    iat: Optional[int] = None,
    nonce: Optional[str] = None,
    access_token: Optional[str] = None,
) -> str:
    """Return a compact DPoP proof JWT signed with an EC P-256 key (ES256).

    CSS v7 rejects EdDSA DPoP proofs despite advertising EdDSA in the
    discovery document; ES256 works correctly. Use this for CSS interactions.
    """
    pub_numbers = ec_key.public_key().public_numbers()
    x = _b64url(pub_numbers.x.to_bytes(32, "big"))
    y = _b64url(pub_numbers.y.to_bytes(32, "big"))

    jwk = {"crv": "P-256", "kty": "EC", "x": x, "y": y}
    header = {"typ": "dpop+jwt", "alg": "ES256", "jwk": jwk}

    url_no_frag = url.split("#")[0]
    _iat = iat if iat is not None else int(time.time())
    payload = {
        "jti": str(uuid.uuid4()),
        "htm": method.upper(),
        "htu": url_no_frag,
        "iat": _iat,
        "exp": _iat + 60,
    }
    if nonce is not None:
        payload["nonce"] = nonce
    if access_token is not None:
        import hashlib as _hl
        payload["ath"] = _b64url(_hl.sha256(access_token.encode("ascii")).digest())

    b64_header = _b64url(json.dumps(header, separators=(",", ":")).encode())
    b64_payload = _b64url(json.dumps(payload, separators=(",", ":")).encode())
    signing_input = f"{b64_header}.{b64_payload}".encode("ascii")

    der_sig = ec_key.sign(signing_input, ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der_sig)
    raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")

    return f"{b64_header}.{b64_payload}.{_b64url(raw_sig)}"
