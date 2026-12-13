"""get_identity never returns the TURN secret."""

import json
from unittest.mock import AsyncMock, MagicMock

import pytest


def _make_gateway(tmp_path):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    agent = AgentState.generate()
    config = GatewayConfig(db_path=str(tmp_path / "store.db"))
    return ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=config)

def _fake_ws(gw, webid: str):
    ws = MagicMock()
    ws.send = AsyncMock()
    gw._client_webids[ws] = webid
    return ws


class TestGetIdentityTurnSecret:
    @pytest.mark.asyncio
    async def test_turn_secret_absent_from_response(self, tmp_path):
        from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
        from proxion_messenger_core.persist import AgentState
        agent = AgentState.generate()
        config = GatewayConfig(turn_url="turn:stun.example.com", turn_secret="super-secret-key")
        gw = ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=config)
        ws = _fake_ws(gw, "did:key:zclient")
        await gw._handle_get_identity(ws, {})
        resp = json.loads(ws.send.call_args[0][0])
        assert "turn_secret" not in resp

    @pytest.mark.asyncio
    async def test_turn_creds_present_when_turn_configured(self, tmp_path):
        from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
        from proxion_messenger_core.persist import AgentState
        agent = AgentState.generate()
        config = GatewayConfig(turn_url="turn:stun.example.com", turn_secret="super-secret-key")
        gw = ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=config)
        ws = _fake_ws(gw, "did:key:zclient")
        await gw._handle_get_identity(ws, {})
        resp = json.loads(ws.send.call_args[0][0])
        assert "turn" in resp
        assert "credential" in resp["turn"]
        assert "username" in resp["turn"]

    @pytest.mark.asyncio
    async def test_no_turn_key_in_response(self, tmp_path):
        gw = _make_gateway(tmp_path)  # no turn config
        ws = _fake_ws(gw, "did:key:zclient")
        await gw._handle_get_identity(ws, {})
        resp = json.loads(ws.send.call_args[0][0])
        assert "turn" not in resp
        assert "turn_secret" not in resp
