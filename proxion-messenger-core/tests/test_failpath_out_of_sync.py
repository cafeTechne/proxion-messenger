"""Two gateways that disagree: one missed a kick while it was down, one
restarted, one has a clock that is far off."""
import asyncio
import time
from datetime import datetime, timedelta, timezone

import pytest

websockets = pytest.importorskip("websockets")


@pytest.fixture(autouse=True)
def _loopback_federation(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    monkeypatch.setenv("PROXION_ALLOW_INSECURE_FEDERATION", "1")
    for k in ("PROXION_CSS_URL", "PROXION_CSS_EMAIL", "PROXION_CSS_PASSWORD"):
        monkeypatch.setenv(k, "")


def _restart(g):
    g.handle.stop()
    g.start()


async def _on(g, coro):
    return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(coro, g.handle.loop))


@pytest.mark.asyncio
async def test_member_kicked_while_their_gateway_was_down_cannot_post(tmp_path):
    """B was down for the kick, so B still lists Bob as a member. Whatever B
    believes, the host must not let Bob's messages into the room, and once B
    hears from the host it drops the room."""
    from test_room_multi_gateway import GW, Client, _room, _join
    A, B = GW(tmp_path, "a"), GW(tmp_path, "b")
    alice = await Client("Alice").connect(A)
    bob = await Client("Bob").connect(B)
    try:
        rid, link = await _room(alice)
        await _join(bob, link, rid)
        await bob.close()
        B.handle.stop()

        await alice.cmd(cmd="kick_member", room_id=rid, webid=bob.did)
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline and bob.did in A.call(
                lambda: [m["member_did"] for m in A.gw._store.get_federated_room_members(rid)
                         if not m.get("departed")]):
            await asyncio.sleep(0.05)

        B.start()
        assert B.call(lambda: rid in B.gw._local_rooms), "B should still be stale here"
        bob = await Client("Bob", bob.agent).connect(B)
        await bob.cmd(cmd="send_room", room_id=rid, content="after the kick")

        # The host flushes its queue (the kick) to B.
        await _on(A, A.gw._relay_retry_pass())
        got = await alice.wait_content("after the kick", timeout=1.5)
        assert got is None, "a kicked member's message reached the room"
        assert not any(m["content"] == "after the kick"
                       for m in A.call(lambda: A.gw._store.get_messages(rid)))
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline and B.call(lambda: rid in B.gw._local_rooms):
            await asyncio.sleep(0.05)
        assert not B.call(lambda: rid in B.gw._local_rooms), "B never learned about the kick"
    finally:
        await alice.close()
        await bob.close()


@pytest.mark.asyncio
async def test_room_keeps_working_after_the_member_gateway_restarts(tmp_path):
    from test_room_multi_gateway import GW, Client, _room, _join
    A, B = GW(tmp_path, "a"), GW(tmp_path, "b")
    alice = await Client("Alice").connect(A)
    bob = await Client("Bob").connect(B)
    try:
        rid, link = await _room(alice)
        await _join(bob, link, rid)
        await bob.close()
        _restart(B)
        bob = await Client("Bob", bob.agent).connect(B)
        await bob.cmd(cmd="send_room", room_id=rid, content="bob after restart")
        assert await alice.wait_content("bob after restart"), "host lost B's binding on restart"
        await alice.cmd(cmd="send_room", room_id=rid, content="alice after restart")
        assert await bob.wait_content("alice after restart")
        await alice.close()
        _restart(A)
        alice = await Client("Alice", alice.agent).connect(A)
        await bob.cmd(cmd="send_room", room_id=rid, content="bob after host restart")
        assert await alice.wait_content("bob after host restart")
    finally:
        await alice.close()
        await bob.close()


# ── clock skew ──────────────────────────────────────────────────────────────

def _host_with_remote_member(tmp_path):
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    from proxion_messenger_core.local_store import LocalStore
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    gw = ProxionGateway(AgentState.generate(), {}, {},
                        GatewayConfig(port=0, db_path=str(tmp_path / "h.db")), ReadState())
    gw._store = LocalStore(str(tmp_path / "h.db"))
    rid = "room-skew"
    remote = "did:key:z6MkRemoteMemberWithAFastClock"
    gw._local_rooms[rid] = {"name": "r", "members": set(), "creator_webid": "did:key:zOwner"}
    gw._store.add_federated_room_member(rid, remote, "http://127.0.0.1:1")
    return gw, rid, remote


@pytest.mark.asyncio
@pytest.mark.parametrize("ahead", [timedelta(days=365), timedelta(hours=3)])
async def test_room_message_from_a_gateway_with_a_fast_clock_is_not_dated_in_the_future(tmp_path, ahead):
    """A future timestamp sorts after every later message, so one gateway with
    a fast clock pins its messages to the bottom of everyone's history."""
    gw, rid, remote = _host_with_remote_member(tmp_path)
    future = (datetime.now(timezone.utc) + ahead).isoformat()
    status, _ = await gw._handle_room_relay({
        "room_id": rid, "from_webid": remote, "message_id": "skew-1",
        "content": "from the future", "timestamp": future})
    assert status.startswith("200")
    stored = datetime.fromisoformat(gw._store.get_message("skew-1")["timestamp"])
    assert stored <= datetime.now(timezone.utc) + timedelta(minutes=5), stored
    # A message written after it, locally, is listed after it.
    gw._store.save_message("later-1", rid, "room", "did:key:zOwner", "Owner", "later",
                           datetime.now(timezone.utc).isoformat())
    ids = [m["message_id"] for m in gw._store.get_messages(rid)]
    assert ids.index("skew-1") < ids.index("later-1"), ids


@pytest.mark.asyncio
async def test_room_message_with_a_slightly_fast_clock_keeps_its_time(tmp_path):
    gw, rid, remote = _host_with_remote_member(tmp_path)
    ts = (datetime.now(timezone.utc) + timedelta(seconds=30)).isoformat()
    await gw._handle_room_relay({"room_id": rid, "from_webid": remote, "message_id": "ok-1",
                                 "content": "x", "timestamp": ts})
    assert datetime.fromisoformat(gw._store.get_message("ok-1")["timestamp"]) == \
        datetime.fromisoformat(ts)


@pytest.mark.asyncio
async def test_old_room_message_keeps_its_time(tmp_path):
    """A message spooled or queued for a day is still dated when it was written."""
    gw, rid, remote = _host_with_remote_member(tmp_path)
    ts = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    await gw._handle_room_relay({"room_id": rid, "from_webid": remote, "message_id": "old-1",
                                 "content": "x", "timestamp": ts})
    assert datetime.fromisoformat(gw._store.get_message("old-1")["timestamp"]) == \
        datetime.fromisoformat(ts)
