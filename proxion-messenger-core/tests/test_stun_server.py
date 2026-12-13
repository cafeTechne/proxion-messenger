"""The gateway's STUN responder answers Binding requests with the observed address."""
import asyncio
import ipaddress
import os
import struct

import pytest

from proxion_messenger_core.stun_server import (
    MAGIC_COOKIE, _RateLimit, binding_response, start_stun_server,
)


def _request(txid=b"T" * 12, extra=b""):
    return struct.pack("!HHI12s", 0x0001, len(extra), MAGIC_COOKIE, txid) + extra


def _mapped(reply, txid):
    msg_type, length, cookie, rtx = struct.unpack_from("!HHI12s", reply)
    assert (msg_type, cookie, rtx) == (0x0101, MAGIC_COOKIE, txid) and length == len(reply) - 20
    attr_type, attr_len = struct.unpack_from("!HH", reply, 20)
    assert attr_type == 0x0020
    family, xport = struct.unpack_from("!xBH", reply, 24)
    port = xport ^ (MAGIC_COOKIE >> 16)
    raw = reply[28:24 + attr_len]
    if family == 1:
        return str(ipaddress.IPv4Address(struct.unpack("!I", raw)[0] ^ MAGIC_COOKIE)), port
    mask = struct.pack("!I", MAGIC_COOKIE) + txid
    return str(ipaddress.IPv6Address(bytes(a ^ b for a, b in zip(raw, mask)))), port


def test_reports_the_observed_ipv4_and_ipv6_address():
    txid = os.urandom(12)
    assert _mapped(binding_response(_request(txid), ("203.0.113.7", 54321)), txid) == ("203.0.113.7", 54321)
    assert _mapped(binding_response(_request(txid), ("2001:db8::1", 4000)), txid) == ("2001:db8::1", 4000)
    assert _mapped(binding_response(_request(txid), ("::ffff:198.51.100.2", 9)), txid) == ("198.51.100.2", 9)


def test_stays_silent_for_anything_but_a_well_formed_binding_request():
    good = _request()
    assert binding_response(good[:19], ("203.0.113.7", 1)) is None
    assert binding_response(struct.pack("!HHI12s", 0x0111, 0, MAGIC_COOKIE, b"T" * 12), ("203.0.113.7", 1)) is None
    assert binding_response(struct.pack("!HHI12s", 0x0001, 0, 0, b"T" * 12), ("203.0.113.7", 1)) is None
    assert binding_response(struct.pack("!HHI12s", 0x0001, 8, MAGIC_COOKIE, b"T" * 12), ("203.0.113.7", 1)) is None
    assert binding_response(_request(extra=b"\0" * 600), ("203.0.113.7", 1)) is None
    assert binding_response(good, ("not an ip", 1)) is None
    # Small reply: no amplification beyond the 12-byte address attribute.
    assert len(binding_response(good, ("203.0.113.7", 1))) == len(good) + 12


def test_rate_limits_each_source():
    limit = _RateLimit(rate=3, max_sources=2)
    assert [limit.allow("a", 0.0) for _ in range(4)] == [True, True, True, False]
    assert limit.allow("a", 1.5)
    assert limit.allow("b", 1.5) and limit.allow("c", 1.5)  # oldest source evicted, table bounded
    assert len(limit._seen) == 2


@pytest.mark.asyncio
async def test_answers_over_udp():
    transport = await start_stun_server("127.0.0.1", 0)
    assert transport is not None
    port = transport.get_extra_info("sockname")[1]
    loop = asyncio.get_running_loop()
    got = loop.create_future()

    class Client(asyncio.DatagramProtocol):
        def datagram_received(self, data, addr):
            if not got.done():
                got.set_result(data)

    client, _ = await loop.create_datagram_endpoint(Client, remote_addr=("127.0.0.1", port))
    try:
        txid = os.urandom(12)
        client.sendto(_request(txid))
        reply = await asyncio.wait_for(got, 5)
        host, cport = _mapped(reply, txid)
        assert host == "127.0.0.1" and cport == client.get_extra_info("sockname")[1]
    finally:
        client.close()
        transport.close()


def _gateway(tmp_path, **cfg):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    config = GatewayConfig(host="127.0.0.1", port=0, http_port=8080, db_path=str(tmp_path / "g.db"), **cfg)
    return ProxionGateway(AgentState.generate(), {}, {}, config, ReadState())


@pytest.mark.asyncio
async def test_gateway_advertises_its_stun_url_only_when_reachable(tmp_path, monkeypatch):
    monkeypatch.delenv("PROXION_STUN_URL", raising=False)
    monkeypatch.setenv("PROXION_STUN_PORT", "0")
    gw = _gateway(tmp_path, public_url="https://gw.example.org")
    await gw._start_stun()
    assert gw._stun_urls() == []                        # off unless configured
    gw._stun_transport = object()                       # responder running
    monkeypatch.setenv("PROXION_STUN_PORT", "3478")
    assert gw._stun_urls() == ["stun:gw.example.org:3478"]
    loopback = _gateway(tmp_path, public_url="")
    loopback._stun_transport = object()
    assert loopback._stun_urls() == []                  # a loopback host is useless to peers
    monkeypatch.setenv("PROXION_STUN_URL", "stun:stun.example.net:3478, https://not-stun")
    assert loopback._stun_urls() == ["stun:stun.example.net:3478"]


@pytest.mark.asyncio
async def test_gateway_starts_the_responder_when_a_port_is_set(tmp_path, monkeypatch):
    import socket
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    monkeypatch.setenv("PROXION_STUN_PORT", str(port))
    gw = _gateway(tmp_path)
    await gw._start_stun()
    try:
        assert gw._stun_transport is not None
        assert gw._stun_transport.get_extra_info("sockname")[1] == port
    finally:
        gw._stun_transport.close()
