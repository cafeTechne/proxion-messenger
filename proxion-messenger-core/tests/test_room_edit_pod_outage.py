"""A room message edit made while the pod is down still reaches the pod.

The edit is queued like a write. When the original write is itself still
queued, the edit is folded into it, so flushing the original cannot overwrite
the edit, whichever of the two was queued first.
"""
import json
from unittest.mock import MagicMock

import pytest

from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from test_failpath_pod_outage import FlakyPod

URI = "stash://pod/rooms/room1/messages/rm-1.json"
ORIGINAL = {"message_id": "rm-1", "content": "first draft", "timestamp": "2026-12-26T10:00:00+00:00",
            "from_webid": "did:key:zAuthor"}
EDITED_AT = "2026-12-26T10:05:00+00:00"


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


def _on_pod(gw):
    return json.loads(gw._test_pod.files[URI])


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["503", "timeout", "refused"])
async def test_edit_of_a_message_already_on_the_pod_is_queued(gw, mode):
    pod = gw._test_pod
    await gw._sync_room_message_to_pod("room1", dict(ORIGINAL))
    assert _on_pod(gw)["content"] == "first draft"
    pod.down = mode
    await gw._edit_room_message_on_pod("room1", "rm-1", "second draft", EDITED_AT)   # must not raise
    assert [o["uri"] for o in gw._store.list_pending_pod_ops()] == [URI]
    await gw._flush_pending_pod_ops()   # still down: stays queued
    assert _on_pod(gw)["content"] == "first draft"
    pod.down = None
    await gw._flush_pending_pod_ops()
    msg = _on_pod(gw)
    assert (msg["content"], msg["edited_at"]) == ("second draft", EDITED_AT)
    assert msg["timestamp"] == ORIGINAL["timestamp"] and msg["from_webid"] == ORIGINAL["from_webid"]
    assert gw._store.list_pending_pod_ops() == []


@pytest.mark.asyncio
async def test_edit_after_a_queued_original_is_not_overwritten_by_it(gw):
    pod = gw._test_pod
    pod.down = "503"
    await gw._sync_room_message_to_pod("room1", dict(ORIGINAL))
    await gw._edit_room_message_on_pod("room1", "rm-1", "second draft", EDITED_AT)
    pod.down = None
    await gw._flush_pending_pod_ops()
    msg = _on_pod(gw)
    assert (msg["content"], msg.get("edited_at")) == ("second draft", EDITED_AT)
    assert gw._store.list_pending_pod_ops() == []


@pytest.mark.asyncio
async def test_original_queued_after_the_edit_keeps_the_edit(gw):
    """The original write was still in flight when the edit was made: the edit
    failed and was queued first, then the original's write failed too."""
    pod = gw._test_pod
    pod.down = "timeout"
    await gw._edit_room_message_on_pod("room1", "rm-1", "second draft", EDITED_AT)
    await gw._sync_room_message_to_pod("room1", dict(ORIGINAL))
    pod.down = None
    await gw._flush_pending_pod_ops()
    msg = _on_pod(gw)
    assert (msg["content"], msg.get("edited_at")) == ("second draft", EDITED_AT)
    assert gw._store.list_pending_pod_ops() == []


@pytest.mark.asyncio
async def test_later_edit_wins_and_a_delete_drops_queued_edits(gw):
    pod = gw._test_pod
    await gw._sync_room_message_to_pod("room1", dict(ORIGINAL))
    pod.down = "503"
    await gw._edit_room_message_on_pod("room1", "rm-1", "second draft", EDITED_AT)
    await gw._edit_room_message_on_pod("room1", "rm-1", "third draft", "2026-12-26T10:06:00+00:00")
    pod.down = None
    await gw._flush_pending_pod_ops()
    assert _on_pod(gw)["content"] == "third draft"

    pod.down = "503"
    await gw._edit_room_message_on_pod("room1", "rm-1", "fourth draft", "2026-12-26T10:07:00+00:00")
    assert await gw._delete_room_message_on_pod("room1", "rm-1") is False
    pod.down = None
    await gw._flush_pending_pod_ops()
    assert gw._store.list_pending_pod_ops() == []
    assert _on_pod(gw)["content"] == "third draft"   # no queued edit replayed after the delete


@pytest.mark.asyncio
async def test_queued_edit_of_a_message_never_on_the_pod_creates_nothing(gw):
    pod = gw._test_pod
    pod.down = "refused"
    await gw._edit_room_message_on_pod("room1", "rm-1", "second draft", EDITED_AT)
    pod.down = None
    await gw._flush_pending_pod_ops()
    assert URI not in pod.files
    assert gw._store.list_pending_pod_ops() == []
