"""Operations that race: the same DM sent twice at once, voice channel joins
and leaves interleaving, and a pod restore running while messages are sent."""
import asyncio
import json
import random
import time

import pytest

pytest.importorskip("websockets")
import websockets
from gwharness import free_port, start_gateway
from gwharness import register as _gw_register

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    for k in ("PROXION_CSS_URL", "PROXION_CSS_EMAIL", "PROXION_CSS_PASSWORD"):
        monkeypatch.setenv(k, "")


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


async def _collect(ws, seconds):
    out = []
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            out.append(json.loads(await asyncio.wait_for(ws.recv(), timeout=0.1)))
        except asyncio.TimeoutError:
            continue
        except Exception:
            break
    return out


async def _until(ws, pred, timeout=20.0):
    """Read until a message matching *pred* arrives; returns [it], or [] at the deadline."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            m = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.1))
        except asyncio.TimeoutError:
            continue
        if pred(m):
            return [m]
    return []


async def _drain(ws):
    await _collect(ws, 0.2)


async def _run_on(handle, coro):
    return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(coro, handle.loop))


@pytest.mark.asyncio
@pytest.mark.parametrize("peer_up", [True, False])
async def test_same_dm_sent_twice_at_once_arrives_once(tmp_path, peer_up):
    """Two tabs of one account resend the same message (same id) at the same
    moment, as an outbox flush after a reconnect does."""
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.didkey import pub_key_to_did
    agent_a, agent_b = AgentState.generate(), AgentState.generate()
    ws_a, http_a, ws_b, http_b = free_port(), free_port(), free_port(), free_port()
    gw_a = _make_gw(agent_a, ws_a, http_a, str(tmp_path / "a.db"))
    gw_b = _make_gw(agent_b, ws_b, http_b, str(tmp_path / "b.db"))
    did_b = pub_key_to_did(agent_b.identity_pub_bytes)
    h_a = start_gateway(gw_a, ws_a, http_a)
    if peer_up:
        start_gateway(gw_b, ws_b, http_b)
    me = _key_did()
    mid = "dup-" + "%012x" % random.getrandbits(48)
    cmd = json.dumps({"cmd": "local_dm", "target_webid": did_b, "message_id": mid,
                      "target_gateway_url": f"http://127.0.0.1:{http_b}",
                      "content": "only once", "thread_id": "t-dup"})
    tab1 = await websockets.connect(f"ws://127.0.0.1:{ws_a}")
    tab2 = await websockets.connect(f"ws://127.0.0.1:{ws_a}")
    try:
        for t in (tab1, tab2):
            await _gw_register(t, me)
            await _drain(t)
        if not peer_up:
            await asyncio.gather(tab1.send(cmd), tab2.send(cmd))
            # Each tab's attempt fails (a refused connect takes about 2 s on
            # Windows) and is queued; wait for both, so none is still in flight.
            await asyncio.gather(*(_until(t, lambda m: m.get("type") == "relay_pending"
                                          and m.get("message_id") == mid)
                                   for t in (tab1, tab2)))
            rows = [r["id"] for r in gw_a._store.get_pending_relays()]
            assert rows == [mid], rows
            start_gateway(gw_b, ws_b, http_b)
        async with websockets.connect(f"ws://127.0.0.1:{ws_b}") as conn_b:
            await _gw_register(conn_b, did_b)
            await _drain(conn_b)
            if peer_up:
                await asyncio.gather(tab1.send(cmd), tab2.send(cmd))
            else:
                await _run_on(h_a, gw_a._relay_retry_pass())
            is_it = lambda m: m.get("type") == "message" and m.get("message_id") == mid
            got = await _until(conn_b, is_it)
            # A second copy would come right behind the first.
            got += [m for m in await _collect(conn_b, 1.0) if is_it(m)]
            assert len(got) == 1, got
        assert gw_a._store.get_pending_relays() == []
        for g in (gw_a, gw_b):
            with g._store._conn() as c:
                n = c.execute("SELECT COUNT(*) FROM messages WHERE message_id = ?", (mid,)).fetchone()[0]
            assert n == 1
    finally:
        await tab1.close()
        await tab2.close()


# ── voice channels ──────────────────────────────────────────────────────────

class _WS:
    """A socket whose send yields to the loop, so concurrent handlers interleave."""

    def __init__(self):
        self.sent = []

    async def send(self, m):
        await asyncio.sleep(0)
        self.sent.append(json.loads(m))


def _voice_gw(tmp_path):
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    return ProxionGateway(AgentState.generate(), {}, {},
                          GatewayConfig(port=0, db_path=str(tmp_path / "v.db")), ReadState())


def _member(gw, rid, did):
    ws = _WS()
    gw.clients.add(ws)
    gw._client_webids[ws] = did
    gw._webid_sockets.setdefault(did, set()).add(ws)
    gw._local_rooms[rid]["members"].add(ws)
    return ws


def _participants(gw, rid):
    ch = gw._voice_channels.get(rid)
    return set(ch["members"]) if ch else set()


@pytest.mark.asyncio
async def test_interleaved_voice_joins_and_leaves_settle_consistently(tmp_path):
    gw = _voice_gw(tmp_path)
    rid = "room-voice"
    gw._local_rooms[rid] = {"name": "v", "members": set(), "creator_webid": "did:key:zO"}
    dids = [_key_did() for _ in range(5)]
    socks = [_member(gw, rid, d) for d in dids]
    rng = random.Random(7)
    ops = []
    for _ in range(20):
        for ws in socks:
            ops.append((ws, rng.choice(["join", "leave"])))
    rng.shuffle(ops)

    async def run(ws, op):
        if op == "join":
            await gw._handle_join_voice_channel(ws, {"channel_id": rid})
        else:
            await gw._handle_leave_voice_channel(ws, {"channel_id": rid})
    await asyncio.gather(*(run(ws, op) for ws, op in ops))
    # Everyone joins once more, all at once: every pair must have met.
    for ws in socks:
        ws.sent.clear()
    await asyncio.gather(*(gw._handle_join_voice_channel(ws, {"channel_id": rid}) for ws in socks))
    assert _participants(gw, rid) == set(dids)
    for ws, did in zip(socks, dids):
        others = {d for d in dids if d != did}
        met = {e["peer_webid"] for e in ws.sent
               if e.get("type") in ("voice_peer_joined", "voice_peer_present")}
        assert others <= met, (did, met)
    await asyncio.gather(*(gw._handle_leave_voice_channel(ws, {"channel_id": rid}) for ws in socks))
    assert _participants(gw, rid) == set()
    assert rid not in gw._voice_channels


@pytest.mark.asyncio
async def test_leave_from_a_tab_not_in_the_call_keeps_the_other_tab_in_it(tmp_path):
    """Tab 1 joined, then tab 2 of the same account took the call over. Tab 1
    hanging up its stale call must not drop tab 2, as closing tab 1 does not."""
    gw = _voice_gw(tmp_path)
    rid = "room-tabs"
    gw._local_rooms[rid] = {"name": "v", "members": set(), "creator_webid": "did:key:zO"}
    me, other = _key_did(), _key_did()
    tab1, tab2 = _member(gw, rid, me), _member(gw, rid, me)
    peer = _member(gw, rid, other)
    await gw._handle_join_voice_channel(peer, {"channel_id": rid})
    await gw._handle_join_voice_channel(tab1, {"channel_id": rid})
    await gw._handle_join_voice_channel(tab2, {"channel_id": rid})
    peer.sent.clear()
    await gw._handle_leave_voice_channel(tab1, {"channel_id": rid})
    assert me in _participants(gw, rid), "the stale tab's leave dropped the live call"
    assert not any(e.get("type") == "voice_peer_left" for e in peer.sent)
    # The tab that is in the call can still leave.
    await gw._handle_leave_voice_channel(tab2, {"channel_id": rid})
    assert me not in _participants(gw, rid)
    assert any(e.get("type") == "voice_peer_left" and e.get("peer_webid") == me for e in peer.sent)


# ── restore while sending ───────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_pod_restore_racing_live_sends_loses_and_duplicates_nothing(tmp_path):
    from test_failpath_pod_outage import FlakyPod, _dm_uri
    from proxion_messenger_core.local_store import LocalStore
    from unittest.mock import MagicMock
    gw = _voice_gw(tmp_path)
    gw._store = LocalStore(str(tmp_path / "v.db"))
    pod = FlakyPod()
    gw._pod_webid = "https://pod.example/profile/card#me"
    gw.own_pod_clients[gw._pod_webid] = (MagicMock(), pod)
    # The pod holds 30 DMs from another device; 10 of them are also being
    # written here right now (same ids), and 20 are new live messages.
    for i in range(30):
        pod.files[_dm_uri("thread-r", f"m{i}")] = json.dumps({
            "message_id": f"m{i}", "thread_id": "thread-r", "from_webid": "did:key:zP",
            "content": f"pod {i}", "timestamp": f"2026-12-26T10:00:{i:02d}+00:00"}).encode()

    async def live(i):
        await asyncio.sleep(0)
        gw._store.save_message(f"m{i}" if i < 10 else f"live{i}", "thread-r", "dm",
                               "did:key:zMe", "Me", f"live {i}", f"2026-12-26T11:00:{i:02d}+00:00")
        await gw._sync_local_dm_to_pod("thread-r", {"message_id": f"live{i}", "content": f"live {i}"})

    await asyncio.gather(gw._restore_local_dms_from_pod(), *(live(i) for i in range(30)))
    with gw._store._conn() as c:
        rows = c.execute("SELECT message_id, COUNT(*) n FROM messages WHERE thread_id = ? "
                         "GROUP BY message_id", ("thread-r",)).fetchall()
    counts = {r[0]: r[1] for r in rows}
    assert all(n == 1 for n in counts.values()), counts
    assert {f"m{i}" for i in range(30)} <= set(counts)
    assert {f"live{i}" for i in range(10, 30)} <= set(counts)
