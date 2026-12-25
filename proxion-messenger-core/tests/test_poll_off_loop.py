"""A slow pod does not stall WebSocket clients during an inbox poll.

do_poll reads the pod through SolidClient's blocking HTTP client (poll_inbox,
and the handshake mailbox reads and writes). Run on the event loop, every
socket waited for (certs + rooms) x pod round trip on each poll. Here each pod
read takes a second, and a ping sent mid-poll must still be answered at once.
"""
from __future__ import annotations

import asyncio
import json
import time

import websockets

import proxion_messenger_core._gateway_pod as pod_mod
from proxion_messenger_core import handshake
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState

from gwharness import start_gateway

POD_DELAY = 1.0  # each fake pod request


def test_slow_pod_poll_does_not_delay_a_ping(tmp_path, monkeypatch):
    calls = []

    def slow_poll_inbox(*_a, **_k):
        calls.append("inbox")
        time.sleep(POD_DELAY)
        return []

    def slow_mailbox(*_a, **_k):
        calls.append("mailbox")
        time.sleep(POD_DELAY)
        return []

    monkeypatch.setattr(pod_mod, "poll_inbox", slow_poll_inbox)
    monkeypatch.setattr(handshake, "receive_acceptances", slow_mailbox)
    monkeypatch.setattr(handshake, "receive_certificates", slow_mailbox)

    gw = ProxionGateway(AgentState.generate(), {}, {},
                        GatewayConfig(host="127.0.0.1", port=0, http_port=0,
                                      db_path=str(tmp_path / "p.db"), poll_interval=3600),
                        ReadState())
    h = start_gateway(gw, 0, 0)

    async def run():
        async with websockets.connect(f"ws://127.0.0.1:{h.ws_port}") as ws:
            await ws.send(json.dumps({"cmd": "ping"}))
            while json.loads(await asyncio.wait_for(ws.recv(), 5)).get("type") != "pong":
                pass
            poll = asyncio.wrap_future(asyncio.run_coroutine_threadsafe(gw.do_poll(), h.loop))
            await asyncio.sleep(0.2)  # the poll is now waiting on the pod
            worst = 0.0
            while not poll.done():
                t0 = time.perf_counter()
                await ws.send(json.dumps({"cmd": "ping"}))
                while json.loads(await asyncio.wait_for(ws.recv(), 5)).get("type") != "pong":
                    pass
                worst = max(worst, time.perf_counter() - t0)
                await asyncio.sleep(0.1)
            await poll
            return worst

    worst = asyncio.run(run())
    assert calls == ["inbox", "mailbox", "mailbox"]  # the poll reached every pod read
    assert worst < 0.5, f"a ping waited {worst:.2f}s behind the pod"
