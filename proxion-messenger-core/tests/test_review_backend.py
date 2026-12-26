"""Backend review regressions: DM relay confidentiality, relay input handling
and DM edit authorship."""
from __future__ import annotations

import base64
import json
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.federation import Capability, RelationshipCertificate
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.persist import AgentState


def _gateway(tmp_path, name="gw.db"):
    return ProxionGateway(AgentState.generate(), {}, {},
                          GatewayConfig(host="127.0.0.1", db_path=str(tmp_path / name)))


def _ws():
    ws = AsyncMock()
    ws.__hash__ = lambda self: id(self)
    ws.__eq__ = lambda self, other: self is other
    ws.remote_address = ("127.0.0.1", 1)
    return ws


def _events(ws):
    return [json.loads(c[0][0]) for c in ws.send.call_args_list]


def _relationship(gw, peer):
    peer_did = pub_key_to_did(peer.identity_pub_bytes)
    cert = RelationshipCertificate(
        issuer=gw.agent.identity_pub_bytes.hex(), subject=peer.identity_pub_bytes.hex(),
        capabilities=[Capability(with_="stash://dm/", can="crud/write")])
    cert.sign(gw.agent.identity_key)
    gw._store.save_relationship(cert.to_dict(), peer_did=peer_did)
    return cert.certificate_id, peer_did


@pytest.mark.asyncio
async def test_review_sealed_dm_outer_payload_has_no_plaintext(tmp_path, monkeypatch):
    """A DM sealed to a legacy peer gateway must not carry the message body or
    its signature outside the seal (the fanout and retry paths already omit them)."""
    monkeypatch.setenv("PROXION_REQUIRE_AUTH", "0")
    gw = _gateway(tmp_path)
    peer = AgentState.generate()
    peer_did = pub_key_to_did(peer.identity_pub_bytes)
    seal_pub = base64.urlsafe_b64encode(
        X25519PrivateKey.generate().public_key().public_bytes_raw()).rstrip(b"=").decode()
    monkeypatch.setattr(gw, "_resolve_peer_gateway", lambda did: "https://peer.example")
    monkeypatch.setattr(gw, "_resolve_peer_x25519_pub", lambda did: seal_pub)
    sent = AsyncMock(return_value=True)
    monkeypatch.setattr(gw, "_send_to_peer", sent)

    ws = _ws()
    me = pub_key_to_did(gw.agent.identity_pub_bytes)
    gw.clients.add(ws)
    await gw.process_command(ws, {"cmd": "register", "did": me})
    secret = "the meeting is at the north gate"
    await gw.process_command(ws, {"cmd": "local_dm", "target_webid": peer_did,
                                  "content": secret, "message_id": "m-seal-1"})

    assert sent.await_count == 1
    legacy = sent.await_args.kwargs["legacy_payload"]
    assert legacy["content_type"] == "sealed_dm"
    assert secret not in json.dumps(legacy), legacy
    assert "signature" not in legacy, legacy


@pytest.mark.asyncio
async def test_review_plain_relay_never_resolves_https_webid(tmp_path, monkeypatch):
    """An unauthenticated POST /relay naming an HTTPS WebID as sender must be
    refused before any network lookup: the plain DM path only accepts did:key
    senders, and the lookup is a blocking fetch on the event loop."""
    import proxion_messenger_core.webid_verify as wv
    calls = []
    monkeypatch.setattr(wv, "get_webid_pub_hex", lambda *a, **k: calls.append(a) or None)
    gw = _gateway(tmp_path)
    body = json.dumps({
        "from_webid": "https://slow.attacker.example/profile/card#me",
        "to_webid": pub_key_to_did(gw.agent.identity_pub_bytes),
        "message_id": "m-1",
        "content": "x",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "signature": "AAAA",
        "relay_nonce": "deadbeef",
    }).encode()
    status, _ = await gw._handle_relay_post(body, client_ip="203.0.113.9")
    assert not status.startswith("2"), status
    assert calls == [], "the gateway fetched an attacker-chosen WebID on the event loop"


@pytest.mark.asyncio
async def test_review_relay_dm_edit_cannot_rewrite_others_messages(tmp_path, monkeypatch):
    """On the relay DM path a participant may edit only messages they wrote,
    as on the local edit path; update_message is a global UPDATE by id."""
    gw = _gateway(tmp_path)
    gw._force_auth = True
    peer = AgentState.generate()
    cert_id, peer_did = _relationship(gw, peer)
    owner = gw._own_gateway_did()
    monkeypatch.setattr(gw, "_resolve_peer_gateway", lambda did: None)

    gw._store.save_message("m-owner", cert_id, "dm", owner, "Owner",
                           "what the owner said", datetime.now(timezone.utc).isoformat())
    gw._store.save_message("m-room", "room-1", "room", "did:key:zOther", "Other",
                           "a room message", datetime.now(timezone.utc).isoformat())

    ws_peer = _ws()
    gw.clients.add(ws_peer)
    gw._client_webids[ws_peer] = peer_did  # a proven session (auth enforced)
    for mid in ("m-owner", "m-room"):
        await gw.process_command(ws_peer, {"cmd": "edit_message", "cert_id": cert_id,
                                           "message_id": mid, "content": "forged"})
    assert gw._store.get_message("m-owner")["content"] == "what the owner said"
    assert gw._store.get_message("m-room")["content"] == "a room message"

    # The author can still edit their own message.
    ws_owner = _ws()
    gw.clients.add(ws_owner)
    gw._client_webids[ws_owner] = owner
    await gw.process_command(ws_owner, {"cmd": "edit_message", "cert_id": cert_id,
                                        "message_id": "m-owner", "content": "revised"})
    assert gw._store.get_message("m-owner")["content"] == "revised"


@pytest.mark.asyncio
async def test_review_unauthenticated_socket_gets_no_relayed_dm(tmp_path, monkeypatch):
    """With auth enforced, a socket that connected but never proved an identity
    must not receive DMs relayed to the gateway's own DID (the one-user
    fallback in _sockets_for handed them to every connected socket)."""
    import asyncio
    import secrets
    import httpx
    import websockets
    from gwharness import start_gateway
    from proxion_messenger_core.relay import sign_relay_message

    monkeypatch.setenv("PROXION_REQUIRE_AUTH", "1")
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    gw = ProxionGateway(AgentState.generate(), {}, {}, GatewayConfig(
        host="127.0.0.1", port=0, http_port=0, db_path=str(tmp_path / "live.db")))
    handle = start_gateway(gw, 0, 0)
    gw_did = gw._own_gateway_did()
    sender = AgentState.generate()
    sender_did = pub_key_to_did(sender.identity_pub_bytes)

    async with websockets.connect(f"ws://127.0.0.1:{handle.ws_port}") as eve:
        await asyncio.wait_for(eve.recv(), 5)  # the config frame every socket gets
        ts = datetime.now(timezone.utc).isoformat()
        nonce = secrets.token_hex(8)
        body = {"from_webid": sender_did, "to_webid": gw_did, "message_id": "m-live-1",
                "content": "for the owner only", "timestamp": ts, "relay_nonce": nonce,
                "signature": sign_relay_message(sender.identity_key, sender_did, gw_did,
                                                "m-live-1", "for the owner only", ts, nonce)}
        async with httpx.AsyncClient() as http:
            r = await http.post(f"http://127.0.0.1:{handle.http_port}/relay", json=body)
        assert r.status_code in (200, 202), r.text
        got = []
        try:
            while True:
                got.append(json.loads(await asyncio.wait_for(eve.recv(), 1.0)))
        except (asyncio.TimeoutError, websockets.ConnectionClosed):
            pass
    assert not any(e.get("message_id") == "m-live-1" for e in got), got


@pytest.mark.asyncio
async def test_review_broadcast_skips_anonymous_sockets(tmp_path):
    """broadcast() carries pod-polled messages, new relationships and presence
    when no narrower audience is known; with auth enforced an unregistered
    socket must not get them."""
    gw = _gateway(tmp_path)
    gw._force_auth = True
    eve, owner = _ws(), _ws()
    gw.clients.update({eve, owner})
    gw._client_webids[owner] = gw._own_gateway_did()
    await gw.broadcast({"type": "relationship_established", "certificate_id": "c1",
                        "peer_did": "did:key:zPeer"})
    assert _events(owner) and _events(owner)[0]["type"] == "relationship_established"
    assert _events(eve) == []


@pytest.mark.asyncio
async def test_review_room_edit_delete_relay_stay_in_their_room(tmp_path):
    """A room's owner may edit or delete other members' messages in THAT room
    only. update_message/delete_message act on any id in the store, so a relay
    naming a DM's message under the room must not touch the DM."""
    gw = _gateway(tmp_path)
    owner = "did:key:z6MkRoomOwnerElsewhere"
    gw._local_rooms["room-1"] = {"creator_webid": owner, "members": set()}
    gw._store.add_room_member("room-1", owner)
    ts = datetime.now(timezone.utc).isoformat()
    gw._store.save_message("m-dm", "cert-friend", "relay", "did:key:zFriend", "F",
                           "private words", ts)
    gw._store.save_message("m-in-room", "room-1", "relay", "did:key:zMember", "M",
                           "room words", ts)

    await gw._handle_room_edit_relay({
        "room_id": "room-1", "message_id": "m-dm", "new_content": "forged",
        "from_webid": owner, "_relay_sender_established": True})
    await gw._handle_room_delete_relay({
        "room_id": "room-1", "message_id": "m-dm",
        "from_webid": owner, "_relay_sender_established": True})
    row = gw._store.get_message("m-dm")
    assert row is not None and row["content"] == "private words"

    # Owner authority inside the room still works.
    await gw._handle_room_edit_relay({
        "room_id": "room-1", "message_id": "m-in-room", "new_content": "moderated",
        "from_webid": owner, "_relay_sender_established": True})
    assert gw._store.get_message("m-in-room")["content"] == "moderated"


@pytest.mark.asyncio
async def test_review_receipt_never_resolves_https_webid(tmp_path, monkeypatch):
    """Same as the plain relay: a receipt naming an HTTPS sender is refused
    before any network lookup (receipts only come from did:key contacts)."""
    import proxion_messenger_core.webid_verify as wv
    calls = []
    monkeypatch.setattr(wv, "get_webid_pub_hex", lambda *a, **k: calls.append(a) or None)
    gw = _gateway(tmp_path)
    body = json.dumps({
        "from_did": "https://slow.attacker.example/profile/card#me",
        "to_did": pub_key_to_did(gw.agent.identity_pub_bytes),
        "message_id": "m-1", "thread_id": "t",
        "timestamp": datetime.now(timezone.utc).isoformat(), "signature": "AAAA",
    }).encode()
    status, _ = await gw._handle_relay_receipt_post(body)
    assert not status.startswith("2"), status
    assert calls == []
