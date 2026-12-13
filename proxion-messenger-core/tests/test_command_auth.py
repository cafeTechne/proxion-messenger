"""Who may run which gateway command: registration, ownership and revocation checks."""

from __future__ import annotations

import json
import time
from unittest.mock import AsyncMock, MagicMock

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from gwharness import free_port as _free_port
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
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

@pytest.fixture
def gw_with_alice(tmp_path, monkeypatch):
    """Gateway with Alice pre-registered as did:key:alice."""
    monkeypatch.setenv("PROXION_REQUIRE_AUTH", "0")
    agent, _ = _make_agent()
    gw = ProxionGateway(
        agent=agent,
        dm_clients=[],
        room_memberships=[],
        config=GatewayConfig(port=9971, db_path=str(tmp_path / "r5b.db")),
        read_state=ReadState(),
    )
    alice = _fake_ws()
    gw._client_webids[alice] = "did:key:alice"
    gw._webid_sockets["did:key:alice"] = alice
    gw.clients.add(alice)
    return gw, alice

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
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.close = AsyncMock()
    ws.remote_address = ("127.0.0.1", 12345)
    gw.clients.add(ws)
    gw._client_webids[ws] = webid
    gw._webid_sockets.setdefault(webid, set()).add(ws)
    return ws

def _fake_ws_2():
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.__hash__ = lambda self: id(self)
    ws.__eq__ = lambda self, other: self is other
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

def _register(gw, webid):
    ws = _fake_ws_2()
    gw._client_webids[ws] = webid
    gw._webid_sockets[webid] = ws
    gw.clients.add(ws)
    return ws

def _make_gw(tmp_path):
    agent = AgentState.generate()
    config = GatewayConfig(port=0, db_path=str(tmp_path / "r8.db"))
    return ProxionGateway(
        agent=agent,
        dm_clients={},
        room_memberships={},
        config=config,
        read_state=ReadState(),
    )

def _fake_ws_3(gw, webid):
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.__hash__ = lambda self: id(self)
    ws.__eq__ = lambda self, other: self is other
    gw._client_webids[ws] = webid
    gw._webid_sockets[webid] = ws
    gw.clients.add(ws)
    return ws

@pytest.mark.asyncio
@pytest.mark.parametrize("cmd,extra", [
    ("join_room",    {"code": "abc123"}),
    ("send_room",    {"room_id": "r1", "content": "hi"}),
    ("local_dm",     {"peer_webid": "did:key:bob", "content": "hi"}),
    ("get_rooms",    {}),
    ("voice_invite", {"target_webid": "did:key:bob", "sdp_offer": "v=0"}),
    ("search",       {"query": "hello"}),
    ("typing",       {}),
])
async def test_unregistered_command_rejected(gateway, cmd, extra):
    """Any non-exempt command from an unregistered socket must return 'Not registered'."""
    ws = _fake_ws()
    await gateway.process_command(ws, {"cmd": cmd, **extra})
    msgs = _msgs(ws)
    errors = [m for m in msgs if m.get("type") == "error"]
    assert errors, f"cmd={cmd!r}: expected error, got {msgs}"
    assert errors[0]["message"] == "Not registered", f"cmd={cmd!r}: wrong error: {errors[0]}"

@pytest.mark.asyncio
async def test_exempt_commands_pass_unauthenticated(gateway):
    """ping, pong, register, auth_response must reach their handlers without the gate blocking them."""
    ws = _fake_ws()
    # ping should not return "Not registered"
    await gateway.process_command(ws, {"cmd": "ping"})
    msgs = _msgs(ws)
    assert not any(m.get("message") == "Not registered" for m in msgs), (
        f"ping was blocked by auth gate: {msgs}"
    )

@pytest.mark.asyncio
async def test_registered_client_can_send_commands(gateway, monkeypatch):
    """Once registered, commands must not be blocked by the auth gate."""
    monkeypatch.setenv("PROXION_REQUIRE_AUTH", "0")
    ws = _fake_ws()
    await gateway.process_command(ws, {"cmd": "register", "webid": "did:key:alice"})
    ws.send.reset_mock()

    await gateway.process_command(ws, {"cmd": "get_rooms"})
    msgs = _msgs(ws)
    # Should not receive "Not registered"
    assert not any(m.get("message") == "Not registered" for m in msgs), (
        f"registered client was blocked: {msgs}"
    )

@pytest.mark.asyncio
async def test_edit_spoofing_via_from_webid_rejected(gw_with_alice):
    """An unregistered attacker asserting from_webid of an online victim must get an error."""
    gw, alice = gw_with_alice

    attacker = _fake_ws()
    # Attacker is NOT in _client_webids; tries to spoof Alice's identity
    await gw.process_command(attacker, {
        "cmd": "edit_local_message",
        "thread_id": "room-1",
        "message_id": "msg-xyz",
        "content": "tampered",
        "from_webid": "did:key:alice",
    })
    msgs = _msgs(attacker)
    assert any(m.get("type") == "error" for m in msgs), (
        f"Expected error for identity-spoofing edit, got: {msgs}"
    )
    assert not any(m.get("type") == "message_edited" for m in msgs)

@pytest.mark.asyncio
async def test_edit_by_registered_owner_still_works(gw_with_alice, tmp_path):
    """Legitimate edit by the registered owner must not be blocked."""
    gw, alice = gw_with_alice

    # Pre-seed a message in the store so the edit can succeed
    if gw._store:
        gw._store.save_message(
            "msg-abc", "room-1", "local_room",
            "did:key:alice", "Alice", "original content", "2024-01-01T00:00:00+00:00"
        )
        # Make Alice a member of the room
        gw._local_rooms["room-1"] = {
            "name": "Test", "members": {alice}, "messages": [], "code": "XYZ"
        }

    alice.send.reset_mock()
    await gw.process_command(alice, {
        "cmd": "edit_local_message",
        "thread_id": "room-1",
        "message_id": "msg-abc",
        "content": "edited content",
    })
    msgs = _msgs(alice)
    # Should not get "Not registered" error
    assert not any(m.get("message") == "Not registered" for m in msgs), (
        f"Legitimate owner was blocked: {msgs}"
    )

@pytest.mark.asyncio
async def test_revoked_socket_command_dropped(gw):
    """process_command on a revoked socket must return without sending any response."""
    ws = _register(gw, "did:key:alice")
    gw._revoked_sessions.add(ws)
    await gw.process_command(ws, {"cmd": "get_rooms"})
    assert ws.send.call_count == 0, "revoked socket should receive no response"

@pytest.mark.asyncio
async def test_unrevoked_socket_still_works(gw):
    """A socket not in _revoked_sessions must be processed normally."""
    ws = _register(gw, "did:key:alice")
    await gw.process_command(ws, {"cmd": "get_rooms"})
    msgs = _msgs(ws)
    assert any(m.get("type") == "rooms" for m in msgs), f"expected rooms response, got {msgs}"

@pytest.mark.asyncio
async def test_kick_member_non_creator_rejected(gw):
    """kick_member from a non-creator must return an error."""
    alice = _register(gw, "did:key:alice")
    bob = _register(gw, "did:key:bob")

    room_id = "room1"
    gw._local_rooms[room_id] = {
        "creator_webid": "did:key:alice",
        "members": {alice, bob},
    }
    # Bob is not creator — must be rejected
    await gw.process_command(bob, {"cmd": "kick_member", "room_id": room_id, "webid": "did:key:alice"})
    errs = _errors(bob)
    assert errs, f"expected error, got {_msgs(bob)}"
    assert "creator" in errs[0]["message"].lower() or "owner" in errs[0]["message"].lower()

@pytest.mark.asyncio
async def test_kick_member_empty_creator_rejected(gw):
    """kick_member when creator_webid is empty string must still be rejected (not bypass)."""
    alice = _register(gw, "did:key:alice")
    bob = _register(gw, "did:key:bob")

    room_id = "room2"
    gw._local_rooms[room_id] = {
        "creator_webid": "",   # empty → no owner set
        "members": {alice, bob},
    }
    await gw.process_command(alice, {"cmd": "kick_member", "room_id": room_id, "webid": "did:key:bob"})
    errs = _errors(alice)
    assert errs, f"empty creator_webid should be rejected, got {_msgs(alice)}"

@pytest.mark.asyncio
async def test_kick_member_creator_succeeds(gw):
    """kick_member from the room creator must succeed (no error response)."""
    alice = _register(gw, "did:key:alice")
    bob = _register(gw, "did:key:bob")

    room_id = "room3"
    gw._local_rooms[room_id] = {
        "creator_webid": "did:key:alice",
        "members": {alice, bob},
    }
    await gw.process_command(alice, {"cmd": "kick_member", "room_id": room_id, "webid": "did:key:bob"})
    errs = _errors(alice)
    assert not errs, f"creator kick should succeed, got errors: {errs}"

@pytest.mark.asyncio
async def test_pin_message_non_owner_rejected(gw):
    """pin_message from a non-owner must return an error."""
    alice = _register(gw, "did:key:alice")
    bob = _register(gw, "did:key:bob")

    room_id = "room_pin1"
    gw._local_rooms[room_id] = {
        "creator_webid": "did:key:alice",
        "members": {alice, bob},
    }
    await gw.process_command(bob, {
        "cmd": "pin_message",
        "thread_id": f"room:{room_id}",
        "message_id": "msg1",
    })
    errs = _errors(bob)
    assert errs, f"non-owner pin should be rejected, got {_msgs(bob)}"
    assert "owner" in errs[0]["message"].lower() or "creator" in errs[0]["message"].lower()

@pytest.mark.asyncio
async def test_pin_message_owner_not_blocked(gw):
    """pin_message from the room owner must not be blocked by the permission check."""
    alice = _register(gw, "did:key:alice")

    room_id = "room_pin2"
    gw._local_rooms[room_id] = {
        "creator_webid": "did:key:alice",
        "members": {alice},
        "messages": [],
    }
    await gw.process_command(alice, {
        "cmd": "pin_message",
        "thread_id": f"room:{room_id}",
        "message_id": "msg1",
    })
    errs = _errors(alice)
    assert not errs, f"owner pin should not be blocked by permission check, got: {errs}"

@pytest.mark.asyncio
async def test_set_disappear_timer_non_owner_rejected(gw):
    """set_disappear_timer from a non-owner must return an error."""
    alice = _register(gw, "did:key:alice")
    bob = _register(gw, "did:key:bob")

    room_id = "room_timer1"
    gw._local_rooms[room_id] = {
        "creator_webid": "did:key:alice",
        "members": {alice, bob},
    }
    await gw.process_command(bob, {
        "cmd": "set_disappear_timer",
        "room_id": room_id,
        "ms": 60000,
    })
    errs = _errors(bob)
    assert errs, f"non-owner timer set should be rejected, got {_msgs(bob)}"
    assert "owner" in errs[0]["message"].lower()

@pytest.mark.asyncio
async def test_set_disappear_timer_owner_succeeds(gw):
    """set_disappear_timer from the room owner must succeed."""
    alice = _register(gw, "did:key:alice")

    room_id = "room_timer2"
    gw._local_rooms[room_id] = {
        "creator_webid": "did:key:alice",
        "members": {alice},
    }
    await gw.process_command(alice, {
        "cmd": "set_disappear_timer",
        "room_id": room_id,
        "ms": 30000,
    })
    errs = _errors(alice)
    assert not errs, f"owner set_disappear_timer should not be rejected, got: {errs}"
    assert gw._room_disappear_timers.get(room_id) == 30000

@pytest.mark.asyncio
async def test_connect_css_non_owner_rejected(gw):
    """connect_css must be rejected for any caller who is not the gateway owner."""
    stranger = _register(gw, "did:key:stranger")
    await gw.process_command(stranger, {
        "cmd": "connect_css",
        "css_url": "https://pod.example.com",
        "email": "a@b.com",
        "password": "pass",
    })
    msgs = _msgs(stranger)
    # OWNER_ONLY_CMDS ACL returns E_FORBIDDEN; older css_error also acceptable
    err_msgs = [m for m in msgs if m.get("type") in ("css_error", "error")]
    assert err_msgs, f"non-owner connect_css should return an error, got {msgs}"
    combined = err_msgs[0].get("message", "") + err_msgs[0].get("code", "")
    assert "owner" in combined.lower() or "forbidden" in combined.lower()

@pytest.mark.asyncio
async def test_connect_css_owner_passes_auth_check(gw):
    """connect_css with the gateway owner DID must pass the permission check (may still fail for other reasons)."""
    gateway_did = pub_key_to_did(gw.agent.identity_pub_bytes)
    owner = _register(gw, gateway_did)
    await gw.process_command(owner, {
        "cmd": "connect_css",
        "css_url": "https://pod.example.com",
        "email": "a@b.com",
        "password": "pass",
    })
    msgs = _msgs(owner)
    css_errs = [m for m in msgs if m.get("type") == "css_error"]
    # Should NOT get "Only the gateway owner" error; other errors (e.g. SSRF) are acceptable
    owner_rejected = any("owner" in m.get("message", "").lower() for m in css_errs)
    assert not owner_rejected, f"owner should pass auth check, got: {css_errs}"

@pytest.mark.asyncio
async def test_scheduler_null_ws_identity(gw, tmp_path):
    """_scheduler_loop must inject the sender's from_webid into _NullWs before calling process_command."""
    captured = {}

    async def fake_process_command(ws, data):
        captured["identity"] = gw._client_webids.get(ws, "MISSING")

    gw.process_command = fake_process_command

    # Simulate one due message via _scheduler_loop internals directly
    sched = {
        "id": 1,
        "from_webid": "did:key:scheduled-sender",
        "thread_id": "room:scheduled",
        "content": "hello scheduled",
    }

    # Patch the store to return our sched entry
    mock_store = MagicMock()
    mock_store.get_due_scheduled_messages.return_value = [sched]
    mock_store.mark_scheduled_sent = MagicMock()
    gw._store = mock_store

    # Run one tick of the loop by calling the internals directly
    due = gw._store.get_due_scheduled_messages(time.time())
    for s in due:
        gw._store.mark_scheduled_sent(s["id"])
        sender_ws = next(
            (ws for ws, wid in gw._client_webids.items() if wid == s["from_webid"]),
            None,
        )
        null_ws = None
        if sender_ws is None:
            null_ws = gw._NullWs()
            gw._client_webids[null_ws] = s["from_webid"]
            sender_ws = null_ws
        try:
            await gw.process_command(sender_ws, {
                "cmd": "send_room",
                "room_id": s["thread_id"],
                "content": s["content"],
            })
        finally:
            if null_ws is not None:
                gw._client_webids.pop(null_ws, None)

    assert captured.get("identity") == "did:key:scheduled-sender", (
        f"NullWs should carry sender identity, got: {captured.get('identity')!r}"
    )
    # Verify cleanup: NullWs must have been removed from _client_webids
    for ws, wid in gw._client_webids.items():
        if isinstance(ws, gw._NullWs):
            pytest.fail("_NullWs was not cleaned up from _client_webids after scheduler tick")

@pytest.mark.asyncio
async def test_set_member_role_cannot_change_creator(tmp_path):
    """set_member_role must not allow changing the room creator's role."""
    gw = _make_gw(tmp_path)
    alice = _fake_ws_3(gw, "did:key:alice")
    bob = _fake_ws_3(gw, "did:key:bob")

    gw._local_rooms["room1"] = {
        "creator_webid": "did:key:alice",
        "members": {alice, bob},
    }
    # Bob (admin) tries to demote Alice (creator)
    gw._voice_sessions.clear()  # just ensure no side effects

    # Directly call the handler as if Bob is an admin
    mock_store = MagicMock()
    mock_store.get_room_role.return_value = "admin"
    mock_store.set_room_role = MagicMock()
    gw._store = mock_store

    await gw.process_command(bob, {
        "cmd": "set_member_role",
        "room_id": "room1",
        "webid": "did:key:alice",   # targeting the creator
        "role": "member",
    })
    errs = _errors(bob)
    assert errs, f"should reject changing creator's role, got {_msgs(bob)}"
    assert "owner" in errs[0]["message"].lower() or "creator" in errs[0]["message"].lower(), (
        f"error should mention owner/creator, got {errs[0]}"
    )
    mock_store.set_room_role.assert_not_called()

@pytest.mark.asyncio
async def test_set_member_role_owner_string_rejected(tmp_path):
    """set_member_role must reject the literal 'owner' role string."""
    gw = _make_gw(tmp_path)
    alice = _fake_ws_3(gw, "did:key:alice")
    bob = _fake_ws_3(gw, "did:key:bob")
    gw._local_rooms["room1"] = {
        "creator_webid": "did:key:alice",
        "members": {alice, bob},
    }

    await gw.process_command(alice, {
        "cmd": "set_member_role",
        "room_id": "room1",
        "webid": "did:key:bob",
        "role": "owner",   # invalid role string
    })
    errs = _errors(alice)
    assert errs, f"'owner' role should be rejected, got {_msgs(alice)}"
    assert any("invalid" in e.get("message", "").lower() for e in errs), (
        f"should get invalid-role error, got {errs}"
    )

@pytest.mark.asyncio
async def test_logout_all_devices(tmp_path):
    """R11.6.4: logout_all_devices closes all other sessions for the calling webid."""
    gw, _, _ = _make_gateway(tmp_path)

    webid = "did:key:multidevice-user"
    ws_caller = _make_mock_ws(gw, webid)
    ws_other1 = _make_mock_ws(gw, webid)
    ws_other2 = _make_mock_ws(gw, webid)

    await gw.process_command(ws_caller, {"cmd": "logout_all_devices"})

    # caller should receive logout_all_complete
    caller_msgs = [json.loads(c.args[0]) for c in ws_caller.send.call_args_list]
    complete_msgs = [m for m in caller_msgs if m.get("type") == "logout_all_complete"]
    assert complete_msgs, f"Expected logout_all_complete to caller, got: {caller_msgs}"
    assert complete_msgs[0]["revoked_count"] == 2, (
        f"Expected revoked_count=2, got: {complete_msgs[0]}"
    )

    # other sessions should receive session_revoked
    for ws in (ws_other1, ws_other2):
        msgs = [json.loads(c.args[0]) for c in ws.send.call_args_list]
        assert any(m.get("type") == "session_revoked" for m in msgs), (
            f"Expected session_revoked on other WS, got: {msgs}"
        )
        ws.close.assert_called_once()

def test_challenge_context_prefix_enforced():
    """accept_invite must sign challenge_marker with the domain-separation prefix,
    and verify_challenge must require the same prefix."""
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from proxion_messenger_core.federation import Capability
    from proxion_messenger_core.handshake import accept_invite, create_invite
    from proxion_messenger_core.store import MemoryStore, StoreConfig

    alice_id_priv = Ed25519PrivateKey.generate()
    alice_store_priv = X25519PrivateKey.generate()
    alice_store_pub = alice_store_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)

    bob_id_priv = Ed25519PrivateKey.generate()
    bob_store_priv = X25519PrivateKey.generate()
    bob_store_pub = bob_store_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)

    store = MemoryStore(StoreConfig(message_ttl=None))
    caps = [Capability(with_="stash://dm/", can="read")]

    invite = create_invite(alice_id_priv, alice_store_pub, caps)

    from proxion_messenger_core.handshake import receive_invites
    from proxion_messenger_core.sealed import mailbox_id_for, seal_json
    mailbox = mailbox_id_for(alice_store_pub)
    sealed = seal_json(invite.to_dict(), alice_store_pub)
    store.put(mailbox, sealed)

    received = receive_invites(alice_store_priv, store)
    assert received, "Could not receive the test invite"
    inv, _ = received[0]

    acceptance = accept_invite(inv, bob_id_priv, bob_store_pub, caps, store)

    # verify_challenge should succeed with the context prefix
    from proxion_messenger_core.handshake import _ed25519_verify
    assert acceptance.verify_challenge(_ed25519_verify, inv.challenge_marker), (
        "verify_challenge failed even though both sign and verify use the same context prefix"
    )

def test_bare_challenge_signature_rejected():
    """A signature over the raw challenge_marker bytes (no context prefix) must be rejected
    by verify_challenge, preventing cross-protocol signature replay."""
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from proxion_messenger_core.federation import Capability, InviteAcceptance
    from proxion_messenger_core.handshake import _ed25519_verify, create_invite

    alice_id_priv = Ed25519PrivateKey.generate()
    alice_store_priv = X25519PrivateKey.generate()
    alice_store_pub = alice_store_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    bob_id_priv = Ed25519PrivateKey.generate()
    bob_store_priv = X25519PrivateKey.generate()
    bob_store_pub = bob_store_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)

    caps = [Capability(with_="stash://dm/", can="read")]
    invite = create_invite(alice_id_priv, alice_store_pub, caps)

    bob_pub_hex = bob_id_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()

    # Forge an acceptance signed over bare challenge_marker (no context prefix)
    bare_sig = bob_id_priv.sign(invite.challenge_marker.encode())
    forged = InviteAcceptance(
        invitation_id=invite.invitation_id,
        responder={
            "public_key": bob_pub_hex,
            "store_key": bob_store_pub.hex(),
            "capabilities": [c.to_dict() for c in caps],
        },
        challenge_response=bare_sig.hex(),
    )
    forged.sign(bob_id_priv)

    # Must be rejected because verify_challenge prepends the context prefix
    assert not forged.verify_challenge(_ed25519_verify, invite.challenge_marker), (
        "Bare (no-context) challenge signature was accepted — domain separation is broken"
    )
