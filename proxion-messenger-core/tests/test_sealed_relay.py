"""Tests: seal_relay_payload / unseal_relay_payload round-trip."""
from __future__ import annotations
import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
import base64

from proxion_messenger_core.sealed_relay import seal_relay_payload, unseal_relay_payload


def _keypair():
    priv = X25519PrivateKey.generate()
    priv_bytes = priv.private_bytes_raw()
    pub_b64 = base64.urlsafe_b64encode(priv.public_key().public_bytes_raw()).rstrip(b"=").decode()
    return priv_bytes, pub_b64


def test_seal_unseal_roundtrip():
    """seal then unseal with matching keys recovers original payload."""
    priv_bytes, pub_b64 = _keypair()
    payload = {"from_webid": "did:key:zA", "content": "hello", "message_id": "m1"}
    sealed = seal_relay_payload(payload, pub_b64)
    recovered = unseal_relay_payload(sealed, priv_bytes)
    assert recovered == payload


def test_seal_wrong_key_fails():
    """unseal with wrong private key raises ValueError."""
    _, pub_b64 = _keypair()
    wrong_priv_bytes, _ = _keypair()
    payload = {"from_webid": "did:key:zA", "content": "secret"}
    sealed = seal_relay_payload(payload, pub_b64)
    with pytest.raises(ValueError):
        unseal_relay_payload(sealed, wrong_priv_bytes)


def test_seal_truncated_payload_fails():
    """unseal raises ValueError for truncated sealed payload."""
    priv_bytes, _ = _keypair()
    with pytest.raises(ValueError):
        unseal_relay_payload("AAAA", priv_bytes)


def test_sealed_payload_is_opaque_string():
    """sealed payload contains no plaintext from the original dict."""
    _, pub_b64 = _keypair()
    payload = {"from_webid": "alice@secret.com", "content": "classified"}
    sealed = seal_relay_payload(payload, pub_b64)
    # sealed should be base64url and NOT contain plaintext
    assert "alice@secret.com" not in sealed
    assert "classified" not in sealed


def test_seal_different_nonces_each_call():
    """Two seals of the same payload produce different ciphertexts (random nonce)."""
    _, pub_b64 = _keypair()
    payload = {"from_webid": "did:key:zA", "content": "same"}
    sealed1 = seal_relay_payload(payload, pub_b64)
    sealed2 = seal_relay_payload(payload, pub_b64)
    assert sealed1 != sealed2


def test_cnsa2_relay_seal_round_trip():
    import os
    from proxion_messenger_core.pq_kem import kem1024_keypair
    seed = os.urandom(32)
    pub, _ = kem1024_keypair(seed)
    pub_b64 = base64.urlsafe_b64encode(pub).rstrip(b"=").decode()
    payload = {"from_webid": "did:key:zAlice", "content": "pq-relay"}
    sealed = seal_relay_payload(payload, pub_b64)
    assert unseal_relay_payload(sealed, seed) == payload
    with pytest.raises(ValueError):
        unseal_relay_payload(sealed, os.urandom(32))


def test_gateway_derives_and_advertises_pq_seal_pub(tmp_path):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    agent = AgentState.generate()
    gw = ProxionGateway(agent, {}, {}, GatewayConfig(db_path=str(tmp_path / "gw.db")), ReadState())
    info = gw._build_discovery_data()
    pq_pub = info.get("pq_seal_pub")
    assert isinstance(pq_pub, str) and len(pq_pub) == 2220
    payload = {"from_webid": "did:key:zSender", "content": "sealed-pq"}
    sealed = seal_relay_payload(payload, pq_pub)
    assert unseal_relay_payload(sealed, gw._own_x25519_priv, pq_seed=gw._own_pq_seal_seed) == payload
