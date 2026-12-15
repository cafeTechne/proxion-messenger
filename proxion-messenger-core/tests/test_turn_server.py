"""Tests for the built-in first-party RFC 5766 UDP TURN relay."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import secrets
import socket
import struct
import time

import pytest

from proxion_messenger_core.stun_server import binding_response, start_stun_server
from proxion_messenger_core.turn_server import (
    ATTR_CHANNEL_NUMBER,
    ATTR_DATA,
    ATTR_ERROR_CODE,
    ATTR_LIFETIME,
    ATTR_MESSAGE_INTEGRITY,
    ATTR_NONCE,
    ATTR_REALM,
    ATTR_REQUESTED_TRANSPORT,
    ATTR_USERNAME,
    ATTR_XOR_PEER_ADDRESS,
    ATTR_XOR_RELAYED_ADDRESS,
    MAGIC_COOKIE,
    MAX_ALLOCATIONS_PER_IP,
    METHOD_ALLOCATE,
    METHOD_CHANNEL_BIND,
    METHOD_CREATE_PERMISSION,
    METHOD_DATA,
    METHOD_REFRESH,
    METHOD_SEND,
    REALM_DEFAULT,
    TRANSPORT_UDP,
    TurnRelay,
    resolve_host_ips,
    _build_stun,
    _long_term_key,
    _pack_xor_addr,
    _parse_attrs,
    _unpack_xor_addr,
    is_channel_data,
    is_peer_ip_allowed,
    parse_msg_type,
    stun_msg_type,
)


class _UdpClient(asyncio.DatagramProtocol):
    def __init__(self):
        self.transport = None
        self.queue: asyncio.Queue[tuple[bytes, tuple[str, int]]] = asyncio.Queue()

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        self.queue.put_nowait((data, addr))

    async def recv(self, timeout: float = 2.0) -> tuple[bytes, tuple[str, int]]:
        return await asyncio.wait_for(self.queue.get(), timeout=timeout)


def _make_creds(secret: str, identity: str = "alice", offset: int = 3600) -> tuple[str, str]:
    username = f"{int(time.time()) + offset}:{identity}"
    password = base64.b64encode(hmac.new(secret.encode(), username.encode(), hashlib.sha1).digest()).decode()
    return username, password


def _parse_stun(raw: bytes) -> tuple[int, int, bytes, dict[int, bytes]]:
    msg_type, length, cookie = struct.unpack("!HHI", raw[:8])
    assert cookie == MAGIC_COOKIE
    tx_id = raw[8:20]
    parsed = _parse_attrs(raw[20:20 + length])
    assert parsed is not None
    attrs, _ = parsed
    return *parse_msg_type(msg_type), tx_id, {t: v for t, v, _ in attrs}


def _err_code(val: bytes) -> int:
    return (val[2] & 0x07) * 100 + val[3]


async def _udp_endpoint(remote=None, local_host="127.0.0.1"):
    loop = asyncio.get_running_loop()
    if remote:
        return await loop.create_datagram_endpoint(_UdpClient, remote_addr=remote)
    return await loop.create_datagram_endpoint(_UdpClient, local_addr=(local_host, 0))


async def _allocate(client: _UdpClient, secret: str, *, identity: str = "alice", offset: int = 3600):
    tx1 = secrets.token_bytes(12)
    req1 = _build_stun(
        stun_msg_type(METHOD_ALLOCATE, 0x0000),
        tx1,
        [(ATTR_REQUESTED_TRANSPORT, bytes([TRANSPORT_UDP, 0, 0, 0]))],
    )
    client.transport.sendto(req1)
    raw1, _ = await client.recv()
    method, cls, _, amap1 = _parse_stun(raw1)
    assert method == METHOD_ALLOCATE and cls == 0x0110
    assert _err_code(amap1[ATTR_ERROR_CODE]) == 401
    realm = amap1[ATTR_REALM].decode()
    nonce = amap1[ATTR_NONCE]

    username, password = _make_creds(secret, identity=identity, offset=offset)
    key = _long_term_key(username, realm, password)
    tx2 = secrets.token_bytes(12)
    req2 = _build_stun(
        stun_msg_type(METHOD_ALLOCATE, 0x0000),
        tx2,
        [
            (ATTR_REQUESTED_TRANSPORT, bytes([TRANSPORT_UDP, 0, 0, 0])),
            (ATTR_USERNAME, username.encode()),
            (ATTR_REALM, realm.encode()),
            (ATTR_NONCE, nonce),
        ],
        key=key,
    )
    client.transport.sendto(req2)
    raw2, _ = await client.recv()
    method2, cls2, rtx2, amap2 = _parse_stun(raw2)
    return method2, cls2, rtx2, amap2, username, key, nonce


@pytest.mark.asyncio
async def test_turn_auth_allocate_refresh_and_stun_coexistence():
    secret = "test-turn-secret"
    relay = TurnRelay(secret, bind_host="127.0.0.1", advertised_ip="127.0.0.1", allow_private=True)
    tp = await start_stun_server("127.0.0.1", 0, turn_relay=relay)
    assert tp is not None
    port = tp.get_extra_info("sockname")[1]
    ctp, client = await _udp_endpoint(("127.0.0.1", port))
    try:
        # Unauthenticated STUN Binding still works on the same socket.
        tx_stun = secrets.token_bytes(12)
        stun_req = struct.pack("!HHI", 0x0001, 0, MAGIC_COOKIE) + tx_stun
        assert binding_response(stun_req, ("127.0.0.1", 1234)) is not None
        ctp.sendto(stun_req)
        sraw, _ = await client.recv()
        assert struct.unpack("!H", sraw[:2])[0] == 0x0101

        # Expired username is rejected with 401.
        m, c, _, amap, _, _, _ = await _allocate(client, secret, offset=-10)
        assert m == METHOD_ALLOCATE and c == 0x0110 and _err_code(amap[ATTR_ERROR_CODE]) == 401

        # Valid Allocate succeeds.
        m, c, tx_alloc, amap, username, key, nonce = await _allocate(client, secret)
        assert m == METHOD_ALLOCATE and c == 0x0100
        relayed = _unpack_xor_addr(amap[ATTR_XOR_RELAYED_ADDRESS], tx_alloc)
        assert relayed is not None and relayed[0] == "127.0.0.1" and relayed[1] > 0
        assert ATTR_MESSAGE_INTEGRITY in amap

        # Refresh(0) tears down allocation.
        tx_ref = secrets.token_bytes(12)
        ref = _build_stun(
            stun_msg_type(METHOD_REFRESH, 0x0000),
            tx_ref,
            [
                (ATTR_LIFETIME, struct.pack("!I", 0)),
                (ATTR_USERNAME, username.encode()),
                (ATTR_REALM, REALM_DEFAULT.encode()),
                (ATTR_NONCE, nonce),
            ],
            key=key,
        )
        ctp.sendto(ref)
        rraw, _ = await client.recv()
        rm, rc, _, ramap = _parse_stun(rraw)
        assert rm == METHOD_REFRESH and rc == 0x0100
        assert struct.unpack("!I", ramap[ATTR_LIFETIME])[0] == 0
        assert len(relay._allocations) == 0
    finally:
        ctp.close()
        tp.close()


@pytest.mark.asyncio
async def test_turn_send_data_and_channel_data_round_trip():
    secret = "relay-roundtrip"
    relay = TurnRelay(secret, bind_host="127.0.0.1", advertised_ip="127.0.0.1", allow_private=True)
    tp = await start_stun_server("127.0.0.1", 0, turn_relay=relay)
    port = tp.get_extra_info("sockname")[1]
    ctp, client = await _udp_endpoint(("127.0.0.1", port))
    ptp, peer = await _udp_endpoint(local_host="127.0.0.2")
    peer_addr = ("127.0.0.2", ptp.get_extra_info("sockname")[1])
    try:
        _, cls, tx_a, amap, username, key, nonce = await _allocate(client, secret)
        assert cls == 0x0100
        relayed = _unpack_xor_addr(amap[ATTR_XOR_RELAYED_ADDRESS], tx_a)

        # CreatePermission
        tx_perm = secrets.token_bytes(12)
        perm = _build_stun(
            stun_msg_type(METHOD_CREATE_PERMISSION, 0x0000),
            tx_perm,
            [
                (ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(peer_addr[0], peer_addr[1], tx_perm)),
                (ATTR_USERNAME, username.encode()),
                (ATTR_REALM, REALM_DEFAULT.encode()),
                (ATTR_NONCE, nonce),
            ],
            key=key,
        )
        ctp.sendto(perm)
        praw, _ = await client.recv()
        pm, pc, _, _ = _parse_stun(praw)
        assert pm == METHOD_CREATE_PERMISSION and pc == 0x0100

        # Send Indication -> Peer receives from relayed address
        tx_send = secrets.token_bytes(12)
        send_ind = _build_stun(
            stun_msg_type(METHOD_SEND, 0x0010),
            tx_send,
            [
                (ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(peer_addr[0], peer_addr[1], tx_send)),
                (ATTR_DATA, b"hello-via-indication"),
            ],
        )
        ctp.sendto(send_ind)
        pdata, pfrom = await peer.recv()
        assert pdata == b"hello-via-indication" and pfrom[1] == relayed[1]

        # Peer replies -> Client receives Data Indication
        ptp.sendto(b"reply-from-peer", relayed)
        draw, _ = await client.recv()
        dm, dc, _, damap = _parse_stun(draw)
        assert dm == METHOD_DATA and dc == 0x0010 and damap[ATTR_DATA] == b"reply-from-peer"

        # ChannelBind + ChannelData round-trip
        ch = 0x4001
        tx_cb = secrets.token_bytes(12)
        cb = _build_stun(
            stun_msg_type(METHOD_CHANNEL_BIND, 0x0000),
            tx_cb,
            [
                (ATTR_CHANNEL_NUMBER, struct.pack("!HH", ch, 0)),
                (ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(peer_addr[0], peer_addr[1], tx_cb)),
                (ATTR_USERNAME, username.encode()),
                (ATTR_REALM, REALM_DEFAULT.encode()),
                (ATTR_NONCE, nonce),
            ],
            key=key,
        )
        ctp.sendto(cb)
        cbraw, _ = await client.recv()
        cbm, cbc, _, _ = _parse_stun(cbraw)
        assert cbm == METHOD_CHANNEL_BIND and cbc == 0x0100

        ctp.sendto(struct.pack("!HH", ch, 9) + b"chan-ping")
        pdata2, _ = await peer.recv()
        assert pdata2 == b"chan-ping"

        ptp.sendto(b"chan-pong", relayed)
        craw, _ = await client.recv()
        assert is_channel_data(craw)
        rch, rlen = struct.unpack("!HH", craw[:4])
        assert rch == ch and craw[4:4 + rlen] == b"chan-pong"
    finally:
        ctp.close()
        ptp.close()
        tp.close()


@pytest.mark.asyncio
async def test_turn_ssrf_guard_blocks_private_and_loopback_peers_by_default():
    assert not is_peer_ip_allowed("127.0.0.1")
    assert not is_peer_ip_allowed("::1")
    assert not is_peer_ip_allowed("169.254.169.254")
    assert not is_peer_ip_allowed("10.0.0.1")
    assert not is_peer_ip_allowed("192.168.1.1")
    assert is_peer_ip_allowed("93.184.216.34")

    secret = "ssrf-guard"
    relay = TurnRelay(secret, bind_host="127.0.0.1", advertised_ip="127.0.0.1", allow_private=False)
    tp = await start_stun_server("127.0.0.1", 0, turn_relay=relay)
    port = tp.get_extra_info("sockname")[1]
    ctp, client = await _udp_endpoint(("127.0.0.1", port))
    try:
        _, cls, _, _, username, key, nonce = await _allocate(client, secret)
        assert cls == 0x0100
        for blocked_ip in ("127.0.0.1", "169.254.169.254", "10.0.0.1", "::1"):
            tx = secrets.token_bytes(12)
            perm = _build_stun(
                stun_msg_type(METHOD_CREATE_PERMISSION, 0x0000),
                tx,
                [
                    (ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(blocked_ip, 9000, tx)),
                    (ATTR_USERNAME, username.encode()),
                    (ATTR_REALM, REALM_DEFAULT.encode()),
                    (ATTR_NONCE, nonce),
                ],
                key=key,
            )
            ctp.sendto(perm)
            raw, _ = await client.recv()
            m, c, _, amap = _parse_stun(raw)
            assert m == METHOD_CREATE_PERMISSION and c == 0x0110 and _err_code(amap[ATTR_ERROR_CODE]) == 403
    finally:
        ctp.close()
        tp.close()


@pytest.mark.asyncio
async def test_turn_per_ip_allocation_quota_and_gateway_wiring(tmp_path, monkeypatch):
    secret = "quota-secret"
    relay = TurnRelay(secret, bind_host="127.0.0.1", advertised_ip="127.0.0.1", allow_private=True)
    tp = await start_stun_server("127.0.0.1", 0, turn_relay=relay)
    port = tp.get_extra_info("sockname")[1]
    clients = []
    try:
        for i in range(MAX_ALLOCATIONS_PER_IP + 1):
            ctp, client = await _udp_endpoint(("127.0.0.1", port))
            clients.append((ctp, client))
            m, c, _, amap, _, _, _ = await _allocate(client, secret, identity=f"u{i}")
            assert m == METHOD_ALLOCATE
            if i < MAX_ALLOCATIONS_PER_IP:
                assert c == 0x0100
            else:
                assert c == 0x0110 and _err_code(amap[ATTR_ERROR_CODE]) == 486
    finally:
        for ctp, _ in clients:
            ctp.close()
        tp.close()

    # Gateway _start_stun auto-wires first-party TURN credentials when PROXION_TURN_ENABLED=1.
    from test_native_media_custody import gateway
    monkeypatch.setenv("PROXION_TURN_ENABLED", "1")
    monkeypatch.setenv("PROXION_STUN_HOST", "127.0.0.1")
    monkeypatch.delenv("TURN_URL", raising=False)
    monkeypatch.delenv("TURN_SECRET", raising=False)
    gw = gateway(tmp_path, "turn-wiring")
    gw.config.turn_url = None
    gw.config.turn_secret = None
    monkeypatch.setattr("proxion_messenger_core.gateway._stun_port_setting", lambda: 0)
    await gw._start_stun()
    try:
        # Fallback port 3478 may be busy in CI; if bound, credentials must be valid.
        if gw._stun_transport is not None:
            creds = gw._make_turn_creds("did:key:alice")
            assert creds is not None and creds["urls"][0].startswith("turn:127.0.0.1:")
            assert creds["username"].endswith(":did:key:alice") and creds["credential"]
    finally:
        if getattr(gw, "_stun_transport", None) is not None:
            gw._stun_transport.close()
        gw._store.close()


@pytest.mark.asyncio
async def test_turn_rate_limit_drops_over_budget_packets():
    secret = "rate-limit"
    clock = [1000.0]
    relay = TurnRelay(
        secret,
        bind_host="127.0.0.1",
        advertised_ip="127.0.0.1",
        allow_private=True,
        alloc_kbps=8,  # 1024 bytes/s
        alloc_pps=2,
        now_fn=lambda: clock[0],
    )
    tp = await start_stun_server("127.0.0.1", 0, turn_relay=relay)
    port = tp.get_extra_info("sockname")[1]
    ctp, client = await _udp_endpoint(("127.0.0.1", port))
    ptp, peer = await _udp_endpoint(local_host="127.0.0.2")
    peer_addr = ("127.0.0.2", ptp.get_extra_info("sockname")[1])
    try:
        # Use real time for _allocate username expiry check, then freeze clock.
        clock[0] = time.time()
        _, cls, _, _, username, key, nonce = await _allocate(client, secret)
        assert cls == 0x0100
        ch = 0x4002
        tx_cb = secrets.token_bytes(12)
        cb = _build_stun(
            stun_msg_type(METHOD_CHANNEL_BIND, 0x0000),
            tx_cb,
            [
                (ATTR_CHANNEL_NUMBER, struct.pack("!HH", ch, 0)),
                (ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(peer_addr[0], peer_addr[1], tx_cb)),
                (ATTR_USERNAME, username.encode()),
                (ATTR_REALM, REALM_DEFAULT.encode()),
                (ATTR_NONCE, nonce),
            ],
            key=key,
        )
        ctp.sendto(cb)
        await client.recv()

        # pps=2 allows 2 packets at the same timestamp, drops the 3rd.
        for payload in (b"p1", b"p2", b"p3"):
            ctp.sendto(struct.pack("!HH", ch, len(payload)) + payload)
        assert (await peer.recv())[0] == b"p1"
        assert (await peer.recv())[0] == b"p2"
        with pytest.raises(asyncio.TimeoutError):
            await peer.recv(timeout=0.15)
    finally:
        ctp.close()
        ptp.close()
        tp.close()


def test_turn_constructor_makes_no_dns_call(monkeypatch):
    def boom(*_a, **_k):
        raise AssertionError("constructor must not resolve names")
    monkeypatch.setattr(socket, "getaddrinfo", boom)
    relay = TurnRelay("no-dns", bind_host="127.0.0.1", advertised_ip="203.0.113.10", allow_private=True)
    assert relay._self_ips == frozenset({"127.0.0.1", "203.0.113.10"})


@pytest.mark.asyncio
async def test_turn_refuses_gateway_self_ips_even_when_allow_private():
    secret = "self-ip"
    relay = TurnRelay(
        secret,
        bind_host="127.0.0.1",
        advertised_ip="203.0.113.10",
        resolved_ips=await resolve_host_ips("localhost"),
        allow_private=True,
    )
    tp = await start_stun_server("127.0.0.1", 0, turn_relay=relay)
    port = tp.get_extra_info("sockname")[1]
    ctp, client = await _udp_endpoint(("127.0.0.1", port))
    try:
        _, cls, _, _, username, key, nonce = await _allocate(client, secret)
        assert cls == 0x0100
        for self_ip in ("127.0.0.1", "203.0.113.10"):
            tx = secrets.token_bytes(12)
            perm = _build_stun(
                stun_msg_type(METHOD_CREATE_PERMISSION, 0x0000),
                tx,
                [
                    (ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(self_ip, 9000, tx)),
                    (ATTR_USERNAME, username.encode()),
                    (ATTR_REALM, REALM_DEFAULT.encode()),
                    (ATTR_NONCE, nonce),
                ],
                key=key,
            )
            ctp.sendto(perm)
            raw, _ = await client.recv()
            m, c, _, amap = _parse_stun(raw)
            assert m == METHOD_CREATE_PERMISSION and c == 0x0110 and _err_code(amap[ATTR_ERROR_CODE]) == 403
    finally:
        ctp.close()
        tp.close()


@pytest.mark.asyncio
async def test_turn_port_range_exhaustion_returns_508():
    import socket as _sock
    # Reserve two free ports in a tight 1-port range by probing an ephemeral port.
    with _sock.socket(_sock.AF_INET, _sock.SOCK_DGRAM) as s:
        s.bind(("127.0.0.1", 0))
        only_port = s.getsockname()[1]
    secret = "port-range"
    relay = TurnRelay(
        secret,
        bind_host="127.0.0.1",
        advertised_ip="127.0.0.1",
        allow_private=True,
        port_range=(only_port, only_port),
    )
    tp = await start_stun_server("127.0.0.1", 0, turn_relay=relay)
    port = tp.get_extra_info("sockname")[1]
    c1_tp, c1 = await _udp_endpoint(("127.0.0.1", port))
    c2_tp, c2 = await _udp_endpoint(("127.0.0.1", port))
    try:
        _, cls1, tx1, amap1, _, _, _ = await _allocate(c1, secret, identity="u1")
        assert cls1 == 0x0100
        assert _unpack_xor_addr(amap1[ATTR_XOR_RELAYED_ADDRESS], tx1)[1] == only_port

        _, cls2, _, amap2, _, _, _ = await _allocate(c2, secret, identity="u2")
        assert cls2 == 0x0110 and _err_code(amap2[ATTR_ERROR_CODE]) == 508
    finally:
        c1_tp.close()
        c2_tp.close()
        tp.close()


@pytest.mark.asyncio
async def test_turn_disabled_by_env_flag_and_logs_contain_no_ips(tmp_path, monkeypatch, caplog):
    import logging
    from test_native_media_custody import gateway

    # PROXION_TURN_ENABLED=0 disables built-in TURN even on a public host with STUN port set.
    monkeypatch.setenv("PROXION_TURN_ENABLED", "0")
    monkeypatch.setenv("PROXION_STUN_HOST", "127.0.0.1")
    monkeypatch.delenv("TURN_URL", raising=False)
    monkeypatch.delenv("TURN_SECRET", raising=False)
    gw = gateway(tmp_path, "turn-off")
    gw.config.turn_url = None
    gw.config.turn_secret = None
    monkeypatch.setattr(gw, "_stun_public_host", lambda: "relay.example.com")
    monkeypatch.setattr("proxion_messenger_core.gateway._stun_port_setting", lambda: 0)
    await gw._start_stun()
    try:
        assert gw._make_turn_creds("did:key:alice") is None
    finally:
        if getattr(gw, "_stun_transport", None) is not None:
            gw._stun_transport.close()
        gw._store.close()

    # No client or peer IP appears in proxion.turn DEBUG logs across a full lifecycle.
    caplog.set_level(logging.DEBUG, logger="proxion.turn")
    caplog.clear()
    secret = "no-ip-logs"
    relay = TurnRelay(secret, bind_host="127.0.0.1", advertised_ip="127.0.0.1", allow_private=True)
    # Remove 127.0.0.1 from _self_ips for this loopback round-trip test.
    relay._self_ips = frozenset()
    tp = await start_stun_server("127.0.0.1", 0, turn_relay=relay)
    port = tp.get_extra_info("sockname")[1]
    ctp, client = await _udp_endpoint(("127.0.0.1", port))
    ptp, peer = await _udp_endpoint(local_host="127.0.0.2")
    peer_addr = ("127.0.0.2", ptp.get_extra_info("sockname")[1])
    try:
        _, cls, _, _, username, key, nonce = await _allocate(client, secret)
        assert cls == 0x0100
        tx_p = secrets.token_bytes(12)
        ctp.sendto(_build_stun(stun_msg_type(METHOD_CREATE_PERMISSION, 0x0000), tx_p,
            [(ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(peer_addr[0], peer_addr[1], tx_p)),
             (ATTR_USERNAME, username.encode()), (ATTR_REALM, REALM_DEFAULT.encode()), (ATTR_NONCE, nonce)], key=key))
        await client.recv()
        tx_s = secrets.token_bytes(12)
        ctp.sendto(_build_stun(stun_msg_type(METHOD_SEND, 0x0010), tx_s,
            [(ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(peer_addr[0], peer_addr[1], tx_s)), (ATTR_DATA, b"hi")]))
        await peer.recv()
        tx_r = secrets.token_bytes(12)
        ctp.sendto(_build_stun(stun_msg_type(METHOD_REFRESH, 0x0000), tx_r,
            [(ATTR_LIFETIME, struct.pack("!I", 0)),
             (ATTR_USERNAME, username.encode()), (ATTR_REALM, REALM_DEFAULT.encode()), (ATTR_NONCE, nonce)], key=key))
        await client.recv()
    finally:
        ctp.close()
        ptp.close()
        tp.close()
    assert all("127.0.0.1" not in rec.getMessage() for rec in caplog.records)
