"""Tests for fetch_oidc_token_endpoint in discovery.py."""
import json
from unittest.mock import patch, MagicMock



def _mock_safe_get(body: dict):
    return patch(
        "proxion_messenger_core.discovery.safe_get",
        return_value=json.dumps(body).encode(),
    )




class TestFetchAccessTokenUsesDiscoveredEndpoint:
    def test_uses_token_endpoint_url_field(self):
        from proxion_messenger_core.css_auth import CssClientCredentials
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        key = Ed25519PrivateKey.generate()
        creds = CssClientCredentials(
            css_base_url="https://pod.example",
            client_id="id",
            client_secret="secret",
            identity_key=key,
            token_endpoint_url="https://auth.example/custom/token",
        )
        r200 = MagicMock()
        r200.status_code = 200
        r200.headers = {}
        r200.raise_for_status = MagicMock()
        r200.json = MagicMock(return_value={"access_token": "tok", "expires_in": 3600})

        with patch("httpx.post", return_value=r200) as mock_post:
            token, _ = creds.fetch_access_token()

        assert mock_post.call_args[0][0] == "https://auth.example/custom/token"
        assert token == "tok"

    def test_defaults_to_oidc_token_path_without_override(self):
        from proxion_messenger_core.css_auth import CssClientCredentials
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        key = Ed25519PrivateKey.generate()
        creds = CssClientCredentials(
            css_base_url="https://pod.example",
            client_id="id",
            client_secret="secret",
            identity_key=key,
        )
        r200 = MagicMock()
        r200.status_code = 200
        r200.headers = {}
        r200.raise_for_status = MagicMock()
        r200.json = MagicMock(return_value={"access_token": "t2", "expires_in": 1800})

        with patch("httpx.post", return_value=r200) as mock_post:
            creds.fetch_access_token()

        assert mock_post.call_args[0][0] == "https://pod.example/.oidc/token"
