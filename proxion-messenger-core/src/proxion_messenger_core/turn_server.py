"""Built-in first-party RFC 5766 UDP TURN relay for the gateway.

Shares the gateway's UDP STUN socket (`stun_server.py`) so self-hosted
gateways can provide authenticated NAT traversal and IP-hiding relays
using the gateway's own `TURN_SECRET` without third-party TURN servers.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import logging
import os
import secrets
import socket
import struct
import time
from typing import Callable, Iterable, Optional

logger = logging.getLogger("proxion.turn")

MAGIC_COOKIE = 0x2112A442

# STUN / TURN classes
_CLASS_REQUEST = 0x0000
_CLASS_INDICATION = 0x0010
_CLASS_RESPONSE = 0x0100
_CLASS_ERROR = 0x0110

# TURN methods
METHOD_ALLOCATE = 0x0003
METHOD_REFRESH = 0x0004
METHOD_SEND = 0x0006
METHOD_DATA = 0x0007
METHOD_CREATE_PERMISSION = 0x0008
METHOD_CHANNEL_BIND = 0x0009

TURN_METHODS = frozenset({
    METHOD_ALLOCATE,
    METHOD_REFRESH,
    METHOD_SEND,
    METHOD_CREATE_PERMISSION,
    METHOD_CHANNEL_BIND,
})

# Attributes
ATTR_USERNAME = 0x0006
ATTR_MESSAGE_INTEGRITY = 0x0008
ATTR_ERROR_CODE = 0x0009
ATTR_CHANNEL_NUMBER = 0x000C
ATTR_LIFETIME = 0x000D
ATTR_XOR_PEER_ADDRESS = 0x0012
ATTR_DATA = 0x0013
ATTR_REALM = 0x0014
ATTR_NONCE = 0x0015
ATTR_XOR_RELAYED_ADDRESS = 0x0016
ATTR_REQUESTED_TRANSPORT = 0x0019
ATTR_XOR_MAPPED_ADDRESS = 0x0020

TRANSPORT_UDP = 17

MAX_ALLOCATIONS = 64
MAX_ALLOCATIONS_PER_IP = 4
MAX_PERMISSIONS_PER_ALLOC = 16
MAX_CHANNELS_PER_ALLOC = 16
MAX_LIFETIME = 600
PERMISSION_TTL = 300
NONCE_TTL = 1800
MAX_NONCES = 512
REALM_DEFAULT = "proxion"

DEFAULT_TURN_KBPS = 4096
DEFAULT_TURN_PPS = 500
DEFAULT_TURN_GLOBAL_KBPS = 32768


def _env_positive_int(name: str, default: int) -> int:
    try:
        val = int(os.environ.get(name, str(default)) or default)
        return val if val > 0 else default
    except ValueError:
        return default


def parse_port_range(raw: Optional[str]) -> Optional[tuple[int, int]]:
    text = (raw or "").strip()
    if not text or "-" not in text:
        return None
    left, right = text.split("-", 1)
    try:
        start, end = int(left.strip()), int(right.strip())
    except ValueError:
        return None
    if not (1 <= start <= end <= 65535):
        return None
    return start, end


def _resolve_self_ips(
    bind_host: str,
    advertised_ip: Optional[str],
    resolved_ips: Iterable[str] = (),
) -> frozenset[str]:
    """Addresses the relay must never connect to. Pure: no network calls."""
    ips: set[str] = set()
    for candidate in (bind_host, advertised_ip, *resolved_ips):
        if not candidate:
            continue
        try:
            ip = ipaddress.ip_address(candidate)
            if not ip.is_unspecified:
                ips.add(str(ip))
        except ValueError:
            pass
    return frozenset(ips)


async def resolve_host_ips(host: Optional[str]) -> frozenset[str]:
    """Resolve a public host name to its IPs without blocking the event loop."""
    if not host:
        return frozenset()
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, None)
    except OSError:
        return frozenset()
    ips: set[str] = set()
    for family, _socktype, _proto, _canon, sockaddr in infos:
        if family in (socket.AF_INET, socket.AF_INET6) and sockaddr:
            try:
                ips.add(str(ipaddress.ip_address(sockaddr[0])))
            except ValueError:
                pass
    return frozenset(ips)


class _TokenBucket:
    def __init__(self, rate: float, capacity: float, now: float):
        self.rate = float(rate)
        self.capacity = float(capacity)
        self.tokens = float(capacity)
        self.last = float(now)

    def consume(self, amount: float, now: float) -> bool:
        if now > self.last:
            self.tokens = min(self.capacity, self.tokens + (now - self.last) * self.rate)
            self.last = now
        if self.tokens < amount:
            return False
        self.tokens -= amount
        return True


def stun_msg_type(method: int, msg_class: int) -> int:
    return (method & 0x000F) | ((method & 0x0070) << 1) | ((method & 0x0F80) << 2) | msg_class


def parse_msg_type(msg_type: int) -> tuple[int, int]:
    method = (msg_type & 0x000F) | ((msg_type & 0x00E0) >> 1) | ((msg_type & 0x3E00) >> 2)
    msg_class = msg_type & 0x0110
    return method, msg_class


def is_channel_data(data: bytes) -> bool:
    return len(data) >= 4 and (data[0] & 0xC0) == 0x40


def is_turn_packet(data: bytes) -> bool:
    if is_channel_data(data):
        return True
    if len(data) < 20:
        return False
    msg_type, _length, cookie = struct.unpack("!HHI", data[:8])
    if cookie != MAGIC_COOKIE:
        return False
    method, _ = parse_msg_type(msg_type)
    return method in TURN_METHODS


def is_peer_ip_allowed(
    ip_str: str,
    *,
    allow_private: bool = False,
    blocked_ips: frozenset[str] | set[str] | tuple[str, ...] = (),
) -> bool:
    """Block SSRF targets (self, loopback, link-local, private, multicast, unspecified)."""
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    if str(ip) in blocked_ips:
        return False
    if ip.is_multicast or ip.is_unspecified or ip.is_reserved:
        return False
    if not allow_private and (ip.is_loopback or ip.is_link_local or ip.is_private):
        return False
    return True


def _pack_attr(attr_type: int, value: bytes) -> bytes:
    pad = (-len(value)) % 4
    return struct.pack("!HH", attr_type, len(value)) + value + (b"\x00" * pad)


def _pack_xor_addr(ip_str: str, port: int, tx_id: bytes) -> bytes:
    ip = ipaddress.ip_address(ip_str)
    xport = port ^ (MAGIC_COOKIE >> 16)
    if ip.version == 4:
        raw = bytes(b ^ m for b, m in zip(ip.packed, struct.pack("!I", MAGIC_COOKIE)))
        return struct.pack("!BBH", 0, 1, xport) + raw
    mask = struct.pack("!I", MAGIC_COOKIE) + tx_id
    raw = bytes(b ^ m for b, m in zip(ip.packed, mask))
    return struct.pack("!BBH", 0, 2, xport) + raw


def _unpack_xor_addr(value: bytes, tx_id: bytes) -> Optional[tuple[str, int]]:
    if len(value) < 8:
        return None
    _, family, xport = struct.unpack("!BBH", value[:4])
    port = xport ^ (MAGIC_COOKIE >> 16)
    if family == 1 and len(value) == 8:
        raw = bytes(b ^ m for b, m in zip(value[4:8], struct.pack("!I", MAGIC_COOKIE)))
        return str(ipaddress.IPv4Address(raw)), port
    if family == 2 and len(value) == 20:
        mask = struct.pack("!I", MAGIC_COOKIE) + tx_id
        raw = bytes(b ^ m for b, m in zip(value[4:20], mask))
        return str(ipaddress.IPv6Address(raw)), port
    return None


def _pack_error_code(code: int, reason: str) -> bytes:
    cls = code // 100
    num = code % 100
    return struct.pack("!BB", 0, 0) + bytes([cls & 0x07, num]) + reason.encode("utf-8")


def _parse_attrs(body: bytes) -> Optional[tuple[list[tuple[int, bytes, int]], Optional[int]]]:
    """Return ([(attr_type, value, offset_in_msg)], mi_offset_in_msg)."""
    attrs: list[tuple[int, bytes, int]] = []
    mi_offset: Optional[int] = None
    pos = 0
    while pos + 4 <= len(body):
        atype, alen = struct.unpack("!HH", body[pos:pos + 4])
        vstart = pos + 4
        vend = vstart + alen
        if vend > len(body):
            return None
        val = body[vstart:vend]
        msg_off = 20 + pos
        attrs.append((atype, val, msg_off))
        if atype == ATTR_MESSAGE_INTEGRITY and mi_offset is None:
            mi_offset = msg_off
            break  # RFC 5389: attributes after MESSAGE-INTEGRITY are ignored
        pos = vend + ((-alen) % 4)
    return attrs, mi_offset


def _build_stun(msg_type: int, tx_id: bytes, attrs: list[tuple[int, bytes]], key: Optional[bytes] = None) -> bytes:
    body = b"".join(_pack_attr(t, v) for t, v in attrs)
    if key is None:
        return struct.pack("!HHI", msg_type, len(body), MAGIC_COOKIE) + tx_id + body
    hdr_for_hmac = struct.pack("!HHI", msg_type, len(body) + 24, MAGIC_COOKIE) + tx_id + body
    digest = hmac.new(key, hdr_for_hmac, hashlib.sha1).digest()
    return hdr_for_hmac + _pack_attr(ATTR_MESSAGE_INTEGRITY, digest)


def _long_term_key(username: str, realm: str, password: str) -> bytes:
    return hashlib.md5(f"{username}:{realm}:{password}".encode("utf-8")).digest()


class _RelaySocketProtocol(asyncio.DatagramProtocol):
    def __init__(self, on_packet: Callable[[bytes, tuple[str, int]], None]):
        self.transport: Optional[asyncio.DatagramTransport] = None
        self._on_packet = on_packet

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        self._on_packet(data, (str(addr[0]), int(addr[1])))

    def error_received(self, exc):
        logger.debug("turn relay socket error: %s", type(exc).__name__)


class _Allocation:
    def __init__(
        self,
        *,
        client_addr: tuple[str, int],
        username: str,
        key: bytes,
        transport: asyncio.DatagramTransport,
        relayed_addr: tuple[str, int],
        expires_at: float,
        bps: float,
        pps: float,
        now: float,
    ):
        self.client_addr = client_addr
        self.username = username
        self.key = key
        self.transport = transport
        self.relayed_addr = relayed_addr
        self.expires_at = expires_at
        self.permissions: dict[str, float] = {}
        self.channels: dict[int, tuple[str, int, float]] = {}
        self.peer_to_channel: dict[tuple[str, int], int] = {}
        self.byte_bucket = _TokenBucket(bps, bps, now)
        self.pkt_bucket = _TokenBucket(pps, pps, now)

    def permit(self, ip: str, now: float) -> bool:
        if ip not in self.permissions and len(self.permissions) >= MAX_PERMISSIONS_PER_ALLOC:
            return False
        self.permissions[ip] = now + PERMISSION_TTL
        return True

    def is_permitted(self, ip: str, now: float) -> bool:
        exp = self.permissions.get(ip)
        if exp is None or exp < now:
            self.permissions.pop(ip, None)
            return False
        return True

    def bind_channel(self, channel: int, peer: tuple[str, int], now: float) -> bool:
        if channel not in self.channels and len(self.channels) >= MAX_CHANNELS_PER_ALLOC:
            return False
        old = self.channels.get(channel)
        if old is not None and (old[0], old[1]) != peer:
            return False
        existing_ch = self.peer_to_channel.get(peer)
        if existing_ch is not None and existing_ch != channel:
            return False
        if not self.permit(peer[0], now):
            return False
        exp = now + PERMISSION_TTL
        self.channels[channel] = (peer[0], peer[1], exp)
        self.peer_to_channel[peer] = channel
        return True

    def get_channel_peer(self, channel: int, now: float) -> Optional[tuple[str, int]]:
        entry = self.channels.get(channel)
        if entry is None:
            return None
        ip, port, exp = entry
        if exp < now:
            self.channels.pop(channel, None)
            self.peer_to_channel.pop((ip, port), None)
            return None
        return ip, port

    def close(self) -> None:
        try:
            self.transport.close()
        except Exception:
            pass


class TurnRelay:
    """RFC 5766 UDP TURN relay state machine attached to the STUN socket."""

    def __init__(
        self,
        secret: str,
        *,
        realm: str = REALM_DEFAULT,
        bind_host: str = "0.0.0.0",
        advertised_ip: Optional[str] = None,
        resolved_ips: Iterable[str] = (),
        allow_private: Optional[bool] = None,
        port_range: Optional[tuple[int, int]] = None,
        alloc_kbps: Optional[int] = None,
        alloc_pps: Optional[int] = None,
        global_kbps: Optional[int] = None,
        now_fn: Optional[Callable[[], float]] = None,
    ):
        self._secret = secret
        self._realm = realm
        self._bind_host = bind_host
        self._advertised_ip = advertised_ip
        self._allow_private = (
            (os.environ.get("PROXION_TURN_ALLOW_PRIVATE", "").strip() == "1")
            if allow_private is None else allow_private
        )
        self._self_ips = _resolve_self_ips(bind_host, advertised_ip, resolved_ips)
        self._port_range = port_range if port_range is not None else parse_port_range(os.environ.get("PROXION_TURN_PORTS"))
        self._used_ports: set[int] = set()
        kbps = alloc_kbps if alloc_kbps is not None else _env_positive_int("PROXION_TURN_KBPS", DEFAULT_TURN_KBPS)
        pps = alloc_pps if alloc_pps is not None else _env_positive_int("PROXION_TURN_PPS", DEFAULT_TURN_PPS)
        g_kbps = global_kbps if global_kbps is not None else _env_positive_int("PROXION_TURN_GLOBAL_KBPS", DEFAULT_TURN_GLOBAL_KBPS)
        self._alloc_bps = max(1, (kbps * 1024) // 8)
        self._alloc_pps = max(1, pps)
        self._global_bps = max(1, (g_kbps * 1024) // 8)
        self._now = time.time if now_fn is None else now_fn
        self._global_byte_bucket = _TokenBucket(self._global_bps, self._global_bps, self._now())
        self._allocations: dict[tuple[str, int], _Allocation] = {}
        self._nonces: dict[str, float] = {}
        self._client_transport: Optional[asyncio.DatagramTransport] = None

    def attach(self, transport: asyncio.DatagramTransport) -> None:
        self._client_transport = transport

    def _release_allocation(self, alloc: _Allocation) -> None:
        self._used_ports.discard(alloc.relayed_addr[1])
        alloc.close()

    def close(self) -> None:
        for alloc in list(self._allocations.values()):
            self._release_allocation(alloc)
        self._allocations.clear()
        self._used_ports.clear()
        self._nonces.clear()

    def _issue_nonce(self, now: float) -> str:
        self._sweep_nonces(now)
        if len(self._nonces) >= MAX_NONCES:
            self._nonces.pop(next(iter(self._nonces)))
        nonce = secrets.token_hex(16)
        self._nonces[nonce] = now + NONCE_TTL
        return nonce

    def _valid_nonce(self, nonce: str, now: float) -> bool:
        exp = self._nonces.get(nonce)
        if exp is None or exp < now:
            self._nonces.pop(nonce, None)
            return False
        return True

    def _sweep_nonces(self, now: float) -> None:
        expired = [k for k, v in self._nonces.items() if v < now]
        for k in expired:
            self._nonces.pop(k, None)

    def _sweep_allocations(self, now: float) -> None:
        expired = [k for k, alloc in self._allocations.items() if alloc.expires_at <= now]
        for k in expired:
            alloc = self._allocations.pop(k)
            self._release_allocation(alloc)

    def _verify_password(self, username: str, now: float) -> Optional[str]:
        if ":" not in username:
            return None
        expiry_s, _identity = username.split(":", 1)
        try:
            expiry = int(expiry_s)
        except ValueError:
            return None
        if expiry < int(now):
            return None
        mac = hmac.new(self._secret.encode(), username.encode(), hashlib.sha1)
        return base64.b64encode(mac.digest()).decode()

    def _authenticate(
        self,
        raw: bytes,
        tx_id: bytes,
        method: int,
        attrs: list[tuple[int, bytes, int]],
        mi_offset: Optional[int],
        now: float,
    ) -> tuple[Optional[str], Optional[bytes], Optional[bytes]]:
        """Return (username, key, error_response)."""
        amap = {t: v for t, v, _ in attrs}
        if ATTR_MESSAGE_INTEGRITY not in amap or ATTR_USERNAME not in amap or ATTR_NONCE not in amap or mi_offset is None:
            nonce = self._issue_nonce(now)
            err = _build_stun(
                stun_msg_type(method, _CLASS_ERROR),
                tx_id,
                [
                    (ATTR_ERROR_CODE, _pack_error_code(401, "Unauthorized")),
                    (ATTR_REALM, self._realm.encode("utf-8")),
                    (ATTR_NONCE, nonce.encode("utf-8")),
                ],
            )
            return None, None, err
        try:
            username = amap[ATTR_USERNAME].decode("utf-8")
            nonce = amap[ATTR_NONCE].decode("utf-8")
            realm = amap.get(ATTR_REALM, b"").decode("utf-8") or self._realm
        except UnicodeDecodeError:
            return None, None, _build_stun(stun_msg_type(method, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(400, "Bad Request"))])
        if not self._valid_nonce(nonce, now):
            fresh = self._issue_nonce(now)
            err = _build_stun(
                stun_msg_type(method, _CLASS_ERROR),
                tx_id,
                [
                    (ATTR_ERROR_CODE, _pack_error_code(438, "Stale Nonce")),
                    (ATTR_REALM, self._realm.encode("utf-8")),
                    (ATTR_NONCE, fresh.encode("utf-8")),
                ],
            )
            return None, None, err
        password = self._verify_password(username, now)
        if password is None or realm != self._realm:
            nonce_out = self._issue_nonce(now)
            err = _build_stun(
                stun_msg_type(method, _CLASS_ERROR),
                tx_id,
                [
                    (ATTR_ERROR_CODE, _pack_error_code(401, "Unauthorized")),
                    (ATTR_REALM, self._realm.encode("utf-8")),
                    (ATTR_NONCE, nonce_out.encode("utf-8")),
                ],
            )
            return None, None, err
        key = _long_term_key(username, self._realm, password)
        adjusted = struct.pack("!H", mi_offset - 20 + 24)
        signed_slice = raw[:2] + adjusted + raw[4:mi_offset]
        expected_hmac = hmac.new(key, signed_slice, hashlib.sha1).digest()
        if not hmac.compare_digest(expected_hmac, amap[ATTR_MESSAGE_INTEGRITY]):
            nonce_out = self._issue_nonce(now)
            err = _build_stun(
                stun_msg_type(method, _CLASS_ERROR),
                tx_id,
                [
                    (ATTR_ERROR_CODE, _pack_error_code(401, "Unauthorized")),
                    (ATTR_REALM, self._realm.encode("utf-8")),
                    (ATTR_NONCE, nonce_out.encode("utf-8")),
                ],
            )
            return None, None, err
        return username, key, None

    def _relayed_ip_for(self, sockname: tuple) -> str:
        if self._advertised_ip:
            return self._advertised_ip
        ip = str(sockname[0])
        if ip in ("0.0.0.0", "::"):
            return "127.0.0.1" if ip == "0.0.0.0" else "::1"
        return ip

    def _allow_relay_packet(self, alloc: _Allocation, nbytes: int, now: float) -> bool:
        if not alloc.pkt_bucket.consume(1, now):
            return False
        if not alloc.byte_bucket.consume(nbytes, now):
            return False
        return self._global_byte_bucket.consume(nbytes, now)

    def _forward_from_peer(self, client_addr: tuple[str, int], data: bytes, peer_addr: tuple[str, int]) -> None:
        alloc = self._allocations.get(client_addr)
        if alloc is None or self._client_transport is None:
            return
        now = self._now()
        if alloc.expires_at <= now:
            self._allocations.pop(client_addr, None)
            self._release_allocation(alloc)
            return
        if not alloc.is_permitted(peer_addr[0], now):
            return
        if not self._allow_relay_packet(alloc, len(data), now):
            return
        ch = alloc.peer_to_channel.get(peer_addr)
        if ch is not None and alloc.get_channel_peer(ch, now) == peer_addr:
            frame = struct.pack("!HH", ch, len(data)) + data
            self._client_transport.sendto(frame, client_addr)
            return
        tx_id = secrets.token_bytes(12)
        ind = _build_stun(
            stun_msg_type(METHOD_DATA, _CLASS_INDICATION),
            tx_id,
            [
                (ATTR_XOR_PEER_ADDRESS, _pack_xor_addr(peer_addr[0], peer_addr[1], tx_id)),
                (ATTR_DATA, data),
            ],
        )
        self._client_transport.sendto(ind, client_addr)

    async def handle_datagram(self, data: bytes, addr: tuple[str, int]) -> None:
        client_addr = (str(addr[0]), int(addr[1]))
        now = self._now()
        self._sweep_allocations(now)
        if is_channel_data(data):
            channel, length = struct.unpack("!HH", data[:4])
            if 0x4000 <= channel <= 0x7FFF and len(data) >= 4 + length:
                alloc = self._allocations.get(client_addr)
                if alloc is not None:
                    peer = alloc.get_channel_peer(channel, now)
                    payload = data[4:4 + length]
                    if peer is not None and alloc.is_permitted(peer[0], now) and self._allow_relay_packet(alloc, len(payload), now):
                        alloc.transport.sendto(payload, peer)
            return
        if len(data) < 20 or self._client_transport is None:
            return
        msg_type, length, cookie = struct.unpack("!HHI", data[:8])
        if cookie != MAGIC_COOKIE or len(data) < 20 + length:
            return
        tx_id = data[8:20]
        method, msg_class = parse_msg_type(msg_type)
        parsed = _parse_attrs(data[20:20 + length])
        if parsed is None:
            return
        attrs, mi_offset = parsed

        if method == METHOD_SEND and msg_class == _CLASS_INDICATION:
            alloc = self._allocations.get(client_addr)
            if alloc is None:
                return
            amap = {t: v for t, v, _ in attrs}
            peer = _unpack_xor_addr(amap.get(ATTR_XOR_PEER_ADDRESS, b""), tx_id)
            payload = amap.get(ATTR_DATA)
            if peer and payload is not None and alloc.is_permitted(peer[0], now) and self._allow_relay_packet(alloc, len(payload), now):
                alloc.transport.sendto(payload, peer)
            return

        if msg_class != _CLASS_REQUEST:
            return

        username, key, auth_err = self._authenticate(data, tx_id, method, attrs, mi_offset, now)
        if auth_err is not None or username is None or key is None:
            if auth_err is not None:
                self._client_transport.sendto(auth_err, client_addr)
            return
        amap = {t: v for t, v, _ in attrs}

        if method == METHOD_ALLOCATE:
            req_tx = amap.get(ATTR_REQUESTED_TRANSPORT)
            if not req_tx or len(req_tx) != 4 or req_tx[0] != TRANSPORT_UDP:
                resp = _build_stun(stun_msg_type(METHOD_ALLOCATE, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(442, "Unsupported Transport Protocol"))], key)
                self._client_transport.sendto(resp, client_addr)
                return
            if client_addr in self._allocations:
                resp = _build_stun(stun_msg_type(METHOD_ALLOCATE, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(437, "Allocation Mismatch"))], key)
                self._client_transport.sendto(resp, client_addr)
                return
            per_ip = sum(1 for addr_k in self._allocations if addr_k[0] == client_addr[0])
            if len(self._allocations) >= MAX_ALLOCATIONS or per_ip >= MAX_ALLOCATIONS_PER_IP:
                resp = _build_stun(stun_msg_type(METHOD_ALLOCATE, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(486, "Allocation Quota Reached"))], key)
                self._client_transport.sendto(resp, client_addr)
                return
            lifetime = MAX_LIFETIME
            if ATTR_LIFETIME in amap and len(amap[ATTR_LIFETIME]) == 4:
                lifetime = min(MAX_LIFETIME, max(1, struct.unpack("!I", amap[ATTR_LIFETIME])[0]))
            loop = asyncio.get_running_loop()
            family = socket.AF_INET6 if ":" in self._bind_host else socket.AF_INET
            relay_tp = None
            proto_factory = lambda: _RelaySocketProtocol(lambda pdata, paddr: self._forward_from_peer(client_addr, pdata, paddr))
            if self._port_range is not None:
                start_p, end_p = self._port_range
                for candidate_port in range(start_p, end_p + 1):
                    if candidate_port in self._used_ports:
                        continue
                    try:
                        relay_tp, _ = await loop.create_datagram_endpoint(
                            proto_factory,
                            local_addr=(self._bind_host, candidate_port),
                            family=family,
                        )
                        break
                    except OSError:
                        continue
                if relay_tp is None:
                    resp = _build_stun(stun_msg_type(METHOD_ALLOCATE, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(508, "Insufficient Capacity"))], key)
                    self._client_transport.sendto(resp, client_addr)
                    return
            else:
                try:
                    relay_tp, _ = await loop.create_datagram_endpoint(
                        proto_factory,
                        local_addr=(self._bind_host, 0),
                        family=family,
                    )
                except OSError:
                    resp = _build_stun(stun_msg_type(METHOD_ALLOCATE, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(500, "Server Error"))], key)
                    self._client_transport.sendto(resp, client_addr)
                    return
            sockname = relay_tp.get_extra_info("sockname")
            relayed = (self._relayed_ip_for(sockname), int(sockname[1]))
            self._used_ports.add(relayed[1])
            alloc = _Allocation(
                client_addr=client_addr,
                username=username,
                key=key,
                transport=relay_tp,
                relayed_addr=relayed,
                expires_at=now + lifetime,
                bps=self._alloc_bps,
                pps=self._alloc_pps,
                now=now,
            )
            self._allocations[client_addr] = alloc
            resp = _build_stun(
                stun_msg_type(METHOD_ALLOCATE, _CLASS_RESPONSE),
                tx_id,
                [
                    (ATTR_XOR_RELAYED_ADDRESS, _pack_xor_addr(relayed[0], relayed[1], tx_id)),
                    (ATTR_LIFETIME, struct.pack("!I", lifetime)),
                    (ATTR_XOR_MAPPED_ADDRESS, _pack_xor_addr(client_addr[0], client_addr[1], tx_id)),
                ],
                key,
            )
            self._client_transport.sendto(resp, client_addr)
            return

        alloc = self._allocations.get(client_addr)
        if alloc is None or alloc.username != username:
            resp = _build_stun(stun_msg_type(method, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(437, "Allocation Mismatch"))], key)
            self._client_transport.sendto(resp, client_addr)
            return

        if method == METHOD_REFRESH:
            lifetime = MAX_LIFETIME
            if ATTR_LIFETIME in amap and len(amap[ATTR_LIFETIME]) == 4:
                lifetime = min(MAX_LIFETIME, struct.unpack("!I", amap[ATTR_LIFETIME])[0])
            if lifetime == 0:
                self._allocations.pop(client_addr, None)
                self._release_allocation(alloc)
            else:
                alloc.expires_at = now + lifetime
            resp = _build_stun(stun_msg_type(METHOD_REFRESH, _CLASS_RESPONSE), tx_id, [(ATTR_LIFETIME, struct.pack("!I", lifetime))], key)
            self._client_transport.sendto(resp, client_addr)
            return

        if method == METHOD_CREATE_PERMISSION:
            peers = [_unpack_xor_addr(v, tx_id) for t, v, _ in attrs if t == ATTR_XOR_PEER_ADDRESS]
            if not peers or any(p is None for p in peers):
                resp = _build_stun(stun_msg_type(METHOD_CREATE_PERMISSION, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(400, "Bad Request"))], key)
                self._client_transport.sendto(resp, client_addr)
                return
            for peer_ip, _ in peers:  # type: ignore[misc]
                if not is_peer_ip_allowed(peer_ip, allow_private=self._allow_private, blocked_ips=self._self_ips):
                    resp = _build_stun(stun_msg_type(METHOD_CREATE_PERMISSION, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(403, "Forbidden"))], key)
                    self._client_transport.sendto(resp, client_addr)
                    return
            for peer_ip, _ in peers:  # type: ignore[misc]
                if not alloc.permit(peer_ip, now):
                    resp = _build_stun(stun_msg_type(METHOD_CREATE_PERMISSION, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(508, "Insufficient Capacity"))], key)
                    self._client_transport.sendto(resp, client_addr)
                    return
            resp = _build_stun(stun_msg_type(METHOD_CREATE_PERMISSION, _CLASS_RESPONSE), tx_id, [], key)
            self._client_transport.sendto(resp, client_addr)
            return

        if method == METHOD_CHANNEL_BIND:
            ch_val = amap.get(ATTR_CHANNEL_NUMBER)
            peer = _unpack_xor_addr(amap.get(ATTR_XOR_PEER_ADDRESS, b""), tx_id)
            if not ch_val or len(ch_val) != 4 or peer is None:
                resp = _build_stun(stun_msg_type(METHOD_CHANNEL_BIND, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(400, "Bad Request"))], key)
                self._client_transport.sendto(resp, client_addr)
                return
            channel = struct.unpack("!H", ch_val[:2])[0]
            if not (0x4000 <= channel <= 0x7FFF):
                resp = _build_stun(stun_msg_type(METHOD_CHANNEL_BIND, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(400, "Bad Request"))], key)
                self._client_transport.sendto(resp, client_addr)
                return
            if not is_peer_ip_allowed(peer[0], allow_private=self._allow_private, blocked_ips=self._self_ips):
                resp = _build_stun(stun_msg_type(METHOD_CHANNEL_BIND, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(403, "Forbidden"))], key)
                self._client_transport.sendto(resp, client_addr)
                return
            if not alloc.bind_channel(channel, peer, now):
                resp = _build_stun(stun_msg_type(METHOD_CHANNEL_BIND, _CLASS_ERROR), tx_id, [(ATTR_ERROR_CODE, _pack_error_code(400, "Bad Request"))], key)
                self._client_transport.sendto(resp, client_addr)
                return
            resp = _build_stun(stun_msg_type(METHOD_CHANNEL_BIND, _CLASS_RESPONSE), tx_id, [], key)
            self._client_transport.sendto(resp, client_addr)
            return
