"""The Solid pod is down (5xx, timeouts, refused connections) while the
gateway writes to it or reads from it.

The gateway must not crash, must not drop a write it could not make (it is
queued and retried when the pod is back), must not resurrect something
deleted meanwhile, and must not leave room data on the pod under weaker
access control than it asked for.
"""
import hashlib
import json
from unittest.mock import MagicMock, patch

import pytest

from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.solid_client import SolidError


class FlakyPod:
    """An in-memory pod that can go down. While down every call fails the
    way a real outage does: 503, a timeout, or a refused connection."""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.down: str | None = None   # None, "503", "timeout" or "refused"
        self.calls = []

    def _check(self, op, uri):
        self.calls.append((op, uri))
        if self.down == "503":
            raise SolidError(f"{op} {uri}: HTTP 503", status_code=503)
        if self.down == "timeout":
            raise SolidError(f"{op} {uri} failed: timed out")
        if self.down == "refused":
            raise ConnectionRefusedError(111, "Connection refused")

    def put(self, uri, data, content_type="application/json", **_kw):
        self._check("put", uri)
        self.files[uri] = data

    def get(self, uri, **_kw):
        self._check("get", uri)
        if uri not in self.files:
            raise SolidError("not found", status_code=404)
        return self.files[uri]

    def delete(self, uri, **_kw):
        self._check("delete", uri)
        if self.files.pop(uri, None) is None:
            raise SolidError("not found", status_code=404)

    def list(self, uri, **_kw):
        self._check("list", uri)
        kids = set()
        for k in self.files:
            if k.startswith(uri) and k != uri:
                rest = k[len(uri):]
                kids.add(uri + rest.split("/")[0] + ("/" if "/" in rest else ""))
        if not kids:
            raise SolidError("not found", status_code=404)
        return sorted(kids)


@pytest.fixture
def gw(tmp_path):
    g = ProxionGateway(AgentState.generate(), {}, {},
                       GatewayConfig(port=0, db_path=str(tmp_path / "gw.db")), ReadState())
    g._store = LocalStore(str(tmp_path / "gw.db"))
    pod = FlakyPod()
    g._pod_webid = "https://pod.example/profile/card#me"
    g.own_pod_clients[g._pod_webid] = (MagicMock(), pod)
    g._test_pod = pod
    return g


def _dm_uri(thread_id, message_id):
    return f"stash://pod/local_dms/{hashlib.sha256(thread_id.encode()).hexdigest()[:16]}/{message_id}.json"


MODES = ["503", "timeout", "refused"]


# ── message writes ──────────────────────────────────────────────────────────

@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_local_dm_written_during_outage_reaches_pod_when_it_returns(gw, mode):
    pod = gw._test_pod
    pod.down = mode
    msg = {"message_id": "dm-1", "from_webid": "did:key:zA", "content": "hi",
           "timestamp": "2026-12-26T10:00:00+00:00"}
    await gw._sync_local_dm_to_pod("thread-1", msg)   # must not raise
    uri = _dm_uri("thread-1", "dm-1")
    assert uri not in pod.files
    assert [o["uri"] for o in gw._store.list_pending_pod_ops()] == [uri], \
        "the failed write was dropped instead of queued"

    # Still down: the retry fails and the write stays queued.
    await gw._flush_pending_pod_ops()
    assert [o["uri"] for o in gw._store.list_pending_pod_ops()] == [uri]

    pod.down = None
    await gw._flush_pending_pod_ops()
    assert json.loads(pod.files[uri])["content"] == "hi"
    assert gw._store.list_pending_pod_ops() == []


@pytest.mark.asyncio
async def test_local_dm_deleted_before_the_pod_returns_is_not_resurrected(gw):
    pod = gw._test_pod
    pod.down = "503"
    await gw._sync_local_dm_to_pod("thread-1", {"message_id": "dm-2", "content": "oops"})
    assert await gw._delete_local_dm_on_pod("thread-1", "dm-2") is False
    pod.down = None
    await gw._flush_pending_pod_ops()
    assert _dm_uri("thread-1", "dm-2") not in pod.files, "a deleted DM was written to the pod"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_room_message_written_during_outage_reaches_pod_when_it_returns(gw, mode):
    pod = gw._test_pod
    pod.down = mode
    event = {"type": "message", "message_id": "rm-1", "room_id": "room1",
             "from_webid": "did:key:zA", "content": "hello room",
             "timestamp": "2026-12-26T10:00:00+00:00"}
    await gw._sync_room_message_to_pod("room1", event)   # must not raise
    uri = "stash://pod/rooms/room1/messages/rm-1.json"
    assert [o["uri"] for o in gw._store.list_pending_pod_ops()] == [uri], \
        "the failed room write was dropped instead of queued"
    pod.down = None
    await gw._flush_pending_pod_ops()
    assert json.loads(pod.files[uri])["content"] == "hello room"
    assert gw._store.list_pending_pod_ops() == []


@pytest.mark.asyncio
async def test_room_message_deleted_before_the_pod_returns_is_not_resurrected(gw):
    pod = gw._test_pod
    pod.down = "timeout"
    await gw._sync_room_message_to_pod("room1", {"message_id": "rm-2", "content": "x"})
    assert await gw._delete_room_message_on_pod("room1", "rm-2") is False
    pod.down = None
    await gw._flush_pending_pod_ops()
    assert "stash://pod/rooms/room1/messages/rm-2.json" not in pod.files


# ── reads ───────────────────────────────────────────────────────────────────

@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_restores_during_outage_change_nothing(gw, mode):
    gw._test_pod.down = mode
    rooms_before = dict(gw._local_rooms)
    await gw._restore_local_dms_from_pod()
    await gw._restore_rooms_from_pod()
    await gw._restore_revocations_from_pod()
    assert gw._local_rooms == rooms_before
    with gw._store._conn() as c:
        assert c.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 0


# ── room provisioning and access control ────────────────────────────────────

def _container_pod():
    """A pod client whose container PUTs succeed (201), for ensure_room_container."""
    pod = FlakyPod()
    pod._resolver = MagicMock()
    pod._resolver.resolve.side_effect = lambda u: u.replace("stash://pod/", "https://pod.example/")
    pod._auth_headers = {}
    pod._dynamic_headers = MagicMock(return_value={})
    pod._session = MagicMock()
    pod._session.put.return_value = MagicMock(status_code=201)
    return pod


@pytest.mark.parametrize("mode", MODES)
def test_room_container_whose_acl_write_fails_is_reported(mode):
    from proxion_messenger_core.pod_room_store import PodRoomStore
    exc = (SolidError("HTTP 503", status_code=503) if mode == "503"
           else SolidError("timed out") if mode == "timeout"
           else ConnectionRefusedError(111, "Connection refused"))
    with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto", side_effect=exc):
        with pytest.raises(Exception):
            PodRoomStore(_container_pod()).ensure_room_container("room-1", owner_webid="did:key:zOwner")


@pytest.mark.asyncio
async def test_room_meta_is_not_written_without_its_acl_and_the_acl_is_retried(gw):
    """room.json carries the live invite code: it must not go into a
    container that is still under the pod's inherited access rules."""
    pod = _container_pod()
    gw.own_pod_clients[gw._pod_webid] = (MagicMock(), pod)
    gw._local_rooms["room-acl"] = {"name": "Secret", "code": "INVITE-CODE",
                                   "creator_webid": "did:key:zOwner", "members": set()}
    with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto",
               side_effect=SolidError("HTTP 503", status_code=503)):
        await gw._init_room_on_pod("room-acl", "Secret", "did:key:zOwner", code="INVITE-CODE")
        assert "stash://pod/rooms/room-acl/room.json" not in pod.files, \
            "room.json with the invite code was written although the room ACL failed"
        # A message for that room is held back too, not written beside it.
        await gw._sync_room_message_to_pod("room-acl", {"message_id": "m1", "content": "secret"})
        assert "stash://pod/rooms/room-acl/messages/m1.json" not in pod.files
    # The container exists on the pod now, so a "create missing rooms" pass
    # that only lists containers would never retry the ACL.
    pod.files["stash://pod/rooms/room-acl/"] = b""
    with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto",
               return_value="stash://pod/rooms/room-acl/.acl") as acl:
        await gw._ensure_pod_room_containers()
        import asyncio
        for _ in range(100):
            if "stash://pod/rooms/room-acl/room.json" in pod.files:
                break
            await asyncio.sleep(0.01)
        assert acl.called, "the failed room ACL was never retried"
    assert json.loads(pod.files["stash://pod/rooms/room-acl/room.json"])["code"] == "INVITE-CODE"
    # The held message follows once the ACL is in place.
    assert await _eventually(lambda: "stash://pod/rooms/room-acl/messages/m1.json" in pod.files)
    assert json.loads(pod.files["stash://pod/rooms/room-acl/messages/m1.json"])["content"] == "secret"
    assert await _eventually(lambda: gw._store.list_pending_pod_ops() == [])


@pytest.mark.asyncio
async def test_writes_queued_during_an_outage_go_out_with_the_next_write_that_lands(gw):
    """The pod comes back without a reconnect: the queue must not wait for one."""
    pod = gw._test_pod
    pod.down = "503"
    for i in range(3):
        await gw._sync_local_dm_to_pod("thread-q", {"message_id": f"q{i}", "content": str(i)})
    assert len(gw._store.list_pending_pod_ops()) == 3
    pod.down = None
    await gw._sync_local_dm_to_pod("thread-q", {"message_id": "q3", "content": "3"})
    assert await _eventually(lambda: all(_dm_uri("thread-q", f"q{i}") in pod.files for i in range(4)))
    assert await _eventually(lambda: gw._store.list_pending_pod_ops() == [])


@pytest.mark.asyncio
async def test_flush_stops_at_the_first_unreachable_answer(gw):
    pod = gw._test_pod
    pod.down = "refused"
    for i in range(20):
        await gw._sync_local_dm_to_pod("thread-s", {"message_id": f"s{i}", "content": str(i)})
    pod.calls.clear()
    await gw._flush_pending_pod_ops()
    assert len(pod.calls) == 3, "every queued write was tried against a pod that is down"
    assert len(gw._store.list_pending_pod_ops()) == 20


async def _eventually(pred, timeout=5.0):
    import asyncio
    import time
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        await asyncio.sleep(0.01)
    return pred()


@pytest.mark.parametrize("mode", MODES)
def test_acl_mode_detection_failure_never_falls_back_to_wac(mode):
    """An ACP pod probed during an outage must not get a WAC document it
    would ignore (leaving the resource open)."""
    from proxion_messenger_core.acp import set_acl_multi_auto
    client = MagicMock()
    err = (SolidError("HTTP 503", status_code=503) if mode == "503"
           else SolidError("timed out") if mode == "timeout"
           else ConnectionRefusedError(111, "Connection refused"))
    with patch("proxion_messenger_core.acp._access_control", side_effect=err):
        with pytest.raises(Exception):
            set_acl_multi_auto(client, "stash://pod/rooms/r/", "did:key:zOwner", ["did:key:zM"])
    assert not client.set_acl_multi.called
    assert not client.put.called


@pytest.mark.asyncio
async def test_one_refused_write_does_not_hold_up_the_rest(gw):
    pod = gw._test_pod
    pod.down = "503"
    for i in range(3):
        await gw._sync_local_dm_to_pod("thread-f", {"message_id": f"f{i}", "content": str(i)})
    pod.down = None
    bad = _dm_uri("thread-f", "f0")
    real_put = pod.put

    def put(uri, data, **kw):
        if uri == bad:
            raise SolidError("forbidden", status_code=403)
        return real_put(uri, data, **kw)
    pod.put = put
    await gw._flush_pending_pod_ops()
    assert _dm_uri("thread-f", "f1") in pod.files and _dm_uri("thread-f", "f2") in pod.files
    assert [o["uri"] for o in gw._store.list_pending_pod_ops()] == [bad]
