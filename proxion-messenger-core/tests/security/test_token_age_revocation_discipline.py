"""R10: Token age and revocation discipline tests for CssClientCredentials."""
import time
import pytest
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from proxion_messenger_core.css_auth import CssClientCredentials


@pytest.fixture
def creds():
    return CssClientCredentials(
        css_base_url="http://css.example.com",
        client_id="test-client",
        client_secret="secret",
        identity_key=Ed25519PrivateKey.generate(),
    )


def test_token_forced_refresh_after_max_age(creds, monkeypatch):
    """Token should be force-refreshed when age exceeds PROXION_MAX_TOKEN_AGE_S."""
    monkeypatch.setenv("PROXION_MAX_TOKEN_AGE_S", "10")
    fetch_calls = []

    def _mock_fetch(scope="pod_rw"):
        fetch_calls.append(scope)
        return ("fresh_token", 3600)

    with patch.object(creds, "fetch_access_token", side_effect=_mock_fetch):
        creds.get_token("pod_rw")  # initial fetch
        assert len(fetch_calls) == 1
        # Simulate token being 11 seconds old
        creds._token_issued_at["pod_rw"] = time.time() - 11
        creds.get_token("pod_rw")  # should force-refresh due to age
        assert len(fetch_calls) == 2








def test_issued_at_tracked_on_fetch(creds, monkeypatch):
    """issued_at should be set when a token is first fetched."""
    monkeypatch.setenv("PROXION_MAX_TOKEN_AGE_S", "9999")

    def _mock_fetch(scope="pod_rw"):
        return ("tok", 3600)

    with patch.object(creds, "fetch_access_token", side_effect=_mock_fetch):
        before = time.time()
        creds.get_token("pod_rw")
        after = time.time()
        issued = creds._token_issued_at.get("pod_rw", 0)
        assert before <= issued <= after
