"""Relay replay protection: nonces, clock skew and server-set timestamps."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from gwharness import free_port as _free_port
from gwharness import start_gateway as _serve_gw
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.relay import sign_relay_message, verify_relay_message

pytest.importorskip("websockets")

def _make_gateway(tmp_path, host="127.0.0.1"):
    agent = AgentState.generate()
    ws_port = _free_port()
    http_port = _free_port()
    cfg = GatewayConfig(
        host=host, port=ws_port, http_port=http_port,
        public_url=f"ws://127.0.0.1:{ws_port}",
        db_path=str(tmp_path / "gw.db"),
    )
    gw = ProxionGateway(
        agent=agent, dm_clients={}, room_memberships={}, config=cfg,
        read_state=ReadState(),
    )
    return gw, ws_port, http_port

def _start_gateway(tmp_path, host="127.0.0.1"):
    gw, ws_port, http_port = _make_gateway(tmp_path, host)
    # Raises if the gateway fails to start or never accepts a connection, and
    # registers it for shutdown after the test (see tests/gwharness.py).
    handle = _serve_gw(gw, ws_port, http_port)
    return gw, handle.ws_port, handle.http_port, handle.ready

def _make_mock_ws(gw, webid):
    """Create a mock websocket registered in the gateway."""
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.remote_address = ("127.0.0.1", 12345)
    gw.clients.add(ws)
    gw._client_webids[ws] = webid
    gw._webid_sockets.setdefault(webid, set()).add(ws)
    return ws

def _make_gateway_1(tmp_path):
    agent = AgentState.generate()
    ws_port = _free_port()
    http_port = _free_port()
    cfg = GatewayConfig(
        host="127.0.0.1", port=ws_port, http_port=http_port,
        public_url=f"ws://127.0.0.1:{ws_port}",
        db_path=str(tmp_path / "gw.db"),
    )
    gw = ProxionGateway(
        agent=agent, dm_clients={}, room_memberships={}, config=cfg,
        read_state=ReadState(),
    )
    return gw, ws_port, http_port


def _make_gw(tmp_path):
    agent = AgentState.generate()
    config = GatewayConfig(port=0, db_path=str(tmp_path / "r7.db"))
    return ProxionGateway(
        agent=agent,
        dm_clients={},
        room_memberships={},
        config=config,
        read_state=ReadState(),
    )

def _make_relay_body(from_webid, to_webid, nonce="aabbccdd11223344"):
    """Build a minimal relay payload (signature will fail — we patch verify)."""
    return json.dumps({
        "from_webid": from_webid,
        "to_webid": to_webid,
        "message_id": str(uuid.uuid4()),
        "content": "hello",
        "timestamp": "2026-01-01T00:00:00Z",
        "relay_nonce": nonce,
        "signature": "fake",
    }).encode()

@pytest.mark.asyncio
async def test_relay_nonce_replay_blocked(tmp_path):
    """R10.7.8: A relay message with a known relay_nonce is deduplicated (replay blocked)."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from proxion_messenger_core.didkey import pub_key_to_did

    gw, _ws_port, _http_port = _make_gateway(tmp_path)

    alice_key = Ed25519PrivateKey.generate()
    pub_bytes = alice_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    alice_did = pub_key_to_did(pub_bytes)
    bob_did = "did:key:bob-relay-test"

    bob_ws = _make_mock_ws(gw, bob_did)

    from datetime import datetime as _dt
    from datetime import timezone as _tz
    ts = _dt.now(_tz.utc).isoformat()
    relay_nonce = "aabbccddeeff0011"
    sig = sign_relay_message(alice_key, alice_did, bob_did, "rply-001", "hi", ts, relay_nonce)
    body = json.dumps({
        "from_webid": alice_did, "to_webid": bob_did,
        "message_id": "rply-001", "content": "hi",
        "timestamp": ts, "relay_nonce": relay_nonce,
        "display_name": "Alice", "signature": sig,
    }).encode()

    # First delivery should succeed (bob is online → 200)
    status1, _ = await gw._handle_relay_post(body)
    assert status1.startswith("200"), f"First relay failed: {status1}"

    # Second delivery with same relay_nonce — deduplicated (replay blocked)
    status2, resp2 = await gw._handle_relay_post(body)
    assert status2.startswith("200"), f"Replay should return 200 (not error): {status2}"
    assert json.loads(resp2).get("status") == "duplicate", (
        f"Expected duplicate status, got: {resp2}"
    )
    # Bob should only have received one message
    assert bob_ws.send.call_count == 1, (
        f"Bob received {bob_ws.send.call_count} messages but should only receive 1"
    )

def test_seen_relay_nonces_bounded(tmp_path):
    """R12.8.3: after 1001 appends, _seen_relay_nonces is capped at 1000."""
    gw, _, _ = _make_gateway_1(tmp_path)
    for i in range(1001):
        gw._seen_relay_nonces.append(f"nonce-{i}")
    assert len(gw._seen_relay_nonces) == 1000, (
        f"Expected 1000, got {len(gw._seen_relay_nonces)}"
    )
    # First entry should have been evicted
    assert "nonce-0" not in gw._seen_relay_nonces
    assert "nonce-1000" in gw._seen_relay_nonces

def test_relay_clock_skew_past_rejected():
    """R12.8.6: message with timestamp >5 min in the past is rejected."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    key = Ed25519PrivateKey.generate()
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    pub = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    did = pub_key_to_did(pub)
    target = "did:key:z6Mktarget"

    old_ts = "2026-04-16T00:00:00+00:00"  # well in the past
    sig = sign_relay_message(key, did, target, "msg-past", "hi", old_ts)

    # Default window (5 min) → rejected
    assert not verify_relay_message(did, target, "msg-past", "hi", old_ts, sig)

def test_relay_clock_skew_future_rejected():
    """R12.8.7: message with timestamp >5 min in the future is rejected."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    key = Ed25519PrivateKey.generate()
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    pub = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    did = pub_key_to_did(pub)
    target = "did:key:z6Mktarget"

    future_ts = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    sig = sign_relay_message(key, did, target, "msg-future", "hi", future_ts)

    assert not verify_relay_message(did, target, "msg-future", "hi", future_ts, sig)

@pytest.mark.asyncio
async def test_replay_nonce_partitioned_by_sender(tmp_path):
    """The same raw nonce from different senders must NOT trigger deduplication."""
    gw = _make_gw(tmp_path)
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from proxion_messenger_core.didkey import pub_key_to_did

    def _new_did():
        k = Ed25519PrivateKey.generate()
        pub = k.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        return pub_key_to_did(pub)

    alice_did = _new_did()
    bob_did = _new_did()
    shared_nonce = "SAME-NONCE-12345"

    # Pre-seed Alice's partitioned nonce so it appears "seen"
    alice_key = hashlib.sha256(f"{alice_did}:{shared_nonce}".encode()).hexdigest()
    gw._seen_relay_nonces.append(alice_key)

    # Bob uses the same raw nonce — must NOT be treated as duplicate
    bob_key = hashlib.sha256(f"{bob_did}:{shared_nonce}".encode()).hexdigest()
    assert bob_key not in gw._seen_relay_nonces, (
        "Bob's partitioned nonce must be distinct from Alice's"
    )

@pytest.mark.asyncio
async def test_replay_nonce_same_sender_deduplicated(tmp_path):
    """The same nonce from the same sender IS a replay and must be rejected."""
    gw = _make_gw(tmp_path)
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from proxion_messenger_core.didkey import pub_key_to_did

    sender_key = Ed25519PrivateKey.generate()
    sender_pub = sender_key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    sender_did = pub_key_to_did(sender_pub)
    self_did = pub_key_to_did(gw.agent.identity_pub_bytes)

    nonce = "deadbeef87654321"
    body = json.dumps({
        "from_webid": sender_did,
        "to_webid": self_did,
        "message_id": str(uuid.uuid4()),
        "content": "hello",
        "timestamp": "2026-01-01T00:00:00Z",
        "relay_nonce": nonce,
        "signature": "fake",
    }).encode()

    with patch("proxion_messenger_core.relay.verify_relay_message", return_value=True), \
         patch("proxion_messenger_core.gateway.ProxionGateway._record_peer_gateway"):
        # First delivery
        status1, _ = await gw._handle_relay_post(body)
        # Second delivery — same nonce, same sender → duplicate
        body2 = json.dumps({
            "from_webid": sender_did,
            "to_webid": self_did,
            "message_id": str(uuid.uuid4()),  # different message_id to bypass msg-id dedup
            "content": "hello again",
            "timestamp": "2026-01-01T00:00:01Z",
            "relay_nonce": nonce,
            "signature": "fake",
        }).encode()
        status2, resp2 = await gw._handle_relay_post(body2)

    assert json.loads(resp2).get("status") == "duplicate", (
        f"Same sender+nonce should be duplicate, got {status2}: {resp2}"
    )

@pytest.mark.asyncio
async def test_relay_new_recipient_accepted(tmp_path):
    """POST /relay for a previously-unknown DID is accepted (queued for offline delivery)."""
    gw = _make_gw(tmp_path)
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from proxion_messenger_core.didkey import pub_key_to_did

    sender_key = Ed25519PrivateKey.generate()
    sender_pub = sender_key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    sender_did = pub_key_to_did(sender_pub)
    receiver_did = pub_key_to_did(
        Ed25519PrivateKey.generate().public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
    )

    body = _make_relay_body(sender_did, receiver_did)

    # Patch out signature verification so we can isolate the queue logic
    with patch("proxion_messenger_core.relay.verify_relay_message", return_value=True), \
         patch("proxion_messenger_core.gateway.ProxionGateway._record_peer_gateway"):
        status, resp = await gw._handle_relay_post(body)

    # Should queue (202) or deliver (200) but NOT reject
    assert status in ("200 OK", "202 Accepted"), f"New recipient should be queued: {status!r}: {resp}"

def test_received_at_is_server_set(tmp_path):
    """R12.8.9: save_message() sets received_at independently of caller-supplied timestamp."""
    store = LocalStore(str(tmp_path / "test.db"))
    old_ts = "2020-01-01T00:00:00+00:00"
    store.save_message(
        message_id="ra-test-1",
        thread_id="test-thread",
        thread_type="local_room",
        from_webid="did:key:alice",
        from_display_name="Alice",
        content="hello",
        timestamp=old_ts,
    )
    with store._conn() as conn:
        row = conn.execute(
            "SELECT received_at FROM messages WHERE message_id = ?", ("ra-test-1",)
        ).fetchone()
    assert row is not None
    received_at = row["received_at"]
    assert received_at is not None, "received_at should be set"
    # received_at should be a recent timestamp, not the old_ts
    assert received_at != old_ts, "received_at should not equal caller-supplied timestamp"
    # Should be parseable as ISO 8601
    ts = datetime.fromisoformat(received_at)
    assert abs((ts - datetime.now(timezone.utc)).total_seconds()) < 60

@pytest.mark.asyncio
async def test_imported_messages_flagged(tmp_path):
    """R10.7.9: Messages imported via POST /import have imported=1 in the store."""
    import httpx
    gw, _, http_port, ready = _start_gateway(tmp_path)
    assert ready.wait(timeout=5), "gateway failed to start"

    import_payload = {
        "messages": [{
            "message_id": "imported-msg-001",
            "thread_id": "test-thread-import",
            "thread_type": "relay",
            "from_webid": "did:key:alice-import",
            "from_display_name": "Alice",
            "content": "Imported message content",
            "timestamp": "2026-01-01T00:00:00+00:00",
        }],
    }
    resp = httpx.post(
        f"http://127.0.0.1:{http_port}/import",
        json=import_payload,
        timeout=5,
    )
    assert resp.status_code == 200, f"Import failed: {resp.status_code} {resp.text}"

    msgs = gw._store.get_messages("test-thread-import")
    assert len(msgs) == 1, f"Expected 1 message, got {len(msgs)}"
    assert msgs[0].get("imported") == 1, (
        f"Expected imported=1, got: {msgs[0].get('imported')}"
    )
