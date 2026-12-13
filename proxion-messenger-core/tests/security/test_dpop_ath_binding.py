"""Round 8: DPoP proof ath claim (RFC 9449 access token binding)."""
import base64
import hashlib
import json
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from proxion_messenger_core.dpop import _b64url


def _decode_jwt_payload(token: str) -> dict:
    parts = token.split(".")
    assert len(parts) == 3
    padded = parts[1] + "=" * (-len(parts[1]) % 4)
    return json.loads(base64.urlsafe_b64decode(padded))


def _key() -> Ed25519PrivateKey:
    return Ed25519PrivateKey.generate()


# ---------------------------------------------------------------------------
# make_dpop_proof without access_token (no ath claim)
# ---------------------------------------------------------------------------





# ---------------------------------------------------------------------------
# make_dpop_proof with access_token → ath claim included
# ---------------------------------------------------------------------------









# ---------------------------------------------------------------------------
# DpopSolidClient injects ath on resource requests
# ---------------------------------------------------------------------------

def test_dpop_solid_client_injects_ath():
    """DpopSolidClient._dynamic_headers must include ath in the DPoP proof."""
    from unittest.mock import MagicMock
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from proxion_messenger_core.css_auth import CssClientCredentials, DpopSolidClient
    from proxion_messenger_core.solid import SolidResolver

    key = Ed25519PrivateKey.generate()
    fake_token = "fake-access-token-xyz"

    from proxion_messenger_core.dpop import generate_ec_dpop_key
    creds = MagicMock(spec=CssClientCredentials)
    creds.identity_key = key
    creds._dpop_ec_key = generate_ec_dpop_key()
    creds.get_token.return_value = fake_token

    resolver = MagicMock(spec=SolidResolver)
    # The token+proof are attached only for same-origin pod requests, so the
    # resolver must report the pod origin the request targets.
    resolver.pod_base_url = "https://pod.example.com"
    client = DpopSolidClient(resolver, creds)

    headers = client._dynamic_headers("GET", "https://pod.example.com/resource")
    dpop_token = headers["DPoP"]

    payload = _decode_jwt_payload(dpop_token)
    expected_ath = _b64url(hashlib.sha256(fake_token.encode("ascii")).digest())
    assert payload.get("ath") == expected_ath
