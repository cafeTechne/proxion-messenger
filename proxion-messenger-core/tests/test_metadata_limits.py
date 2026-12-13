"""Length limits on names and identifiers."""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from gwharness import free_port as _free_port
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.local_store import LocalStore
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


def _make_mock_ws(gw, webid):
    """Create a mock websocket registered in the gateway."""
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.remote_address = ("127.0.0.1", 12345)
    gw.clients.add(ws)
    gw._client_webids[ws] = webid
    gw._webid_sockets.setdefault(webid, set()).add(ws)
    return ws


def test_invite_token_is_16_hex_chars(tmp_path):
    """R10.7.3: Invite token has 16 hex chars (64-bit entropy)."""
    gw, _, _ = _make_gateway(tmp_path)
    token = gw._short_invite_token
    assert len(token) == 16, f"Expected 16 chars, got {len(token)}: {token!r}"
    assert all(c in "0123456789abcdef" for c in token), f"Not hex: {token!r}"

@pytest.mark.asyncio
async def test_display_name_truncated_at_100(tmp_path):
    """R10.7.5: Display name longer than 100 chars is truncated to 100."""
    gw, _ws_port, _http_port = _make_gateway(tmp_path)
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.remote_address = ("127.0.0.1", 12345)

    long_name = "A" * 200
    await gw.process_command(ws, {
        "cmd": "register",
        "did": "did:key:trunctest",
        "display_name": long_name,
    })
    stored = gw._display_names.get(ws, "")
    assert len(stored) <= 100, f"Display name not truncated: len={len(stored)}"
    assert stored == "A" * 100

@pytest.mark.asyncio
async def test_room_name_truncated_at_100(tmp_path):
    """R10.7.6: Room name longer than 100 chars is truncated to 100."""
    gw, _ws_port, _http_port = _make_gateway(tmp_path)
    ws = _make_mock_ws(gw, "did:key:roomcreator")

    long_name = "B" * 200
    await gw.process_command(ws, {
        "cmd": "chat_room_create",
        "name": long_name,
    })

    created_room = None
    for room_id, room in gw._local_rooms.items():
        if room.get("name", "").startswith("B"):
            created_room = room
            break

    assert created_room is not None, (
        f"Room was not created. Rooms: {list(gw._local_rooms.keys())}"
    )
    assert len(created_room["name"]) <= 100, (
        f"Room name not truncated: len={len(created_room['name'])}"
    )
    assert created_room["name"] == "B" * 100

class TestMetadataLengthConstraints:
    def test_room_name_truncated_at_64(self, tmp_path):
        store = LocalStore(str(tmp_path / "meta.db"))
        long_name = "R" * 100
        store.save_room("room-trunc-1", long_name, "code1", "", "visible", "did:key:owner")
        rooms = {r["room_id"]: r for r in store.get_all_rooms()}
        assert "room-trunc-1" in rooms
        assert len(rooms["room-trunc-1"]["name"]) == 64
        assert rooms["room-trunc-1"]["name"] == "R" * 64

    def test_room_name_short_unchanged(self, tmp_path):
        store = LocalStore(str(tmp_path / "meta2.db"))
        store.save_room("room-trunc-2", "Short Name", "code2", "", "visible", "did:key:owner")
        rooms = {r["room_id"]: r for r in store.get_all_rooms()}
        assert "room-trunc-2" in rooms
        assert rooms["room-trunc-2"]["name"] == "Short Name"

    def test_display_name_in_message_truncated(self, tmp_path):
        store = LocalStore(str(tmp_path / "meta3.db"))
        room_id = "room-dn-trunc"
        import time as _time
        store.save_room(room_id, "TestRoom", "code3", "", "visible", "did:key:owner")
        long_dn = "D" * 100
        msg_id = str(uuid.uuid4())
        store.save_message(
            msg_id, room_id, "room", "did:key:sender", long_dn,
            "hello", _time.strftime("%Y-%m-%dT%H:%M:%SZ"),
        )
        msgs = store.get_messages(room_id)
        assert msgs, "No messages saved"
        assert len(msgs[0]["from_display_name"]) == 64
        assert msgs[0]["from_display_name"] == "D" * 64

    def test_display_name_in_contact_truncated(self, tmp_path):
        store = LocalStore(str(tmp_path / "meta4.db"))
        long_dn = "C" * 100
        store.upsert_contact("did:key:contact1", long_dn)
        contacts = store.get_all_contacts()
        assert contacts, "No contacts returned"
        match = next((c for c in contacts if c["webid"] == "did:key:contact1"), None)
        assert match is not None
        assert len(match["display_name"]) == 64
        assert match["display_name"] == "C" * 64

    def test_display_name_exactly_64_unchanged(self, tmp_path):
        store = LocalStore(str(tmp_path / "meta5.db"))
        exact_dn = "E" * 64
        store.upsert_contact("did:key:contact2", exact_dn)
        contacts = store.get_all_contacts()
        match = next((c for c in contacts if c["webid"] == "did:key:contact2"), None)
        assert match is not None
        assert match["display_name"] == exact_dn
