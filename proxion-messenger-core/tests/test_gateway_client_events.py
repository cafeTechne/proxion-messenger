"""GatewayClient's reader: pushes reach handlers complete and in order, a request
takes only its own response, and a handler that falls behind ends the
connection instead of losing events silently."""
from __future__ import annotations

import asyncio
import json

import pytest

websockets = pytest.importorskip("websockets")

from proxion_messenger_core.gateway_client import GatewayClient, GatewayError
from proxion_messenger_core.persist import AgentState


async def _stub(pushes: int):
    async def serve(ws):
        async for raw in ws:
            cmd = json.loads(raw)
            if cmd["cmd"] == "register":
                await ws.send(json.dumps({"type": "registered"}))
            elif cmd["cmd"] == "get_rooms":
                await ws.send(json.dumps({"type": "rooms", "rooms": [{"id": "room"}]}))
            elif cmd["cmd"] == "send_room":
                for i in range(pushes):
                    await ws.send(json.dumps({"type": "message", "message_id": f"other-{i}", "n": i}))
                await ws.send(json.dumps({"type": "message", "message_id": cmd["message_id"],
                                          "content": cmd["content"]}))
    server = await websockets.serve(serve, "127.0.0.1", 0)
    return server, f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"


@pytest.mark.asyncio
async def test_pushes_during_a_request_all_arrive_in_order():
    server, url = await _stub(2000)
    seen = []

    async def handler(ev):
        seen.append(ev["n"])

    client = GatewayClient(url, AgentState.generate())
    client.add_event_handler(handler)
    await client.connect()
    sent = await client.send_room("room", "mine")
    for _ in range(200):
        if len(seen) == 2000:
            break
        await asyncio.sleep(0.01)
    assert sent["content"] == "mine"          # not one of the other members' messages
    assert seen == list(range(2000))
    await client.close()
    server.close()


@pytest.mark.asyncio
async def test_a_full_queue_closes_the_connection():
    server, url = await _stub(50)

    async def stuck(_ev):
        await asyncio.sleep(60)

    client = GatewayClient(url, AgentState.generate(), queue_limit=10)
    client.add_event_handler(stuck)
    await client.connect()
    with pytest.raises(GatewayError, match="overflow"):
        await client.send_room("room", "mine")
    assert not client.connected
    await client.close()
    server.close()
