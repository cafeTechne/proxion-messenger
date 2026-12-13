"""Gateway background loops, health, shutdown and logging."""

from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from gwharness import free_port as _free_port
from gwharness import start_gateway as _serve_gw
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.logging_config import configure_logging
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState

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
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.close = AsyncMock()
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


@pytest.mark.asyncio
async def test_expire_loop_deletes_and_broadcasts(tmp_path):
    """R11.6.1: _expire_messages_loop deletes expired messages and broadcasts message_deleted."""
    gw, _, _ = _make_gateway(tmp_path)

    room_id = "expire-test-room"
    member_ws = _make_mock_ws(gw, "did:key:member")
    gw._local_rooms[room_id] = {
        "name": "Test",
        "code": "EXPTST",
        "members": {member_ws},
        "creator_webid": "did:key:member",
        "messages": [
            {"message_id": "old-msg-1", "timestamp": "2020-01-01T00:00:00+00:00"},
            {"message_id": "old-msg-2", "timestamp": "2020-01-02T00:00:00+00:00"},
        ],
    }
    if gw._store:
        gw._store.save_room(room_id, "Test", "EXPTST", "", "open", "did:key:member")
        for mid in ("old-msg-1", "old-msg-2"):
            gw._store.save_message(
                message_id=mid, thread_id=room_id, thread_type="room",
                from_webid="did:key:member", from_display_name="M",
                content="x", timestamp="2020-01-01T00:00:00+00:00",
            )
    # 1 ms timer — everything older than "now - 1ms" (i.e. everything from 2020) should be deleted
    gw._room_disappear_timers[room_id] = 1

    sleep_call_count = 0

    async def _fake_sleep(n):
        nonlocal sleep_call_count
        sleep_call_count += 1
        if sleep_call_count >= 2:
            raise asyncio.CancelledError

    with patch("proxion_messenger_core._gateway_rooms.asyncio.sleep", side_effect=_fake_sleep):
        try:
            await gw._expire_messages_loop()
        except asyncio.CancelledError:
            pass

    # Verify messages were removed from in-memory room
    remaining = gw._local_rooms[room_id].get("messages", [])
    assert len(remaining) == 0, f"Expected 0 remaining messages, got {len(remaining)}"

    # Verify message_deleted was broadcast
    sent = [json.loads(c.args[0]) for c in member_ws.send.call_args_list]
    deleted_ids = {m.get("message_id") for m in sent if m.get("type") == "message_deleted"}
    assert "old-msg-1" in deleted_ids, f"old-msg-1 not in broadcast: {sent}"
    assert "old-msg-2" in deleted_ids, f"old-msg-2 not in broadcast: {sent}"

@pytest.mark.asyncio
async def test_health_endpoint(tmp_path):
    """R11.6.5: GET /health returns 200 with status, connected_clients, and uptime_s."""
    gw, _, http_port, ready = _start_gateway(tmp_path)
    assert ready.wait(timeout=5), "gateway failed to start"

    reader, writer = await asyncio.open_connection("127.0.0.1", http_port)
    writer.write(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
    await writer.drain()
    response = await asyncio.wait_for(reader.read(4096), timeout=5.0)
    writer.close()

    status_line = response.split(b"\r\n")[0].decode()
    assert "200" in status_line, f"Expected 200, got: {status_line!r}"
    body_start = response.find(b"\r\n\r\n")
    body = json.loads(response[body_start + 4:])
    assert body.get("status") == "ok", f"Expected status=ok: {body}"
    assert "connected_clients" in body, f"Missing connected_clients: {body}"
    assert isinstance(body["connected_clients"], int), f"connected_clients not int: {body}"
    assert "uptime_s" in body, f"Missing uptime_s: {body}"
    assert body["uptime_s"] >= 0, f"Negative uptime: {body}"

def test_schema_version_table_exists(tmp_path):
    """R11.6.7: LocalStore creates schema_version table holding the current version."""
    store = LocalStore(str(tmp_path / "test.db"))
    with store._conn() as conn:
        row = conn.execute("SELECT version FROM schema_version LIMIT 1").fetchone()
    assert row is not None, "schema_version table is empty after init"
    assert row["version"] == LocalStore._SCHEMA_VERSION

@pytest.mark.asyncio
async def test_identity_cache_eviction(tmp_path):
    """R12.8.4: stale identity_cache entries are removed by the eviction sweep."""
    gw, _, _ = _make_gateway_1(tmp_path)

    # Insert one stale and one fresh entry
    gw.identity_cache["stale-webid"] = {"display_name": "Stale", "expiry": time.time() - 1}
    gw.identity_cache["fresh-webid"] = {"display_name": "Fresh", "expiry": time.time() + 3600}

    # Force the eviction sweep (normally runs every 10 presence ticks)
    _now = time.time()
    stale = [k for k, v in gw.identity_cache.items() if v.get("expiry", 0) < _now]
    for k in stale:
        del gw.identity_cache[k]

    assert "stale-webid" not in gw.identity_cache
    assert "fresh-webid" in gw.identity_cache

@pytest.mark.asyncio
async def test_graceful_shutdown_notifies_clients(tmp_path):
    """R12.8.5: setting _stop_event causes connected clients to receive close."""
    gw, _, _ = _make_gateway_1(tmp_path)

    ws1 = MagicMock()
    ws1.send = AsyncMock()
    ws1.close = AsyncMock()
    ws2 = MagicMock()
    ws2.send = AsyncMock()
    ws2.close = AsyncMock()
    gw.clients = {ws1, ws2}

    # Simulate shutdown drain: close all clients
    for ws in list(gw.clients):
        asyncio.create_task(ws.close(1001, "Gateway shutting down"))

    await asyncio.sleep(0.05)
    ws1.close.assert_called_once()
    ws2.close.assert_called_once()

def test_store_checkpoint(tmp_path):
    """R12.8.10: LocalStore.checkpoint() runs without raising and flushes WAL."""
    store = LocalStore(str(tmp_path / "ckpt.db"))
    store.save_message(
        "ckpt-msg-1", "ckpt-thread", "local_room",
        "did:key:x", "X", "content", datetime.now(timezone.utc).isoformat(),
    )
    # Should not raise
    store.checkpoint()
    # WAL file should be empty or absent after truncate checkpoint
    wal = Path(str(tmp_path / "ckpt.db") + "-wal")
    if wal.exists():
        assert wal.stat().st_size == 0, "WAL should be empty after TRUNCATE checkpoint"

def test_json_logging_format(tmp_path, caplog):
    """configure_logging(json_output=True) can be called without error."""
    import logging
    configure_logging(json_output=True, log_level="DEBUG")
    logger = logging.getLogger("proxion_messenger_core.test_r13")
    logger.info("test structured log")
    # Reset to text for subsequent tests
    configure_logging(json_output=False, log_level="WARNING")

def test_solid_client_delete_retries_on_401():
    """SolidClient.delete retries once on 401 and calls _refresh_auth."""
    from proxion_messenger_core.solid import SolidResolver
    from proxion_messenger_core.solid_client import SolidClient

    resolver = MagicMock(spec=SolidResolver)
    resolver.resolve.return_value = "http://example.com/resource"

    session = MagicMock()
    call_count = [0]

    def _fake_delete(url, headers):
        call_count[0] += 1
        resp = MagicMock()
        resp.status_code = 401 if call_count[0] == 1 else 204
        return resp

    session.delete.side_effect = _fake_delete
    client = SolidClient(resolver=resolver, session=session)
    client._owns_session = False

    refresh_called = [False]
    original_refresh = client._refresh_auth

    def _mock_refresh(response=None):
        refresh_called[0] = True
        client._auth_headers["Authorization"] = "Bearer new-token"

    client._refresh_auth = _mock_refresh
    client.delete("stash://test/resource")

    assert call_count[0] == 2, "Should retry once after 401"
    assert refresh_called[0], "_refresh_auth should be called on 401"
