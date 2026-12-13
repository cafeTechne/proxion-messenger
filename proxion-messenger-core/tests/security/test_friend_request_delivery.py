"""Outbound friend-request and invite-accept delivery goes through the SSRF-safe client."""

import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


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


class TestPostInviteAcceptSSRF:
    @pytest.mark.asyncio
    async def test_uses_async_safe_post_not_raw_httpx(self, tmp_path):
        gw = _make_gateway(tmp_path)
        with patch("proxion_messenger_core.network.async_safe_post_status", new_callable=AsyncMock, return_value=200) as mock_post:
            assert await gw._post_invite_accept("https://example.com/invite/accept", {"key": "val"}) == 200
        mock_post.assert_called_once_with("https://example.com/invite/accept", {"key": "val"})

    @pytest.mark.asyncio
    async def test_private_ip_blocked_by_async_safe_post(self, tmp_path):
        gw = _make_gateway(tmp_path)
        # async_safe_post_status returns None for SSRF-blocked URLs; _post_invite_accept must not raise
        with patch("proxion_messenger_core.network.async_safe_post_status", new_callable=AsyncMock, return_value=None):
            assert await gw._post_invite_accept("http://192.168.1.1/accept", {}) is None

    @pytest.mark.asyncio
    async def test_send_friend_request_uses_async_safe_post(self, tmp_path):
        gw = _make_gateway(tmp_path)
        ws = _fake_ws(gw, "did:key:zsender")
        from proxion_messenger_core.didkey import pub_key_to_did
        target_priv = Ed25519PrivateKey.generate()
        target_pub = target_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        target_did = pub_key_to_did(target_pub)
        target_address = f"{target_did}@https://peer.example.com"

        _fake_dns = [(None, None, None, None, ("93.184.216.34", 0))]
        with patch("proxion_messenger_core.network.socket.getaddrinfo", return_value=_fake_dns), \
             patch("proxion_messenger_core.network.async_safe_post", new_callable=AsyncMock, return_value=True) as mock_post:
            await gw._handle_send_friend_request(ws, {"target_address": target_address})

        mock_post.assert_called_once()
        url_arg = mock_post.call_args[0][0]
        assert url_arg == "https://peer.example.com/invite"

    @pytest.mark.asyncio
    async def test_send_friend_request_delivery_failure_is_queued_not_exception(self, tmp_path):
        gw = _make_gateway(tmp_path)
        ws = _fake_ws(gw, "did:key:zsender")
        from proxion_messenger_core.didkey import pub_key_to_did
        target_priv = Ed25519PrivateKey.generate()
        target_pub = target_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        target_did = pub_key_to_did(target_pub)
        target_address = f"{target_did}@https://peer.example.com"

        _fake_dns = [(None, None, None, None, ("93.184.216.34", 0))]
        with patch("proxion_messenger_core.network.socket.getaddrinfo", return_value=_fake_dns), \
             patch("proxion_messenger_core.network.async_safe_post", new_callable=AsyncMock, return_value=False):
            await gw._handle_send_friend_request(ws, {"target_address": target_address})

        # An unreachable gateway: the request waits on the outbound queue.
        responses = [json.loads(c.args[0]) for c in ws.send.call_args_list]
        assert any(r.get("type") == "friend_request_sent" and r.get("queued") for r in responses)
