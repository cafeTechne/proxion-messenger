"""Gateway restarts with relays still queued.

A DM queued for a peer gateway that is down lives in pending_relays. The
sending gateway can stop and start again on the same database before the peer
comes back, and an earlier try can reach the peer while its answer is lost.
Either way the peer must show the message exactly once.
"""
import asyncio
import json
import time

import pytest

pytest.importorskip("websockets")
import websockets
from gwharness import free_port, start_gateway
from gwharness import register as _gw_register

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


@pytest.fixture(autouse=True)
def allow_private_relay(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")


def _key_did():
    from proxion_messenger_core.didkey import pub_key_to_did
    k = Ed25519PrivateKey.generate()
    return pub_key_to_did(k.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))


def _make_gw(agent, ws_port, http_port, db_path):
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    from proxion_messenger_core.readstate import ReadState
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                        public_url=f"ws://127.0.0.1:{ws_port}", db_path=db_path)
    return ProxionGateway(agent, {}, {}, cfg, ReadState())


async def _recv_until(ws, pred, timeout=10.0):
    deadline = time.monotonic() + timeout
    seen = []
    while time.monotonic() < deadline:
        try:
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.2))
        except asyncio.TimeoutError:
            continue
        seen.append(msg)
        if pred(msg):
            return msg, seen
    return None, seen


async def _drain(ws):
    while True:
        try:
            await asyncio.wait_for(ws.recv(), timeout=0.15)
        except Exception:
            return


async def _run_on(handle, coro):
    return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(coro, handle.loop))


def _copies(gw, message_id):
    """Stored rows for message_id on gw (every table that holds DMs)."""
    with gw._store._conn() as c:
        return c.execute("SELECT COUNT(*) FROM messages WHERE message_id = ?",
                         (message_id,)).fetchone()[0]


@pytest.mark.asyncio
async def test_queued_dm_survives_sender_restart_and_lost_ack_is_not_duplicated(tmp_path, monkeypatch):
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.didkey import pub_key_to_did

    agent_a, agent_b = AgentState.generate(), AgentState.generate()
    ws_a, http_a, ws_b, http_b = free_port(), free_port(), free_port(), free_port()
    db_a, db_b = str(tmp_path / "a.db"), str(tmp_path / "b.db")
    did_b = pub_key_to_did(agent_b.identity_pub_bytes)

    # 1. A queues a DM for B while B's gateway is down.
    gw_a = _make_gw(agent_a, ws_a, http_a, db_a)
    h_a = start_gateway(gw_a, ws_a, http_a)
    browser = _key_did()
    async with websockets.connect(f"ws://127.0.0.1:{ws_a}") as conn_a:
        await _gw_register(conn_a, browser)
        await _drain(conn_a)
        await conn_a.send(json.dumps({
            "cmd": "local_dm", "target_webid": did_b,
            "target_gateway_url": f"http://127.0.0.1:{http_b}",
            "content": "queued across a restart", "thread_id": "t-restart",
        }))
        pending, seen = await _recv_until(conn_a, lambda m: m.get("type") == "relay_pending")
        assert pending is not None, seen
    message_id = pending["message_id"]

    # 2. A stops before the queue is flushed and comes back on the same db.
    h_a.stop()
    gw_a2 = _make_gw(agent_a, ws_a, http_a, db_a)
    assert [r["id"] for r in gw_a2._store.get_pending_relays()] == [message_id]
    h_a2 = start_gateway(gw_a2, ws_a, http_a)

    # 3. B comes up. The first try reaches B but A dies before recording it,
    #    so the row stays queued (a lost acknowledgement).
    gw_b = _make_gw(agent_b, ws_b, http_b, db_b)
    h_b = start_gateway(gw_b, ws_b, http_b)
    async with websockets.connect(f"ws://127.0.0.1:{ws_b}") as conn_b:
        await _gw_register(conn_b, did_b)
        await _drain(conn_b)
        real_mark = gw_a2._store.mark_relay_delivered

        def _crash_before_recording(relay_id):
            raise RuntimeError("process killed")
        monkeypatch.setattr(gw_a2._store, "mark_relay_delivered", _crash_before_recording)
        await _run_on(h_a2, gw_a2._relay_retry_pass())
        got, seen = await _recv_until(
            conn_b, lambda m: m.get("type") == "message" and m.get("message_id") == message_id)
        assert got is not None, f"B never got the queued DM: {seen}"
        monkeypatch.setattr(gw_a2._store, "mark_relay_delivered", real_mark)
    assert [r["id"] for r in gw_a2._store.get_pending_relays()] == [message_id]
    assert _copies(gw_b, message_id) == 1

    # 4. Both gateways restart. A retries the same row; B must recognise it
    #    from its database (not only its in-memory cache) and not show it again.
    h_a2.stop()
    h_b.stop()
    gw_a3 = _make_gw(agent_a, ws_a, http_a, db_a)
    gw_b2 = _make_gw(agent_b, ws_b, http_b, db_b)
    h_a3 = start_gateway(gw_a3, ws_a, http_a)
    start_gateway(gw_b2, ws_b, http_b)
    with gw_a3._store._conn() as c:   # skip the row's backoff
        c.execute("UPDATE pending_relays SET last_attempt_at = 0")
    async with websockets.connect(f"ws://127.0.0.1:{ws_b}") as conn_b2:
        await _gw_register(conn_b2, did_b)
        await _drain(conn_b2)
        await _run_on(h_a3, gw_a3._relay_retry_pass())
        assert gw_a3._store.get_pending_relays() == [], "the duplicate answer should clear the row"
        dup, _ = await _recv_until(
            conn_b2, lambda m: m.get("type") == "message" and m.get("message_id") == message_id,
            timeout=1.0)
        assert dup is None, "B showed the retried DM a second time"
    assert _copies(gw_b2, message_id) == 1


# ── room messages ───────────────────────────────────────────────────────────

@pytest.fixture
def _loopback_federation(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_INSECURE_FEDERATION", "1")
    for k in ("PROXION_CSS_URL", "PROXION_CSS_EMAIL", "PROXION_CSS_PASSWORD"):
        monkeypatch.setenv(k, "")


def _restart(g):
    g.handle.stop()
    g.start()


def _sql(g, stmt, params=()):
    def _run():
        with g.gw._store._conn() as c:
            c.execute(stmt, params)
    g.call(_run)


@pytest.mark.asyncio
async def test_queued_room_message_survives_both_restarts_exactly_once(tmp_path, _loopback_federation):
    from test_room_multi_gateway import GW, Client, _room, _join
    A, B = GW(tmp_path, "a"), GW(tmp_path, "b")
    alice = await Client("Alice").connect(A)
    bob = await Client("Bob").connect(B)
    try:
        rid, link = await _room(alice)
        await _join(bob, link, rid)
        await bob.close()
        B.handle.stop()

        # Alice writes while Bob's gateway is down: A queues it for B.
        await alice.cmd(cmd="send_room", room_id=rid, content="while b was down")
        sent = await alice.wait_fn(lambda e: e.get("content") == "while b was down")
        assert sent, alice.events
        mid = sent["message_id"]
        deadline = time.monotonic() + 8
        rows = []
        while time.monotonic() < deadline and not rows:
            rows = [r for r in A.call(lambda: A.gw._store.get_pending_relays())
                    if r["id"].startswith("room_message:")]
            await asyncio.sleep(0.05)
        assert len(rows) == 1, "the room message was not queued for the down gateway"
        saved = dict(rows[0])
        await alice.close()

        # A restarts before B is back; then B comes back.
        _restart(A)
        B.start()
        bob = await Client("Bob", bob.agent).connect(B)
        _sql(A, "UPDATE pending_relays SET last_attempt_at = 0")
        await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(
            A.gw._relay_retry_pass(), A.handle.loop))
        assert await bob.wait_fn(lambda e: e.get("message_id") == mid), "B never got it"
        assert not [r for r in A.call(lambda: A.gw._store.get_pending_relays())
                    if r["id"] == saved["id"]]

        # The delete of the queue row was lost (A died right after sending):
        # put it back, restart B, and retry. B must not store or show it twice.
        _sql(A, "INSERT INTO pending_relays (id, to_webid, to_gateway_url, payload_json,"
                " created_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')",
             (saved["id"], saved["to_webid"], saved["to_gateway_url"], saved["payload_json"],
              saved["created_at"], saved["expires_at"]))
        await bob.close()
        _restart(B)
        bob = await Client("Bob", bob.agent).connect(B)
        await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(
            A.gw._relay_retry_pass(), A.handle.loop))
        assert not [r for r in A.call(lambda: A.gw._store.get_pending_relays())
                    if r["id"] == saved["id"]], "the duplicate answer should clear the row"
        dup = await bob.wait_fn(lambda e: e.get("type") == "message" and e.get("message_id") == mid,
                                timeout=1.0)
        assert dup is None, "B showed the retried room message again"
        copies = [m for m in B.call(lambda: B.gw._store.get_messages(rid)) if m["message_id"] == mid]
        assert len(copies) == 1
    finally:
        await alice.close()
        await bob.close()
