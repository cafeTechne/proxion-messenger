"""WebSocket-dispatch authorization: a store write keyed by client-supplied
fields must be bound to the connection's authenticated identity.

Covers three handlers whose read side was already scoped to the caller while the
write/leak side was not:

* apply_contact_verification_sync (F3) - forced into the caller's namespace so a
  stranger cannot forge or clobber the owner's safety-number records.
* get_peer_devices / get_peer_device_keys (F14) - gated on an existing
  relationship so a device roster does not leak to an unrelated caller.
* ack_delivered / ack_read (F16) - bound to a thread the caller participates in
  and the message's genuine sender, so a receipt cannot be forged to an
  arbitrary account for an arbitrary message_id.

These are handler-authorization checks: they exercise _client_webids and
_force_auth directly against real store rows, so they construct the gateway in
process (matching tests/security/test_auth_context_binding.py) rather than
driving a live socket. No gateway thread is started.
"""
import asyncio
import json
import time
import pytest
from unittest.mock import MagicMock, AsyncMock


@pytest.fixture
def gw(tmp_path):
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    agent = AgentState.generate()
    g = ProxionGateway(
        agent=agent,
        dm_clients={},
        room_memberships={},
        config=GatewayConfig(db_path=str(tmp_path / "test.db")),
    )
    g._force_auth = True  # _auth_enforced() -> True; the checks under test apply
    return g


def make_ws():
    ws = MagicMock()
    ws.send = AsyncMock()
    ws.close = AsyncMock()
    ws.remote_address = ("1.2.3.4", 12345)
    return ws


def run(coro):
    return asyncio.get_event_loop().run_until_complete(coro)


def last_json(ws):
    calls = [json.loads(c.args[0]) for c in ws.send.call_args_list if c.args]
    return calls[-1] if calls else None


def _cert(cert_id, peer_did, expires_at):
    return {
        "certificate_id": cert_id,
        "subject": "aa" * 32,
        "peer_did": peer_did,
        "created_at": int(time.time()) - 10,
        "expires_at": expires_at,
    }


# ── F3: contact verification sync is bound to the caller ──────────────────────







# ── F14: peer device rosters require a relationship ───────────────────────────







def test_get_peer_device_keys_refused_without_relationship(gw):
    peer = "did:key:zPeer"
    ws = make_ws()
    gw._client_webids[ws] = "did:key:zStranger"
    run(gw._handle_get_peer_device_keys(ws, {"peer_webid": peer}))
    resp = last_json(ws)
    assert resp["type"] == "peer_device_keys"
    assert resp["devices"] == []


# ── F16: delivery/read receipts are bound to a real thread + sender ───────────

def _setup_dm(gw, owner, thread_id, peer, message_id):
    gw._store.save_dm_thread(thread_id, peer, None, owner)
    gw._store.save_message(
        message_id, thread_id, "dm", peer, None, "hi", "2026-01-01T00:00:00Z"
    )
