"""Tests for the get_audit_logs gateway command and audit callback in network.py."""
import pytest
from unittest.mock import MagicMock, AsyncMock

from proxion_messenger_core.network import set_audit_fn, NetworkError


# ---------------------------------------------------------------------------
# network.py audit callback
# ---------------------------------------------------------------------------

class TestNetworkAuditCallback:
    def setup_method(self):
        set_audit_fn(None)

    def teardown_method(self):
        set_audit_fn(None)

    def test_callback_called_on_ssrf_block_in_safe_get(self):
        calls = []
        set_audit_fn(lambda et, sev, detail: calls.append((et, sev, detail)))
        with pytest.raises(NetworkError):
            from proxion_messenger_core.network import safe_get
            safe_get("http://127.0.0.1/internal")
        assert len(calls) == 1
        assert calls[0][0] == "ssrf_blocked"
        assert calls[0][1] == "warning"
        assert "127.0.0.1" in calls[0][2]

    @pytest.mark.asyncio
    async def test_callback_called_on_ssrf_block_in_async_post(self):
        calls = []
        set_audit_fn(lambda et, sev, detail: calls.append((et, sev, detail)))
        from proxion_messenger_core.network import async_safe_post
        result = await async_safe_post("http://10.0.0.1/relay", {"msg": "test"})
        assert result is False
        assert len(calls) == 1
        assert calls[0][0] == "ssrf_blocked"

    def test_no_callback_safe_get_raises_network_error(self):
        with pytest.raises(NetworkError):
            from proxion_messenger_core.network import safe_get
            safe_get("http://192.168.1.1/private")

    def test_callback_exception_does_not_propagate(self):
        def bad_callback(et, sev, detail):
            raise RuntimeError("callback error")
        set_audit_fn(bad_callback)
        with pytest.raises(NetworkError):
            from proxion_messenger_core.network import safe_get
            safe_get("http://127.0.0.1/test")

    def test_clear_audit_fn_removes_callback(self):
        calls = []
        set_audit_fn(lambda et, sev, detail: calls.append(1))
        set_audit_fn(None)
        with pytest.raises(NetworkError):
            from proxion_messenger_core.network import safe_get
            safe_get("http://127.0.0.1/test")
        assert calls == []




# ---------------------------------------------------------------------------
# get_audit_logs gateway command — owner access only
# ---------------------------------------------------------------------------

def _make_gateway(tmp_path):
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    from proxion_messenger_core.persist import AgentState
    agent = AgentState.generate()
    config = GatewayConfig(db_path=str(tmp_path / "store.db"))
    gw = ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=config)
    return gw


def _fake_ws(gw, webid: str):
    ws = MagicMock()
    ws.send = AsyncMock()
    gw._client_webids[ws] = webid
    return ws
