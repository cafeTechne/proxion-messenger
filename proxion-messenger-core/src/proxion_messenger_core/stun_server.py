"""A minimal STUN responder (RFC 5389 Binding) so clients need no third-party STUN.

A device behind a router asks a STUN server which public address its packets
come from, then offers that address to a peer for a direct WebRTC connection.
Answering here keeps that "who connects when, from where" record on the user's
own gateway instead of a public server. Only Binding requests are answered,
with the observed address (XOR-MAPPED-ADDRESS); nothing is stored. The reply is
no larger than a request plus 12 bytes, and each source address is rate
limited, so the port is a poor amplifier.
"""
from __future__ import annotations

import asyncio
import ipaddress
import logging
import struct
import time
from typing import Optional

logger = logging.getLogger(__name__)

MAGIC_COOKIE = 0x2112A442
BINDING_REQUEST = 0x0001
BINDING_SUCCESS = 0x0101
ATTR_XOR_MAPPED_ADDRESS = 0x0020
_HEADER = struct.Struct("!HHI12s")
_MAX_REQUEST = 548  # the smallest MTU STUN must work within (RFC 5389 section 7.1)


def binding_response(data: bytes, addr: tuple) -> Optional[bytes]:
    """The Binding success response for *data* from *addr*, or None to stay silent."""
    if not 20 <= len(data) <= _MAX_REQUEST:
        return None
    msg_type, length, cookie, txid = _HEADER.unpack_from(data)
    if msg_type != BINDING_REQUEST or cookie != MAGIC_COOKIE or length != len(data) - 20 or length % 4:
        return None
    try:
        ip = ipaddress.ip_address(addr[0])
        port = int(addr[1])
    except (ValueError, TypeError, IndexError):
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    xport = port ^ (MAGIC_COOKIE >> 16)
    if ip.version == 4:
        family, raw = 0x01, int(ip) ^ MAGIC_COOKIE
        value = struct.pack("!xBHI", family, xport, raw)
    else:
        mask = struct.pack("!I", MAGIC_COOKIE) + txid
        raw = bytes(a ^ b for a, b in zip(ip.packed, mask))
        value = struct.pack("!xBH", 0x02, xport) + raw
    attr = struct.pack("!HH", ATTR_XOR_MAPPED_ADDRESS, len(value)) + value
    return _HEADER.pack(BINDING_SUCCESS, len(attr), MAGIC_COOKIE, txid) + attr


class _RateLimit:
    """At most *rate* replies per second per source address (bounded table)."""

    def __init__(self, rate: int = 20, max_sources: int = 4096):
        self.rate, self.max_sources = rate, max_sources
        self._seen: dict[str, tuple[float, int]] = {}

    def allow(self, host: str, now: Optional[float] = None) -> bool:
        now = time.monotonic() if now is None else now
        start, count = self._seen.get(host, (now, 0))
        if now - start >= 1.0:
            start, count = now, 0
        if count >= self.rate:
            return False
        if host not in self._seen and len(self._seen) >= self.max_sources:
            self._seen.pop(next(iter(self._seen)))
        self._seen[host] = (start, count + 1)
        return True


class StunProtocol(asyncio.DatagramProtocol):
    def __init__(self, rate: int = 20, turn_relay=None):
        self.transport = None
        self._limit = _RateLimit(rate)
        self._turn = turn_relay
        self._turn_tasks: set[asyncio.Task] = set()

    def connection_made(self, transport):
        self.transport = transport
        if self._turn is not None:
            self._turn.attach(transport)

    def datagram_received(self, data, addr):
        if self._turn is not None:
            from .turn_server import is_channel_data, is_turn_packet
            if is_channel_data(data) or is_turn_packet(data):
                if not is_channel_data(data) and not self._limit.allow(str(addr[0])):
                    return
                task = asyncio.ensure_future(self._turn.handle_datagram(data, addr))
                self._turn_tasks.add(task)
                task.add_done_callback(self._turn_tasks.discard)
                return
        reply = binding_response(data, addr)
        if reply is not None and self.transport is not None and self._limit.allow(str(addr[0])):
            self.transport.sendto(reply, addr)

    def error_received(self, exc):
        logger.debug("stun: %s", exc)

    def connection_lost(self, exc):
        for task in list(self._turn_tasks):
            task.cancel()
        self._turn_tasks.clear()
        if self._turn is not None:
            self._turn.close()


async def start_stun_server(host: str, port: int, *, turn_relay=None):
    """Bind the responder; returns the transport, or None when the port is unavailable."""
    loop = asyncio.get_running_loop()
    try:
        transport, _ = await loop.create_datagram_endpoint(
            lambda: StunProtocol(turn_relay=turn_relay),
            local_addr=(host, port),
        )
    except OSError as exc:
        logger.warning("STUN responder not started on UDP port %s: %s", port, exc)
        return None
    logger.info("STUN%s responder listening on UDP port %s", "+TURN" if turn_relay else "", port)
    return transport
