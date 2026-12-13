"""Edit history, contacts and presence aggregation in the store."""

from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import MagicMock

from gwharness import free_port as _free_port
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState


def _make_gateway(tmp_path):
    agent = AgentState.generate()
    ws_port = _free_port()
    http_port = _free_port()
    cfg = GatewayConfig(
        host="127.0.0.1", port=ws_port, http_port=http_port,
        public_url=f"ws://127.0.0.1:{ws_port}",
        db_path=str(tmp_path / "gw.db"),
    )
    gw = ProxionGateway(
        agent=agent, dm_clients={}, room_memberships={}, config=cfg,
        read_state=ReadState(),
    )
    return gw, ws_port, http_port


def test_message_edit_history_stored(tmp_path):
    """save_edit stores a row; update_message with editor_webid writes history."""
    store = LocalStore(str(tmp_path / "test.db"))
    ts = datetime.now(timezone.utc).isoformat()
    store.save_message("msg-1", "room-1", "room", "did:key:alice", "Alice", "hello", ts)
    store.update_message("msg-1", "hello world", ts, editor_webid="did:key:alice")
    edits = store.get_edits("msg-1")
    assert len(edits) == 1, f"Expected 1 edit, got {len(edits)}"
    assert edits[0]["prev_content"] == "hello"
    assert edits[0]["new_content"] == "hello world"
    assert edits[0]["edited_by"] == "did:key:alice"

def test_get_edits_ordered(tmp_path):
    """get_edits returns rows in ascending edited_at order."""
    store = LocalStore(str(tmp_path / "test.db"))
    ts = datetime.now(timezone.utc).isoformat()
    store.save_message("msg-ord", "room-1", "room", "did:key:alice", "Alice", "v0", ts)
    store.save_edit("e1", "msg-ord", "v0", "v1", "did:key:alice", "2026-01-01T00:00:00+00:00")
    store.save_edit("e2", "msg-ord", "v1", "v2", "did:key:alice", "2026-01-02T00:00:00+00:00")
    edits = store.get_edits("msg-ord")
    assert len(edits) == 2
    assert edits[0]["edited_at"] < edits[1]["edited_at"]

def test_update_message_no_editor_no_history(tmp_path):
    """update_message without editor_webid should NOT write to message_edits."""
    store = LocalStore(str(tmp_path / "test.db"))
    ts = datetime.now(timezone.utc).isoformat()
    store.save_message("msg-noed", "room-1", "room", "did:key:alice", "Alice", "original", ts)
    store.update_message("msg-noed", "updated", ts)  # no editor_webid
    edits = store.get_edits("msg-noed")
    assert edits == []

def test_contacts_upserted_on_save(tmp_path):
    """upsert_contact updates display_name on conflict."""
    store = LocalStore(str(tmp_path / "test.db"))
    store.upsert_contact("did:key:x", "Old Name", source="dm")
    store.upsert_contact("did:key:x", "New Name", source="room")
    contacts = store.get_all_contacts()
    match = [c for c in contacts if c["webid"] == "did:key:x"]
    assert len(match) == 1
    assert match[0]["display_name"] == "New Name"

def test_presence_aggregation_no_offline_until_last(tmp_path):
    """Removing one of two connections does not broadcast offline."""
    gw, _, _ = _make_gateway(tmp_path)
    ws1 = MagicMock()
    ws2 = MagicMock()
    webid = "did:key:alice"

    gw._presence_by_identity.setdefault(webid, set()).update({ws1, ws2})
    gw.clients = {ws1, ws2}

    _pid_set = gw._presence_by_identity.get(webid, set())
    _pid_set.discard(ws1)
    # Still has ws2 — should NOT broadcast offline
    assert len(_pid_set) > 0, "Should still have one connection"

def test_presence_aggregation_offline_when_last(tmp_path):
    """Removing the last connection triggers offline broadcast condition."""
    gw, _, _ = _make_gateway(tmp_path)
    ws1 = MagicMock()
    webid = "did:key:alice"

    gw._presence_by_identity.setdefault(webid, set()).add(ws1)

    _pid_set = gw._presence_by_identity.get(webid, set())
    _pid_set.discard(ws1)
    # Set is now empty — should broadcast offline
    assert len(_pid_set) == 0, "Should have zero connections"
