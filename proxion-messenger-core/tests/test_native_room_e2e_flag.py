"""Native rooms created end-to-end encrypted: the flag travels, sealed content is left alone."""
from __future__ import annotations

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from test_device_e2e_keys import _did, _last, _mock_ws, _register, gateway, noauth_env  # noqa: F401


async def _room(gw, ws, **extra):
    await gw.process_command(ws, {"cmd": "chat_room_create", "name": "Sealed", "history_mode": "all", **extra})
    return _last(ws, "room_created")


@pytest.mark.asyncio
async def test_flag_is_kept_listed_and_survives_restart(gateway, noauth_env, tmp_path):
    ws = _mock_ws()
    await _register(gateway, ws, _did(Ed25519PrivateKey.generate()), "K")
    sealed = await _room(gateway, ws, e2e=True)
    plain = await _room(gateway, ws, e2e="yes")
    assert sealed["e2e"] is True and plain["e2e"] is False
    await gateway.process_command(ws, {"cmd": "get_rooms"})
    flags = {r["id"]: r["e2e"] for r in _last(ws, "rooms")["rooms"]}
    assert flags[sealed["room_id"]] is True and flags[plain["room_id"]] is False
    again = ProxionGateway(agent=gateway.agent, dm_clients={}, room_memberships={},
                           config=GatewayConfig(host="127.0.0.1", db_path=gateway.config.db_path))
    assert again._local_rooms[sealed["room_id"]]["e2e"] is True
    assert again._local_rooms[plain["room_id"]]["e2e"] is False
