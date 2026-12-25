"""Accepting a contact's changed post-quantum signing key from the web UI.

A changed pinned key stops sealing to the contact until the account holding
that contact accepts it. Only that account may, only for the key the pin was
flagged for, and a reconnecting session is told what still awaits a decision.
"""
import asyncio
import json
import time

import pytest
import websockets

from gwharness import free_port, start_gateway
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState

T = 5.0


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for k in ("PROXION_CSS_URL", "PROXION_CSS_EMAIL", "PROXION_CSS_PASSWORD"):
        monkeypatch.setenv(k, "")


def _did():
    return pub_key_to_did(AgentState.generate().identity_pub_bytes)


@pytest.fixture
def gw(tmp_path):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    ws_port, http_port = free_port(), free_port()
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                        db_path=str(tmp_path / "proxion.db"))
    g = ProxionGateway(AgentState.generate(), {}, {}, cfg, ReadState())
    h = start_gateway(g, ws_port, http_port)
    yield g, ws_port, h
    h.stop()


def _seed(g, owner, peer):
    now = int(time.time())
    g._store.save_relationship({"certificate_id": "cert-" + peer[-8:], "subject": "00" * 32,
                                "created_at": now, "expires_at": now + 86400},
                               peer_did=peer, owner_webid=owner)
    assert g._store.pin_peer_pq_sig(peer, "KEY1", "tofu") == "pinned"
    assert g._store.pin_peer_pq_sig(peer, "KEY2", "tofu") == "changed"


async def _recv(conn, pred):
    deadline = time.monotonic() + T
    while time.monotonic() < deadline:
        try:
            m = json.loads(await asyncio.wait_for(conn.recv(), timeout=0.3))
        except asyncio.TimeoutError:
            continue
        if pred(m):
            return m
    return None


async def _reg(conn, did):
    await conn.send(json.dumps({"cmd": "register", "did": did}))
    assert await _recv(conn, lambda m: m.get("type") == "registered")


async def _accept(conn, peer, key):
    await conn.send(json.dumps({"cmd": "accept_peer_pq_key", "peer_did": peer, "expected_pq_sig_pub": key}))
    return await _recv(conn, lambda m: m.get("type") in ("peer_pq_key_accepted", "error"))


def test_only_the_contacts_account_accepts_the_flagged_key(gw):
    g, port, h = gw
    owner, stranger, peer = _did(), _did(), _did()
    _seed(g, owner, peer)

    async def run():
        async with websockets.connect(f"ws://127.0.0.1:{port}") as mine, \
                websockets.connect(f"ws://127.0.0.1:{port}") as other:
            await _reg(mine, owner)
            await _reg(other, stranger)
            err = await _accept(other, peer, "KEY2")
            assert err["type"] == "error" and err["code"] == "E_FORBIDDEN"
            assert g._store.peer_pq_seal_blocked(peer)

            stale = await _accept(mine, peer, "KEY9")
            assert stale == {"type": "peer_pq_key_accepted", "peer_did": peer, "accepted": False}
            assert g._store.peer_pq_seal_blocked(peer)

            bad = await _accept(mine, peer, "")
            assert bad["type"] == "error"

            ok = await _accept(mine, peer, "KEY2")
            assert ok == {"type": "peer_pq_key_accepted", "peer_did": peer, "accepted": True}
            assert not g._store.peer_pq_seal_blocked(peer)
            assert g._store.get_peer_pq_pin(peer)["pq_sig_pub"] == "KEY2"
    asyncio.run(run())


def test_a_reconnecting_account_is_told_what_still_awaits_a_decision(gw):
    g, port, h = gw
    owner, stranger, peer = _did(), _did(), _did()
    _seed(g, owner, peer)

    async def run():
        async with websockets.connect(f"ws://127.0.0.1:{port}") as other:
            await other.send(json.dumps({"cmd": "register", "did": stranger}))
            assert not await _recv(other, lambda m: m.get("type") == "peer_pq_key_changed")
        async with websockets.connect(f"ws://127.0.0.1:{port}") as mine:
            await mine.send(json.dumps({"cmd": "register", "did": owner}))
            ev = await _recv(mine, lambda m: m.get("type") == "peer_pq_key_changed")
            assert ev["peer_did"] == peer and ev["pq_sig_pub"] == "KEY2" and len(ev["fingerprint"]) == 32
    asyncio.run(run())
