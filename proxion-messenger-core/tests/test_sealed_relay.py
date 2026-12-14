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


@pytest.mark.asyncio
async def test_gateway_http_unseals_cnsa2_sealed_dm(tmp_path):
    import json
    import time
    from proxion_messenger_core.didkey import pub_key_to_did
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    from proxion_messenger_core.relay import sign_relay_message

    sender = AgentState.generate()
    sender_did = pub_key_to_did(sender.identity_pub_bytes)
    receiver = AgentState.generate()
    receiver_did = pub_key_to_did(receiver.identity_pub_bytes)
    gw = ProxionGateway(receiver, {}, {}, GatewayConfig(db_path=str(tmp_path / "rx.db")), ReadState())
    gw._store.save_relationship(
        {"certificate_id": "cert-pq-1", "subject": sender.identity_pub_bytes.hex()},
        peer_did=sender_did, owner_webid=receiver_did,
    )

    pq_pub = gw._build_discovery_data()["pq_seal_pub"]
    ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    msg_id, nonce, content = "msg-pq-seal-1", "abcdef1234567890", "hello-pq-seal"
    sig = sign_relay_message(sender.identity_key, sender_did, receiver_did, msg_id, content, ts, nonce)
    inner = {
        "from_webid": sender_did, "to_webid": receiver_did, "message_id": msg_id,
        "content": content, "timestamp": ts, "relay_nonce": nonce, "signature": sig,
    }
    sealed = seal_relay_payload(inner, pq_pub)
    assert gw._own_pq_seal_seed is not None
    status, body = await gw._handle_relay_post(json.dumps({
        "content_type": "sealed_dm", "to_webid": receiver_did, "sealed_payload": sealed,
    }).encode())
    assert status == "202 Accepted", body
    rows = gw._store.get_messages("cert-pq-1", limit=10)
    assert any(r["message_id"] == msg_id and r["content"] == content for r in rows)
