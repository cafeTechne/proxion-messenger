"""Web push payloads are content-free wake-ups: type, thread id, recipient tag.

Push relays (Apple, Google, Mozilla) see the payload if encryption is ever
misconfigured, so no display name, room name or message text may reach them.
"""
from __future__ import annotations

import json
from unittest.mock import MagicMock, patch

import pytest

import proxion_messenger_core._gateway_dm as _dm_mod
from proxion_messenger_core import webpush
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState

WAKE = {"type", "thread_id", "recipient_tag"}


async def _pushes_done():
    import asyncio
    tasks = list(getattr(_dm_mod, "_PUSH_TASKS", ()))
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.fixture
def gateway(tmp_path):
    agent = MagicMock(spec=AgentState)
    agent.identity_pub_bytes = b"\x01" * 32
    agent.identity_key = MagicMock()
    gw = ProxionGateway(
        agent=agent, dm_clients={}, room_memberships={},
        config=GatewayConfig(port=9992, db_path=str(tmp_path / "test.db")),
        read_state=ReadState(),
    )
    gw._store = LocalStore(str(tmp_path / "test.db"))
    gw._vapid_private_pem = "fakepem"
    gw._vapid_subject = "mailto:test@example.com"
    return gw


def test_wake_payload_keeps_only_wake_keys():
    out = webpush.wake_payload({
        "type": "message", "thread_id": "t1", "recipient_tag": "ab",
        "display_name": "Alice", "room_name": "Family", "body": "secret text",
    })
    assert out == {"type": "message", "thread_id": "t1", "recipient_tag": "ab"}


def test_send_web_push_encrypts_only_wake_keys():
    sent = {}

    def fake_webpush(**kwargs):
        sent["data"] = kwargs["data"]
        resp = MagicMock()
        resp.status_code = 201
        return resp

    fake_mod = MagicMock()
    fake_mod.webpush = fake_webpush
    fake_mod.WebPushException = Exception
    with patch.dict("sys.modules", {"pywebpush": fake_mod}), \
            patch.object(webpush, "is_safe_push_endpoint", return_value=True):
        ok = webpush.send_web_push(
            subscription={"endpoint": "https://push.example.com/a", "keys": {"p256dh": "p", "auth": "a"}},
            payload={"type": "message", "thread_id": "t1", "display_name": "Bob", "body": "hi"},
            vapid_private_pem="pem", vapid_subject="mailto:x@example.com",
        )
    assert ok
    assert json.loads(sent["data"]) == {"type": "message", "thread_id": "t1"}


@pytest.mark.asyncio
async def test_offline_dm_push_carries_thread_id_only(gateway):
    to_did, from_did = "did:key:zTo", "did:key:zFrom"
    gateway._store.save_push_subscription("s1", to_did, "https://push.example.com/1", "p", "a")
    with patch("proxion_messenger_core.webpush.send_web_push") as mock_push:
        await gateway._push_offline_dm(to_did, from_did)
    payload = mock_push.call_args.kwargs["payload"]
    assert set(payload) == WAKE
    assert payload["type"] == "message" and payload["thread_id"] == from_did


@pytest.mark.asyncio
async def test_room_relay_push_carries_thread_id_only(gateway):
    room_id, member, sender = "wake-room", "did:key:zOffline", "did:key:zSender"
    gateway._local_rooms[room_id] = {"name": "Family", "members": set()}
    gateway._store.add_room_member(room_id, member)
    gateway._store.add_federated_room_member(room_id, sender, "https://gw.example.com")
    gateway._store.save_push_subscription("s2", member, "https://push.example.com/2", "p", "a")
    with patch("proxion_messenger_core.webpush.send_web_push") as mock_push:
        await gateway._handle_room_relay({
            "room_id": room_id, "from_webid": sender, "display_name": "Sender",
            "message_id": "wake-1", "content": "hello",
            "timestamp": "2026-06-02T10:00:00Z",
        })
        await _pushes_done()
    payload = mock_push.call_args.kwargs["payload"]
    assert set(payload) == WAKE
    assert payload["thread_id"] == room_id
    assert "Family" not in json.dumps(payload) and "Sender" not in json.dumps(payload)
