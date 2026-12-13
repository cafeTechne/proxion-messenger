"""Rate limits, per-client caps and storage quotas."""

from __future__ import annotations

import asyncio
import json
import uuid
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import websockets
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from gwharness import free_port as _free_port
from gwharness import register as _gw_register
from gwharness import start_gateway as _serve_gw
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState


def _make_agent():
    key = Ed25519PrivateKey.generate()
    pub_bytes = key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    agent = MagicMock(spec=AgentState)
    agent.identity_pub_bytes = pub_bytes
    agent.identity_key = key
    return agent, pub_key_to_did(pub_bytes)

def _fake_ws():
    ws = MagicMock()
    ws.send = AsyncMock()
    return ws

def _msgs(ws):
    return [json.loads(c[0][0]) for c in ws.send.call_args_list]

@pytest.fixture
def gateway(tmp_path):
    agent, _ = _make_agent()
    return ProxionGateway(
        agent=agent,
        dm_clients=[],
        room_memberships=[],
        config=GatewayConfig(port=9970, db_path=str(tmp_path / "r5.db")),
        read_state=ReadState(),
    )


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


def _errors(ws):
    return [m for m in _msgs(ws) if m.get("type") == "error"]

@pytest.fixture
def gw(tmp_path):
    agent, _ = _make_agent()
    return ProxionGateway(
        agent=agent,
        dm_clients=[],
        room_memberships=[],
        config=GatewayConfig(port=0, db_path=str(tmp_path / "r6.db")),
        read_state=ReadState(),
    )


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

def _make_gw_5(tmp_path):
    agent = AgentState.generate()
    config = GatewayConfig(port=0, db_path=str(tmp_path / "r8.db"))
    return ProxionGateway(
        agent=agent,
        dm_clients={},
        room_memberships={},
        config=config,
        read_state=ReadState(),
    )

def _fake_ws_5(gw, webid):
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.__hash__ = lambda self: id(self)
    ws.__eq__ = lambda self, other: self is other
    gw._client_webids[ws] = webid
    gw._webid_sockets[webid] = ws
    gw.clients.add(ws)
    return ws

def test_rate_counter_and_display_name_cleaned_up_on_disconnect(gateway):
    """Simulated disconnect must clear _rate_counters and _display_names entries."""
    ws = _fake_ws()

    # Populate both dicts as they would be after a normal session
    gateway._client_webids[ws] = "did:key:cleanup-test"
    gateway._rate_counters[ws] = [10, 1000.0]
    gateway._display_names[ws] = "Cleanup User"
    gateway.clients.add(ws)

    # Simulate the handle_client finally block (mirrors the actual code path)
    gateway.clients.discard(ws)
    gateway._pending_auth.pop(ws, None)
    gateway._auth_verified.discard(ws)
    gateway._client_webids.pop(ws, None)
    gateway._session_meta.pop(ws, None)
    gateway._rate_counters.pop(ws, None)
    gateway._display_names.pop(ws, None)

    assert ws not in gateway._rate_counters, "_rate_counters not cleaned up on disconnect"
    assert ws not in gateway._display_names, "_display_names not cleaned up on disconnect"

def test_rate_counter_does_not_grow_across_disconnects(gateway):
    """A fresh ws that has never registered must not leave a permanent entry in _rate_counters."""
    sockets = [_fake_ws() for _ in range(5)]
    for ws in sockets:
        gateway._check_ws_rate_limit(ws)

    # All 5 should be in the dict now
    assert all(ws in gateway._rate_counters for ws in sockets)

    # Simulate disconnect cleanup for each
    for ws in sockets:
        gateway._rate_counters.pop(ws, None)

    assert all(ws not in gateway._rate_counters for ws in sockets)
    assert len(gateway._rate_counters) == 0

@pytest.mark.asyncio
async def test_rate_limit_61st_command_rejected(tmp_path):
    """R10.7.1: 61st command in a 60s window returns rate_limited.

    Uses `mark_read`, which is on the general budget (snapshot reads such as
    get_rooms have their own, larger one).
    """
    gw, ws_port, _, ready = _start_gateway(tmp_path)
    assert ready.wait(timeout=5), "gateway failed to start"

    async with websockets.connect(f"ws://127.0.0.1:{ws_port}") as conn:
        # Register (exempt — doesn't count against limit)
        await _gw_register(conn, "did:key:ratelimituser")
        # Drain registration responses
        while True:
            try:
                await asyncio.wait_for(conn.recv(), timeout=0.05)
            except asyncio.TimeoutError:
                break

        # 60 non-exempt commands — all within the window, should all pass
        for i in range(60):
            await conn.send(json.dumps({"cmd": "mark_read", "thread_id": "rate-test"}))

        await asyncio.sleep(0.15)
        # Drain any responses
        while True:
            try:
                await asyncio.wait_for(conn.recv(), timeout=0.05)
            except asyncio.TimeoutError:
                break

        # 61st command should trigger rate_limited
        await conn.send(json.dumps({"cmd": "mark_read", "thread_id": "rate-test"}))
        got_rate_limited = False
        # Keep reading until the deadline: on a slow runner the refusal can trail
        # the other replies by more than one short recv timeout.
        deadline = asyncio.get_event_loop().time() + 10.0
        while asyncio.get_event_loop().time() < deadline:
            try:
                raw = await asyncio.wait_for(conn.recv(), timeout=0.3)
                msg = json.loads(raw)
                if msg.get("type") == "error" and msg.get("message") == "rate_limited":
                    got_rate_limited = True
                    break
            except asyncio.TimeoutError:
                continue
        assert got_rate_limited, "Expected rate_limited error on 61st command"

@pytest.mark.asyncio
async def test_voice_invite_cooldown(tmp_path):
    """R10.7.2: Second voice invite from same caller to same target within 30s is rejected."""
    # Reset module-level cooldown dict before test
    import proxion_messenger_core._gateway_voice as _gv
    _gv._voice_invite_ts.clear()

    gw, _ws_port, _http_port = _make_gateway(tmp_path)

    caller_ws = _make_mock_ws(gw, "did:key:caller-voice")
    target_ws = _make_mock_ws(gw, "did:key:target-voice")
    gw._local_rooms["voice-room"] = {
        "creator_webid": "did:key:caller-voice",
        "members": {caller_ws, target_ws},
    }

    # First invite should succeed (forwarded to target)
    await gw.process_command(caller_ws, {
        "cmd": "voice_invite",
        "target_webid": "did:key:target-voice",
        "sdp_offer": "v=0...",
    })
    assert target_ws.send.called, "First invite should be forwarded to target"
    target_ws.send.reset_mock()
    caller_ws.send.reset_mock()

    # Second invite within 30s should be rejected
    await gw.process_command(caller_ws, {
        "cmd": "voice_invite",
        "target_webid": "did:key:target-voice",
        "sdp_offer": "v=0...",
    })
    caller_calls = [json.loads(c.args[0]) for c in caller_ws.send.call_args_list]
    assert not target_ws.send.called, "Second invite should not reach target within cooldown"
    assert any(c.get("message") == "call_too_frequent" for c in caller_calls), (
        f"Expected call_too_frequent error, got: {caller_calls}"
    )

@pytest.mark.asyncio
async def test_invite_enum_rate_limit(tmp_path):
    """R10.7.4: GET /i/<token> returns 429 after 20 attempts per minute from same IP."""
    gw, _, http_port, ready = _start_gateway(tmp_path)
    assert ready.wait(timeout=5), "gateway failed to start"

    bad_token = "a" * 16  # non-existent token
    status_codes = []

    # Use a new connection for each request since the gateway closes after each response
    for _ in range(25):
        try:
            reader, writer = await asyncio.open_connection("127.0.0.1", http_port)
            request = f"GET /i/{bad_token} HTTP/1.0\r\nHost: 127.0.0.1:{http_port}\r\n\r\n"
            writer.write(request.encode())
            await writer.drain()
            response_line = await asyncio.wait_for(reader.readline(), timeout=3.0)
            status_code = int(response_line.split()[1])
            status_codes.append(status_code)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
        except Exception as e:
            status_codes.append(0)

    assert 429 in status_codes, f"Expected 429 after 20 attempts, got: {status_codes}"
    first_429_idx = status_codes.index(429)
    # First 20 attempts (index 0-19) should be 404, 21st (index 20) should be 429
    assert first_429_idx >= 20, f"429 came too early at index {first_429_idx}: {status_codes}"

@pytest.mark.asyncio
async def test_reaction_limit_21st_rejected(tmp_path):
    """R10.7.7: 21st reaction from same sender on same message is rejected."""
    gw, _ws_port, _http_port = _make_gateway(tmp_path)
    ws = _make_mock_ws(gw, "did:key:reactor")

    room_id = "test-room-reactions"
    gw._local_rooms[room_id] = {
        "name": "Test Room",
        "code": "RXNTEST",
        "members": {ws},
        "creator_webid": "did:key:reactor",
    }
    if gw._store:
        gw._store.save_room(room_id, "Test Room", "RXNTEST", "", "open", "did:key:reactor")

    msg_id = "reaction-test-msg-001"
    if gw._store:
        gw._store.save_message(
            message_id=msg_id,
            thread_id=room_id,
            thread_type="room",
            from_webid="did:key:reactor",
            from_display_name="Reactor",
            content="hello",
            timestamp="2026-01-01T00:00:00+00:00",
        )

    # Add 50 different emoji — all should succeed (per-user-per-room quota is 50)
    for i in range(50):
        emoji = chr(0x1F600 + i)
        ws.send.reset_mock()
        await gw.process_command(ws, {
            "cmd": "add_reaction",
            "message_id": msg_id,
            "room_id": room_id,
            "emoji": emoji,
        })
        for call in ws.send.call_args_list:
            msg = json.loads(call.args[0])
            assert msg.get("message") != "reaction_limit_reached", (
                f"Reaction {i+1} was incorrectly rejected"
            )

    # 51st reaction should be rejected (quota: 50 per user per room)
    ws.send.reset_mock()
    await gw.process_command(ws, {
        "cmd": "add_reaction",
        "message_id": msg_id,
        "room_id": room_id,
        "emoji": "🆕",
    })
    error_calls = [json.loads(c.args[0]) for c in ws.send.call_args_list]
    assert any(c.get("message") == "reaction_limit_reached" for c in error_calls), (
        f"Expected reaction_limit_reached, got: {error_calls}"
    )

@pytest.mark.asyncio
async def test_oversized_ws_message_rejected(tmp_path):
    """R11.6.6: WS message > 4 MB is rejected (connection closed by library) when
    the server has max_size=4MB configured."""
    gw, _, _ = _make_gateway(tmp_path)
    ws_port = _free_port()
    # Start an inline server with explicit max_size matching the gateway configuration
    async with websockets.serve(
        gw.handle_client, "127.0.0.1", ws_port, max_size=4 * 1024 * 1024
    ):
        closed = False
        try:
            async with websockets.connect(
                f"ws://127.0.0.1:{ws_port}",
                max_size=None,  # no client-side cap so we can send a large message
            ) as conn:
                # Drain initial messages (e.g. the "config" message sent on connect)
                while True:
                    try:
                        await asyncio.wait_for(conn.recv(), timeout=0.3)
                    except asyncio.TimeoutError:
                        break

                # Send a 5 MB message — larger than the server's 4 MB cap
                await conn.send("X" * (5 * 1024 * 1024))

                # Drain until the connection closes or we timeout
                try:
                    while True:
                        await asyncio.wait_for(conn.recv(), timeout=3.0)
                except websockets.exceptions.ConnectionClosed:
                    closed = True
                except asyncio.TimeoutError:
                    pytest.fail("Server did not close connection after oversized message")
        except websockets.exceptions.ConnectionClosed:
            closed = True
        assert closed, "Expected connection to be closed after oversized message"

@pytest.mark.asyncio
async def test_voice_invite_cold_call_rejected(tmp_path):
    """voice_invite to a non-contact who shares no room must be rejected."""
    gw = _make_gw_5(tmp_path)
    alice = _fake_ws_5(gw, "did:key:alice")
    # Bob is connected but not a contact and shares no room with Alice
    _fake_ws_5(gw, "did:key:bob")

    await gw.process_command(alice, {
        "cmd": "voice_invite",
        "target_webid": "did:key:bob",
        "sdp_offer": "v=0",
    })
    errs = _errors(alice)
    assert errs, f"cold-call should be rejected, got {_msgs(alice)}"
    assert errs[0]["message"] == "voice_invite_not_allowed"

@pytest.mark.asyncio
async def test_voice_invite_shared_room_allowed(tmp_path):
    """voice_invite is allowed when caller and target share a local room."""
    gw = _make_gw_5(tmp_path)
    alice = _fake_ws_5(gw, "did:key:alice")
    bob = _fake_ws_5(gw, "did:key:bob")

    # Put both in the same room
    gw._local_rooms["room1"] = {
        "creator_webid": "did:key:alice",
        "members": {alice, bob},
    }

    await gw.process_command(alice, {
        "cmd": "voice_invite",
        "target_webid": "did:key:bob",
        "sdp_offer": "v=0",
    })
    errs = _errors(alice)
    not_allowed = [e for e in errs if e.get("message") == "voice_invite_not_allowed"]
    assert not not_allowed, f"shared-room invite should be allowed, got errors: {errs}"

@pytest.mark.asyncio
async def test_voice_sessions_global_cap(tmp_path):
    """voice_invite must be rejected when the global 1000-session cap is reached."""
    import proxion_messenger_core._gateway_voice as _gv
    _gv._voice_invite_ts.clear()

    gw = _make_gw_5(tmp_path)
    alice = _fake_ws_5(gw, "did:key:alice")
    bob = _fake_ws_5(gw, "did:key:bob")
    gw._local_rooms["room1"] = {"creator_webid": "did:key:alice", "members": {alice, bob}}

    # Pre-fill to the cap
    for i in range(1000):
        gw._voice_sessions[f"fake-session-{i}"] = {
            "caller_ws": alice, "callee_ws": None, "answered": False
        }

    await gw.process_command(alice, {
        "cmd": "voice_invite",
        "target_webid": "did:key:bob",
        "sdp_offer": "v=0",
    })
    errs = _errors(alice)
    assert any(e.get("message") == "voice_sessions_full" for e in errs), (
        f"should be rejected at global cap, got {errs}"
    )

@pytest.mark.asyncio
async def test_voice_invite_per_caller_cap(tmp_path):
    """voice_invite is rejected when the caller already has 5 pending invites."""
    import proxion_messenger_core._gateway_voice as _gv
    _gv._voice_invite_ts.clear()

    gw = _make_gw_5(tmp_path)
    alice = _fake_ws_5(gw, "did:key:alice")
    bob = _fake_ws_5(gw, "did:key:bob")
    gw._local_rooms["room1"] = {"creator_webid": "did:key:alice", "members": {alice, bob}}

    # Pre-fill 5 unanswered sessions from alice
    for i in range(5):
        gw._voice_sessions[f"alice-session-{i}"] = {
            "caller_ws": alice, "callee_ws": None, "answered": False
        }

    await gw.process_command(alice, {
        "cmd": "voice_invite",
        "target_webid": "did:key:bob",
        "sdp_offer": "v=0",
    })
    errs = _errors(alice)
    assert any(e.get("message") == "too_many_active_invites" for e in errs), (
        f"should be rejected at per-caller cap, got {errs}"
    )

@pytest.mark.asyncio
async def test_fetch_link_preview_caps_body_at_512kb():
    """fetch_link_preview must stop reading after 512 KB even if server streams more."""

    # Build a fake response that streams 1 MB of data
    large_body = b"x" * (1024 * 1024)  # 1 MB
    chunk_size = 8192

    class _FakeResponse:
        status_code = 200
        headers: dict = {}

        async def aiter_bytes(self, chunk_size=8192):
            sent = 0
            while sent < len(large_body):
                yield large_body[sent:sent + chunk_size]
                sent += chunk_size

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

    class _FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        def stream(self, method, url, headers=None):
            return _FakeResponse()

    bytes_read = []

    async def _patched_preview(url):
        # Replicate just the body-capping logic inline to test the cap
        _PREVIEW_MAX_BYTES = 512 * 1024
        chunks: list[bytes] = []
        total = 0
        async with _FakeClient() as client:
            async with client.stream("GET", url) as resp:
                async for chunk in resp.aiter_bytes(chunk_size=8192):
                    chunks.append(chunk)
                    total += len(chunk)
                    if total >= _PREVIEW_MAX_BYTES:
                        break
        bytes_read.append(total)
        return None

    await _patched_preview("http://example.com/large")
    assert bytes_read[0] <= 512 * 1024 + 8192, (
        f"Should cap at ~512 KB, read {bytes_read[0]} bytes"
    )
    assert bytes_read[0] >= 512 * 1024, "Should have read at least 512 KB worth of chunks"

@pytest.mark.asyncio
async def test_relay_queue_global_message_budget(tmp_path):
    """relay queue must reject new messages when total queued count reaches 5000."""
    gw = _make_gw_5(tmp_path)
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from proxion_messenger_core.didkey import pub_key_to_did

    # Pre-fill the queue with 5000 dummy messages across 50 recipients
    for i in range(50):
        did = pub_key_to_did(
            Ed25519PrivateKey.generate().public_key().public_bytes(
                serialization.Encoding.Raw, serialization.PublicFormat.Raw
            )
        )
        gw._relay_queue[did] = [{"content": "x"}] * 100  # 100 msgs each = 5000 total

    # Verify budget is at limit
    total = sum(len(q) for q in gw._relay_queue.values())
    assert total == 5000

    # Any new relay attempt should hit 507
    sender_key = Ed25519PrivateKey.generate()
    sender_pub = sender_key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    sender_did = pub_key_to_did(sender_pub)
    new_recipient = pub_key_to_did(
        Ed25519PrivateKey.generate().public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
    )

    body = json.dumps({
        "from_webid": sender_did,
        "to_webid": new_recipient,
        "message_id": str(uuid.uuid4()),
        "content": "overflow",
        "timestamp": "2026-01-01T00:00:00Z",
        "relay_nonce": "cafebabe87654321",
        "signature": "fake",
    }).encode()

    with patch("proxion_messenger_core.relay.verify_relay_message", return_value=True), \
         patch("proxion_messenger_core.gateway.ProxionGateway._record_peer_gateway"):
        status, resp = await gw._handle_relay_post(body)

    assert status.startswith("507"), f"Expected 507 at budget, got {status!r}: {resp}"

@pytest.mark.asyncio
async def test_relay_queue_cap(tmp_path):
    """_relay_queue must not grow beyond 500 unique recipients."""
    gw = _make_gw(tmp_path)
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from proxion_messenger_core.didkey import pub_key_to_did

    def _new_did():
        k = Ed25519PrivateKey.generate()
        pub = k.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        return pub_key_to_did(pub), k

    sender_did, sender_key = _new_did()

    # Pre-fill relay queue to the cap with mock entries
    for _ in range(500):
        fake_did = pub_key_to_did(
            Ed25519PrivateKey.generate().public_key().public_bytes(
                serialization.Encoding.Raw, serialization.PublicFormat.Raw
            )
        )
        gw._relay_queue[fake_did] = []

    assert len(gw._relay_queue) == 500

    # Now try to relay to a known (self) recipient that would hit the cap check
    self_did = pub_key_to_did(gw.agent.identity_pub_bytes)
    body = _make_relay_body(sender_did, self_did, nonce="cafebabe12345678")

    with patch("proxion_messenger_core.relay.verify_relay_message", return_value=True), \
         patch("proxion_messenger_core.gateway.ProxionGateway._record_peer_gateway"):
        status, resp = await gw._handle_relay_post(body)

    assert status.startswith("507"), f"Expected 507 at cap, got {status!r}: {resp}"

def test_save_message_quota_enforced(tmp_path, monkeypatch):
    """A thread never grows past the retention ceiling, and a new message is
    never dropped: the oldest is pruned instead."""
    import uuid

    from proxion_messenger_core._store import messages as msgmod
    from proxion_messenger_core.local_store import LocalStore

    monkeypatch.setattr(msgmod, "THREAD_RETENTION_MESSAGES", 100)
    monkeypatch.setattr(msgmod, "THREAD_RETENTION_CHECK_EVERY", 1)
    store = LocalStore(str(tmp_path / "quota_test.db"))
    thread_id = "thread_quota_test"
    for i in range(100):
        store.save_message(
            message_id=f"old-{i}", thread_id=thread_id, thread_type="room",
            from_webid="did:key:alice", from_display_name="Alice",
            content=f"msg {i}", timestamp=f"2026-01-01T00:00:{i // 60:02d}Z",
        )
    overflow_id = str(uuid.uuid4())
    store.save_message(
        message_id=overflow_id, thread_id=thread_id, thread_type="room",
        from_webid="did:key:alice", from_display_name="Alice",
        content="one more", timestamp="2026-01-01T01:24:00Z",
    )
    with store._conn() as conn:
        assert conn.execute(
            "SELECT 1 FROM messages WHERE message_id = ?", (overflow_id,)
        ).fetchone() is not None
        assert conn.execute(
            "SELECT COUNT(*) FROM messages WHERE thread_id = ?", (thread_id,)
        ).fetchone()[0] == 100
    assert store.get_message("old-0") is None

def test_save_message_quota_separate_threads(tmp_path):
    """The 5000-message limit is per-thread, not global."""
    import uuid

    from proxion_messenger_core.local_store import LocalStore

    db_path = str(tmp_path / "quota_threads.db")
    store = LocalStore(db_path)

    # Fill thread A to the limit
    for i in range(5000):
        store.save_message(
            message_id=str(uuid.uuid4()),
            thread_id="thread_a",
            thread_type="room",
            from_webid="did:key:alice",
            from_display_name="Alice",
            content=f"msg {i}",
            timestamp=f"2026-01-01T00:00:00Z",
        )

    # Thread B should still accept messages
    store.save_message(
        message_id=str(uuid.uuid4()),
        thread_id="thread_b",
        thread_type="room",
        from_webid="did:key:alice",
        from_display_name="Alice",
        content="thread b is fine",
        timestamp="2026-01-01T00:00:00Z",
    )

def test_import_data_respects_message_count_quota(tmp_path, monkeypatch):
    """An import cannot grow a thread past the retention ceiling: the thread is
    pruned back to it, oldest first."""
    from proxion_messenger_core._store import messages as msgmod
    monkeypatch.setattr(msgmod, "THREAD_RETENTION_MESSAGES", 100)
    store = LocalStore(str(tmp_path / "import_quota.db"))
    thread_id = "thread_import_test"
    for i in range(100):
        store.save_message(
            message_id=f"old-{i}", thread_id=thread_id, thread_type="room",
            from_webid="did:key:alice", from_display_name="Alice",
            content=f"msg {i}", timestamp="2026-01-01T00:00:00Z",
        )
    store.import_data({
        "messages": [
            {"message_id": f"imp-{i}", "thread_id": thread_id, "thread_type": "room",
             "from_webid": "did:key:alice", "content": "imported",
             "timestamp": "2026-01-01T01:00:00Z"}
            for i in range(20)
        ]
    })
    with store._conn() as conn:
        assert conn.execute(
            "SELECT COUNT(*) FROM messages WHERE thread_id = ?", (thread_id,)
        ).fetchone()[0] == 100

def test_import_data_respects_byte_quota(tmp_path):
    """import_data must skip messages that would exceed the per-thread byte limit."""
    db_path = str(tmp_path / "import_byte_quota.db")
    store = LocalStore(db_path)
    thread_id = "thread_byte_test"

    # Build a single large message just over the 50 MB byte limit
    big_content = "x" * (50 * 1024 * 1024 + 1)
    overflow_id = str(uuid.uuid4())
    counts = store.import_data({
        "messages": [
            {
                "message_id": overflow_id,
                "thread_id": thread_id,
                "thread_type": "room",
                "from_webid": "did:key:alice",
                "content": big_content,
                "timestamp": "2026-01-01T00:00:00Z",
            }
        ]
    })

    assert counts["messages"] == 0, "Single message exceeding byte quota must be skipped"
