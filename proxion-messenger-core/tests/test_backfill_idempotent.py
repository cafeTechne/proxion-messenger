"""Tests: running backfill twice does not duplicate pod resources or SQLite rows."""
from __future__ import annotations

import json
import pytest
from unittest.mock import MagicMock

from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def gateway(tmp_path):
    agent = MagicMock(spec=AgentState)
    agent.identity_pub_bytes = b"\x00" * 32
    agent.identity_key = MagicMock()
    gw = ProxionGateway(
        agent=agent,
        dm_clients={},
        room_memberships={},
        config=GatewayConfig(port=9990, db_path=str(tmp_path / "test.db")),
        read_state=ReadState(),
    )
    gw._store = LocalStore(str(tmp_path / "test.db"))
    return gw


@pytest.mark.asyncio
async def test_backfill_idempotent_via_version_marker(gateway):
    """Second call to _run_pod_backfill is a no-op due to version marker."""
    call_count = {"marker_writes": 0}
    marker = json.dumps({"version": 0}).encode()

    def get_side(uri):
        if "migration_version" in uri and call_count["marker_writes"] > 0:
            return json.dumps({"version": 26}).encode()
        raise Exception("not found")

    def put_side(uri, data, **kwargs):
        if "migration_version" in uri:
            call_count["marker_writes"] += 1

    mock_client = MagicMock()
    mock_client.get = MagicMock(side_effect=get_side)
    mock_client.put = MagicMock(side_effect=put_side)
    mock_client.list = MagicMock(return_value=[])
    gateway._pod_webid = "https://pod.example/profile/card#me"
    gateway.own_pod_clients[gateway._pod_webid] = (MagicMock(), mock_client)
    gateway._pod_url = "https://pod.example/"

    await gateway._run_pod_backfill()
    first_marker_writes = call_count["marker_writes"]

    await gateway._run_pod_backfill()  # Second call
    # Only one marker write total — second call returned early
    assert call_count["marker_writes"] == first_marker_writes


@pytest.mark.asyncio
async def test_restore_devices_idempotent(gateway):
    """Calling _restore_devices_from_pod twice does not duplicate SQLite rows."""
    import base64 as _b64, time as _time
    from proxion_messenger_core.device_registry import (
        generate_device_key, sign_device_attestation,
    )
    owner = "https://alice.pod/profile/card#me"
    device_id = "dev-idem-1"
    dk = generate_device_key()
    ts = _time.time()
    # A verifiable attestation so restore actually stores the device (D1); the
    # test asserts idempotency of a restored row, not attestation handling.
    rec = {
        "device_id": device_id,
        "owner_webid": owner,
        "device_pub_b64": dk["pub_b64"],
        "attestation_b64": sign_device_attestation(
            _b64.b64decode(dk["priv_b64"]), owner, device_id, ts
        ),
        "attest_timestamp": ts,
    }
    mock_client = MagicMock()
    mock_client.list = MagicMock(return_value=["stash://pod/devices/dev-idem-1.json"])
    mock_client.get = MagicMock(return_value=json.dumps(rec).encode())
    gateway._pod_webid = "https://pod.example/profile/card#me"
    gateway.own_pod_clients[gateway._pod_webid] = (MagicMock(), mock_client)

    await gateway._restore_devices_from_pod()
    await gateway._restore_devices_from_pod()  # Second call
    devices = gateway._store.list_devices("https://alice.pod/profile/card#me")
    assert len([d for d in devices if d["device_id"] == "dev-idem-1"]) == 1

