"""Per-peer pins for sealed relay envelopes: the peer gateway's ML-DSA-87 key
(from a signed invite or acceptance, else trust on first use), the highest
inbound key epoch, the sticky PXE flag, and what a changed key does."""
from __future__ import annotations

import asyncio
import json
import os

import pytest
import websockets

from proxion_messenger_core import inbound_keys as ik
from proxion_messenger_core import relay_envelope as rel
from proxion_messenger_core._store import _sqlcipher, _sqlite
from proxion_messenger_core.local_store import LocalStore

from test_contacts_presence_federation import _client_did, _gateway, _register, _wait

DAY = ik.EPOCH_SECONDS
E0 = 20000
T0 = E0 * DAY + 3600
PEER = "did:key:z6MkpeerAAAA"


@pytest.fixture
def clock(monkeypatch):
    now = {"t": T0}
    monkeypatch.setattr(ik, "clock", lambda: now["t"])
    return now


# ── the store ──────────────────────────────────────────────────────────────


def test_pin_outcomes_and_the_changed_flag(tmp_path):
    s = LocalStore(str(tmp_path / "s.db"))
    assert s.get_peer_pq_pin(PEER) is None and not s.peer_pq_seal_blocked(PEER)
    assert s.pin_peer_pq_sig(PEER, "KEY1", "invite") == "pinned"
    assert s.pin_peer_pq_sig(PEER, "KEY1") == "same"
    assert s.get_peer_pq_pin(PEER)["source"] == "invite"
    assert s.pin_peer_pq_sig(PEER, "KEY2") == "changed"
    assert s.peer_pq_seal_blocked(PEER)
    assert s.pin_peer_pq_sig(PEER, "KEY2") == "still_changed"
    assert s.pin_peer_pq_sig(PEER, "KEY3") == "changed"  # flagged again for another key
    pin = s.get_peer_pq_pin(PEER)
    assert pin["pq_sig_pub"] == "KEY1" and pin["changed_pq_sig_pub"] == "KEY3"
    assert not s.accept_peer_pq_key_change(PEER, "KEY2")  # a stale prompt pins nothing
    assert s.accept_peer_pq_key_change(PEER, "KEY3")
    pin = s.get_peer_pq_pin(PEER)
    assert (pin["pq_sig_pub"], pin["key_changed"], pin["source"]) == ("KEY3", 0, "accepted")
    assert not s.peer_pq_seal_blocked(PEER)
    s.close()


def test_epoch_only_rises_and_pxe_is_sticky(tmp_path):
    s = LocalStore(str(tmp_path / "s.db"))
    s.pin_peer_pq_sig(PEER, "KEY1")
    assert not s.peer_pxe_capable(PEER) and s.get_peer_pq_pin(PEER)["max_epoch"] == -1
    s.note_peer_inbound_key(PEER, 7, True)
    s.note_peer_inbound_key(PEER, 5, False)
    pin = s.get_peer_pq_pin(PEER)
    assert pin["max_epoch"] == 7 and s.peer_pxe_capable(PEER)
    s.note_peer_inbound_key("did:key:z6Mknopin", 3, True)  # no pin: nothing recorded
    assert s.get_peer_pq_pin("did:key:z6Mknopin") is None
    s.close()


@pytest.mark.parametrize("keyed", [False, True])
def test_migration_adds_the_table_to_an_existing_database(tmp_path, keyed):
    if keyed and not _sqlcipher.available():
        pytest.skip("sqlcipher3 driver not installed")
    key = os.urandom(32) if keyed else None
    path = str(tmp_path / "old.db")
    s = LocalStore(path, db_key=key)
    s.save_display_name("did:key:z6Mkold", "old friend")
    s.close()
    # Put the file back the way schema 80 left it.
    conn = _sqlite.connect(path, key)
    conn.execute("DROP TABLE peer_pq_pins")
    conn.execute("UPDATE schema_version SET version = 80")
    conn.commit()
    conn.close()
    s = LocalStore(path, db_key=key)
    try:
        conn = _sqlite.connect(path, key)
        assert conn.execute("SELECT version FROM schema_version").fetchone()[0] == LocalStore._SCHEMA_VERSION
        conn.close()
        assert s.get_display_name("did:key:z6Mkold") == "old friend"
        assert s.pin_peer_pq_sig(PEER, "KEY1") == "pinned"
        assert s._integrity_ok
    finally:
        s.close()


# ── discovery (trust on first use) ─────────────────────────────────────────


def _plain_gateway(tmp_path, name):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    cfg = GatewayConfig(host="127.0.0.1", port=1, http_port=2, db_path=str(tmp_path / f"{name}.db"))
    return ProxionGateway(AgentState.generate(), {}, {}, cfg, ReadState())


def _vaulted_gateway(tmp_path, name):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    d = tmp_path / name
    d.mkdir()
    cfg = GatewayConfig(host="127.0.0.1", port=1, http_port=2, db_path=str(d / "proxion.db"),
                        vault_dek=os.urandom(32))
    return ProxionGateway(AgentState.generate(), {}, {}, cfg, ReadState())


@pytest.mark.skipif(not _sqlcipher.available(), reason="sqlcipher3 driver not installed")
@pytest.mark.asyncio
async def test_discovery_pins_on_first_use_and_a_changed_key_stops_sealing(tmp_path, clock):
    a = _plain_gateway(tmp_path, "a")
    b = _vaulted_gateway(tmp_path, "b")
    sent = []

    async def _capture(identity, msg):
        sent.append((identity, json.loads(msg)))
    a._send_to_identity = _capture
    try:
        did_b = b._own_gateway_did()
        disc = b._build_discovery_data()
        got = a._note_peer_pq_discovery(did_b, disc)
        pin = a._store.get_peer_pq_pin(did_b)
        assert pin["pq_sig_pub"] == disc["pq_sig_pub"] and pin["source"] == "tofu"
        # The current descriptor verifies; next is outside its window today.
        assert [e for e, _pub, _na in got] == [E0]
        assert pin["max_epoch"] == E0 and pin["pxe_capable"] == 1

        # A later document without descriptors never clears the flag.
        bare = {k: v for k, v in disc.items() if k != "inbound_keys"}
        assert a._note_peer_pq_discovery(did_b, bare) == []
        assert a._store.peer_pxe_capable(did_b)

        # Descriptors signed by another key do not verify against the pin.
        c = _vaulted_gateway(tmp_path, "c")
        forged = dict(disc, inbound_keys=c._build_discovery_data()["inbound_keys"])
        assert a._note_peer_pq_discovery(did_b, forged) == []
        # A different key whose binding does not verify is ignored, not flagged.
        assert a._pin_peer_pq_sig(did_b, c._own_pq_sig_pub_b64, disc["pq_sig_bind"], "tofu") is None
        assert not a._store.peer_pq_seal_blocked(did_b)

        # A different key with a valid binding (signed by b's identity): flagged.
        other_pq = rel.derive_mldsa87_key(os.urandom(32))
        other_pub = rel.b64u(other_pq.public_key().public_bytes_raw())
        bind = rel.build_pq_sig_binding(did_b, b.agent.identity_key, other_pq)
        swapped = dict(disc, pq_sig_pub=other_pub, pq_sig_bind=bind)
        assert a._note_peer_pq_discovery(did_b, swapped) == []
        await asyncio.sleep(0)
        assert a._store.peer_pq_seal_blocked(did_b)
        assert a._store.get_peer_pq_pin(did_b)["pq_sig_pub"] == disc["pq_sig_pub"]
        with a._store._conn() as conn:
            events = conn.execute("SELECT severity, details FROM security_events "
                                  "WHERE event_type = 'peer_pq_sig_key_changed'").fetchall()
        assert len(events) == 1 and events[0]["severity"] == "critical"
        assert did_b in events[0]["details"]
        assert [m["type"] for _o, m in sent] == ["peer_pq_key_changed"]
        assert sent[0][0] == a._own_gateway_did() and sent[0][1]["peer_did"] == did_b
        assert sent[0][1]["pq_sig_pub"] == other_pub
        # The old key's descriptors no longer verify while the change is pending,
        # and the same new key again is not reported twice.
        assert a._note_peer_pq_discovery(did_b, disc) == []
        a._note_peer_pq_discovery(did_b, swapped)
        await asyncio.sleep(0)
        assert len(sent) == 1
        c._store.close()
    finally:
        a._store.close()
        b._store.close()


# ── invites ────────────────────────────────────────────────────────────────


@pytest.fixture
def _local_federation(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    monkeypatch.setenv("PROXION_ALLOW_INSECURE_FEDERATION", "1")


def test_invite_carries_the_key_under_its_signature(tmp_path):
    from proxion_messenger_core.federation import FederationInvite
    from proxion_messenger_core.handshake import _ed25519_verify
    gw = _plain_gateway(tmp_path, "a")
    try:
        from proxion_messenger_core import handshake
        inv = handshake.create_invite(gw.agent.identity_key, gw.agent.store_pub_bytes, [],
                                      endpoint_hints=["https://a.example"],
                                      pq_sig=gw._own_pq_sig_for_invite())
        d = FederationInvite.from_dict(json.loads(json.dumps(inv.to_dict())), strict=True)
        assert d.verify(_ed25519_verify)
        assert rel.verify_pq_sig_binding(gw._own_gateway_did(), d.issuer["pq_sig_pub"],
                                         d.issuer["pq_sig_bind"])
        d.issuer["pq_sig_pub"] = rel.b64u(os.urandom(rel.MLDSA87_PUB_BYTES))
        assert not d.verify(_ed25519_verify)
        # Without a key: the invite is as before.
        old = handshake.create_invite(gw.agent.identity_key, gw.agent.store_pub_bytes, [])
        assert "pq_sig_pub" not in old.issuer
    finally:
        gw._store.close()


@pytest.mark.asyncio
async def test_new_contacts_pin_from_the_invite_and_acceptance(tmp_path, _local_federation):
    a, b = _gateway(tmp_path, "a"), _gateway(tmp_path, "b")
    async with websockets.connect(f"ws://127.0.0.1:{a[2]}") as conn_a, \
               websockets.connect(f"ws://127.0.0.1:{b[2]}") as conn_b:
        await _register(conn_a, _client_did(), "alice")
        await _register(conn_b, _client_did(), "bob")
        await conn_a.send(json.dumps({"cmd": "send_friend_request",
                                      "target_address": f"{b[0]._own_gateway_did()}@{b[3]}"}))
        r = await _wait(conn_b, lambda m: m.get("type") == "friend_request_received")
        await conn_b.send(json.dumps({"cmd": "accept_friend_request", "invitation_id": r["invitation_id"]}))
        assert await _wait(conn_b, lambda m: m.get("type") == "friend_request_accepted")
        assert await _wait(conn_a, lambda m: m.get("type") == "contact_added")
    did_a, did_b = a[0]._own_gateway_did(), b[0]._own_gateway_did()
    pin_on_b = b[0]._store.get_peer_pq_pin(did_a)
    pin_on_a = a[0]._store.get_peer_pq_pin(did_b)
    assert pin_on_b["pq_sig_pub"] == a[0]._own_pq_sig_pub_b64 and pin_on_b["source"] == "invite"
    assert pin_on_a["pq_sig_pub"] == b[0]._own_pq_sig_pub_b64 and pin_on_a["source"] == "invite"
    # A later discovery of the same key keeps the invite pin.
    assert a[0]._pin_peer_pq_sig(did_b, b[0]._own_pq_sig_pub_b64, b[0]._own_pq_sig_bind, "tofu") == "same"
    assert a[0]._store.get_peer_pq_pin(did_b)["source"] == "invite"


@pytest.mark.asyncio
async def test_old_peers_without_a_key_still_become_contacts(tmp_path, _local_federation, monkeypatch):
    a, b = _gateway(tmp_path, "a"), _gateway(tmp_path, "b")
    # b behaves like a gateway from before the key existed.
    monkeypatch.setattr(b[0], "_own_pq_sig_bind", None)
    async with websockets.connect(f"ws://127.0.0.1:{a[2]}") as conn_a, \
               websockets.connect(f"ws://127.0.0.1:{b[2]}") as conn_b:
        await _register(conn_a, _client_did(), "alice")
        await _register(conn_b, _client_did(), "bob")
        await conn_b.send(json.dumps({"cmd": "send_friend_request",
                                      "target_address": f"{a[0]._own_gateway_did()}@{a[3]}"}))
        r = await _wait(conn_a, lambda m: m.get("type") == "friend_request_received")
        await conn_a.send(json.dumps({"cmd": "accept_friend_request", "invitation_id": r["invitation_id"]}))
        assert await _wait(conn_a, lambda m: m.get("type") == "friend_request_accepted")
    assert a[0]._store.get_peer_pq_pin(b[0]._own_gateway_did()) is None
    assert [r for r in a[0]._store.list_relationships() if r["peer_did"] == b[0]._own_gateway_did()]
