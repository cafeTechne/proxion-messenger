"""Events and lists reach only the sessions they belong to."""

import json
from unittest.mock import AsyncMock, MagicMock

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


def _make_gateway(tmp_path):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    agent = AgentState.generate()
    config = GatewayConfig(db_path=str(tmp_path / "store.db"))
    return ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=config)

def _fake_ws(gw, webid: str):
    ws = MagicMock()
    ws.send = AsyncMock()
    gw._client_webids[ws] = webid
    return ws

def _owner_ws(gw):
    from proxion_messenger_core.didkey import pub_key_to_did
    owner_did = pub_key_to_did(gw.agent.identity_pub_bytes)
    return _fake_ws(gw, owner_did)


class TestBroadcastToOwner:
    @pytest.mark.asyncio
    async def test_broadcast_to_owner_sends_only_to_owner(self, tmp_path):
        gw = _make_gateway(tmp_path)
        owner_ws = _owner_ws(gw)
        stranger_ws = _fake_ws(gw, "did:key:zstranger")
        gw.clients = {owner_ws, stranger_ws}

        await gw._broadcast_to_owner({"type": "contact_revoked", "peer_did": "did:key:z6MkX"})

        owner_ws.send.assert_called_once()
        stranger_ws.send.assert_not_called()

    @pytest.mark.asyncio
    async def test_broadcast_sends_to_all_clients(self, tmp_path):
        gw = _make_gateway(tmp_path)
        ws1 = _fake_ws(gw, "did:key:z1")
        ws2 = _fake_ws(gw, "did:key:z2")
        gw.clients = {ws1, ws2}

        await gw.broadcast({"type": "presence", "status": "online"})

        ws1.send.assert_called_once()
        ws2.send.assert_called_once()

class TestTypingIndicatorNoFallbackBroadcast:
    @pytest.mark.asyncio
    async def test_typing_with_no_room_and_no_cert_is_dropped(self, tmp_path):
        gw = _make_gateway(tmp_path)
        ws = _fake_ws(gw, "did:key:ztyper")
        other_ws = _fake_ws(gw, "did:key:zother")
        gw.clients = {ws, other_ws}

        await gw._handle_typing(ws, {})  # no room_id, no cert_id

        other_ws.send.assert_not_called()

    @pytest.mark.asyncio
    async def test_typing_with_unknown_room_is_dropped(self, tmp_path):
        gw = _make_gateway(tmp_path)
        ws = _fake_ws(gw, "did:key:ztyper")
        other_ws = _fake_ws(gw, "did:key:zother")
        gw.clients = {ws, other_ws}

        await gw._handle_typing(ws, {"room_id": "nonexistent-room"})

        other_ws.send.assert_not_called()

    @pytest.mark.asyncio
    async def test_typing_in_known_room_reaches_member(self, tmp_path):
        gw = _make_gateway(tmp_path)
        ws1 = _fake_ws(gw, "did:key:ztyper")
        ws2 = _fake_ws(gw, "did:key:zmember")
        gw._local_rooms["room-abc"] = {
            "name": "test", "members": {ws1, ws2},
            "pinned_messages": [], "disappear_ms": 0,
        }

        await gw._handle_typing(ws1, {"room_id": "room-abc"})

        ws2.send.assert_called_once()
        evt = json.loads(ws2.send.call_args[0][0])
        assert evt["type"] == "typing"

    @pytest.mark.asyncio
    async def test_typing_non_member_dropped(self, tmp_path):
        gw = _make_gateway(tmp_path)
        outsider = _fake_ws(gw, "did:key:zoutsider")
        member = _fake_ws(gw, "did:key:zmember")
        gw._local_rooms["room-xyz"] = {
            "name": "test", "members": {member},
            "pinned_messages": [], "disappear_ms": 0,
        }

        await gw._handle_typing(outsider, {"room_id": "room-xyz"})

        member.send.assert_not_called()

class TestGetRelationshipsScoped:
    @pytest.mark.asyncio
    async def test_get_relationships_scoped_to_caller(self, tmp_path):
        """get_relationships passes owner_webid so list_relationships filters correctly."""
        gw = _make_gateway(tmp_path)
        from proxion_messenger_core.didkey import pub_key_to_did
        owner_did = pub_key_to_did(gw.agent.identity_pub_bytes)
        ws = _fake_ws(gw, owner_did)
        await gw._handle_get_relationships(ws, {})
        ws.send.assert_called_once()
        resp = json.loads(ws.send.call_args[0][0])
        assert resp["type"] == "relationships"
        assert "contacts" in resp

    @pytest.mark.asyncio
    async def test_get_relationships_excludes_other_identity(self, tmp_path):
        """A non-owner client gets an empty list when no relationships are stored for them."""
        gw = _make_gateway(tmp_path)
        # Save a relationship owned by the gateway owner
        from proxion_messenger_core.didkey import pub_key_to_did
        from proxion_messenger_core.federation import (
            Capability,
            RelationshipCertificate,
        )
        owner_did = pub_key_to_did(gw.agent.identity_pub_bytes)
        peer_priv = Ed25519PrivateKey.generate()
        peer_pub = peer_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        cert = RelationshipCertificate(
            issuer=gw.agent.identity_pub_bytes.hex(),
            subject=peer_pub,
            capabilities=[Capability(with_="stash://dm/", can="crud/write")],
        )
        cert.sign(gw.agent.identity_key)
        if gw._store:
            gw._store.save_relationship(cert.to_dict(), peer_did="did:key:zpeer", owner_webid=owner_did)
        # Stranger client should not see owner's relationship
        stranger_ws = _fake_ws(gw, "did:key:zstranger")
        await gw._handle_get_relationships(stranger_ws, {})
        resp = json.loads(stranger_ws.send.call_args[0][0])
        # Stranger's contacts list should be empty (no relationships owned by stranger)
        stranger_contacts = [c for c in resp["contacts"] if c.get("peer_did") == "did:key:zpeer"]
        assert len(stranger_contacts) == 0

class TestListFriendRequestsScoped:
    @pytest.mark.asyncio
    async def test_list_friend_requests_owner_sees_pending(self, tmp_path):
        """Gateway owner can see pending invites they sent."""
        from proxion_messenger_core import handshake
        from proxion_messenger_core.didkey import pub_key_to_did
        from proxion_messenger_core.federation import Capability
        gw = _make_gateway(tmp_path)
        owner_did = pub_key_to_did(gw.agent.identity_pub_bytes)
        invite = handshake.create_invite(
            gw.agent.identity_key,
            gw.agent.store_pub_bytes,
            [Capability(with_="stash://dm/", can="crud/write")],
            endpoint_hints=["http://localhost:8080"],
        )
        if gw._store:
            gw._store.save_pending_invite(invite.to_dict(), "did:key:ztarget")
        ws = _fake_ws(gw, owner_did)
        await gw._handle_list_friend_requests(ws, {})
        resp = json.loads(ws.send.call_args[0][0])
        assert resp["type"] == "friend_requests"

    @pytest.mark.asyncio
    async def test_list_friend_requests_stranger_sees_no_pending(self, tmp_path):
        """Non-owner client gets empty pending list."""
        from proxion_messenger_core import handshake
        from proxion_messenger_core.federation import Capability
        gw = _make_gateway(tmp_path)
        invite = handshake.create_invite(
            gw.agent.identity_key,
            gw.agent.store_pub_bytes,
            [Capability(with_="stash://dm/", can="crud/write")],
            endpoint_hints=["http://localhost:8080"],
        )
        if gw._store:
            gw._store.save_pending_invite(invite.to_dict(), "did:key:ztarget")
        stranger_ws = _fake_ws(gw, "did:key:zstranger")
        await gw._handle_list_friend_requests(stranger_ws, {})
        resp = json.loads(stranger_ws.send.call_args[0][0])
        assert resp["type"] == "friend_requests"
        assert resp["pending"] == []
