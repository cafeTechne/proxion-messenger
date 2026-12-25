"""Sealed delivery spool: a locked gateway receives without being able to read.

See ``docs/AT_REST_SPOOL.md`` for the design. In short: while the vault is
locked the gateway binds its HTTP port for delivery endpoints only, checks
each delivery with public material, and writes it sealed to an
MLKEM1024-P384 public key whose private half is sealed under the DEK. After
unlock :func:`drain` opens the items and feeds them, in arrival order, through
the normal inbound handlers.

Nothing here logs an address, a sender id or a body.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import struct
import time
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from . import gateway_vault as gv
from .data_seal import DataSealer
from .pq_kem import (
    MLKEM1024_P384_CT_BYTES, MLKEM1024_P384_PUB_BYTES, MLKEM1024_P384_SEED_BYTES,
    kem1024_decapsulate, kem1024_encapsulate, kem1024_keypair,
)

_log = logging.getLogger(__name__)

SPOOL_DIR = "spool"
SPOOL_KEY_FILE = "spool.key"
SPOOL_KEY_NEXT = "spool.key.next"
QUARANTINE_DIR = "spool.tampered"
KEY_LABEL = "spool-key"
DISABLE_ENV = "PROXION_LOCKED_SPOOL"

MAGIC = b"PXQ1"
_ITEM_INFO = b"proxion-spool-item-v1"
_NONCE_LEN = 12
_TAG_LEN = 16
OVERHEAD = len(MAGIC) + MLKEM1024_P384_CT_BYTES + _NONCE_LEN + _TAG_LEN
_REC_HEAD = struct.Struct(">BB16sQI")  # version, route, item id, arrival ns, body length
RECORD_VERSION = 1
# Every item file has exactly one of these sizes.
BUCKETS = (8 * 1024, 40 * 1024, 160 * 1024)

ROUTE_RELAY = "/relay"
ROUTE_INVITE = "/invite"
ROUTE_DECLINE = "/invite/decline"
ROUTE_WITHDRAW = "/invite/withdraw"
ROUTE_CODES = {ROUTE_RELAY: 1, ROUTE_INVITE: 2, ROUTE_DECLINE: 3, ROUTE_WITHDRAW: 4}
ROUTE_NAMES = {v: k for k, v in ROUTE_CODES.items()}
# Same body limits as the unlocked endpoints.
ROUTE_LIMITS = {ROUTE_RELAY: 128 * 1024, ROUTE_INVITE: 64 * 1024,
                ROUTE_DECLINE: 4 * 1024, ROUTE_WITHDRAW: 4 * 1024}

MAX_ITEMS = 2000
MAX_BYTES = 64 * 1024 * 1024
PER_SOURCE_PER_MIN = 30
GLOBAL_PER_MIN = 600
MAX_CONNECTIONS = 32
IO_TIMEOUT_S = 10.0
MAX_HEADER_LINES = 64
MAX_LINE = 8192
# Items older than a queued relay's retry life are dropped, not drained.
MAX_AGE_S = 2 * 24 * 3600
_FUTURE_SLACK_NS = 5 * 60 * 10**9

# Relay content types that are kept for later. Ephemeral ones (voice, typing,
# presence, media queries, direct control) are answered "retry" instead.
ENVELOPE_TYPES = frozenset({
    "dm_reaction", "dm_edit", "dm_delete", "dm_pin", "dm_disappear_timer", "contact_removed",
    "room_message", "room_reaction", "room_edit", "room_delete", "room_moderation",
    "room_emoji", "room_update",
})

_ACCEPTED_BODY = b'{"status":"received"}'
_UNAVAILABLE_BODY = b'{"error":"unavailable","retry_after":60}'


# ── keys ───────────────────────────────────────────────────────────────────


def spool_enabled(environ=None) -> bool:
    env = os.environ if environ is None else environ
    return (env.get(DISABLE_ENV) or "1").strip().lower() not in ("0", "false", "no", "off")


def _write_key(sealer: DataSealer, path: Path, seed: bytes | bytearray, pub: bytes) -> None:
    blob = bytearray(seed) + bytearray(pub)
    try:
        # Bound to the final name so spool.key.next can be renamed into place.
        sealer.write(path, bytes(blob), KEY_LABEL, bind=SPOOL_KEY_FILE)
    finally:
        gv.zeroize(blob)


def _read_key(sealer: DataSealer, path: Path) -> Optional[tuple[bytearray, bytes]]:
    try:
        raw = bytearray(sealer.read(path, KEY_LABEL, bind=SPOOL_KEY_FILE))
    except gv.VaultError:
        return None
    if len(raw) != MLKEM1024_P384_SEED_BYTES + MLKEM1024_P384_PUB_BYTES:
        gv.zeroize(raw)
        return None
    seed = raw[:MLKEM1024_P384_SEED_BYTES]
    pub = bytes(raw[MLKEM1024_P384_SEED_BYTES:])
    gv.zeroize(raw)
    return seed, pub


def _unlink(path: Path) -> None:
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


@dataclass
class SpoolKeys:
    """Result of :func:`prepare_keys`. ``seed`` is None when nothing may be drained."""

    seed: Optional[bytearray]
    pub: Optional[bytes]
    tampered: bool = False
    created: bool = False

    def wipe(self) -> None:
        gv.zeroize(self.seed)
        self.seed = None


def _bind_fresh_key(data_dir: Path, sealer: DataSealer) -> tuple[bytearray, bytes]:
    pub, seed = kem1024_keypair()
    seed = bytearray(seed)
    nxt = data_dir / SPOOL_KEY_NEXT
    _write_key(sealer, nxt, seed, pub)
    gv.set_spool_public_key(data_dir / gv.VAULT_FILE, sealer.dek, pub)
    os.replace(nxt, data_dir / SPOOL_KEY_FILE)
    gv._fsync_dir(data_dir)
    return seed, pub


def _quarantine(data_dir: Path) -> None:
    """Move the spool and its private key aside, unopened, for later inspection.

    The old private key goes with the items: some of them may have been
    sealed to it before the vault field was changed.
    """
    src = data_dir / SPOOL_DIR
    has_items = src.is_dir() and any(src.iterdir())
    keys = [data_dir / n for n in (SPOOL_KEY_FILE, SPOOL_KEY_NEXT) if (data_dir / n).exists()]
    if not has_items and not keys:
        return
    dest = data_dir / QUARANTINE_DIR / secrets.token_hex(8)
    dest.mkdir(mode=0o700, parents=True)
    if has_items:
        os.replace(src, dest / SPOOL_DIR)
    for k in keys:
        os.replace(k, dest / k.name)
    gv._fsync_dir(dest)
    gv._fsync_dir(data_dir)


def prepare_keys(data_dir: os.PathLike | str, dek: bytes | bytearray) -> SpoolKeys:
    """After unlock: check the spool key binding, create or recover the key.

    * No binding yet: make a keypair and bind it.
    * Binding valid: load the private key that matches it (finishing an
      interrupted rotation).
    * Binding fails its MAC, or no private key matches: refuse to drain, move
      the spool aside unopened, and bind a fresh key so the next lock period
      never seals to the suspect key.
    """
    data_dir = Path(data_dir)
    vault_file = data_dir / gv.VAULT_FILE
    vault = gv.read_vault(vault_file)  # unreadable: raise, touch nothing
    sealer = DataSealer(dek)
    try:
        pub = vault.spool.pub if vault.spool is not None else None
        if pub is not None and not gv.spool_binding_ok(vault, dek):
            _log.warning("security: the locked-delivery key in the vault was changed;"
                         " spooled deliveries are not drained")
            _quarantine(data_dir)
            seed, pub = _bind_fresh_key(data_dir, sealer)
            gv.zeroize(seed)
            return SpoolKeys(seed=None, pub=pub, tampered=True, created=True)
        if pub is None:
            _quarantine(data_dir)  # items without a bound key cannot be trusted
            seed, pub = _bind_fresh_key(data_dir, sealer)
            return SpoolKeys(seed=seed, pub=pub, created=True)
        match: Optional[bytearray] = None
        for name in (SPOOL_KEY_FILE, SPOOL_KEY_NEXT):
            got = _read_key(sealer, data_dir / name)
            if got is None:
                continue
            seed, kpub = got
            if match is None and kpub == pub:
                match = seed
                if name == SPOOL_KEY_NEXT:
                    os.replace(data_dir / SPOOL_KEY_NEXT, data_dir / SPOOL_KEY_FILE)
                    gv._fsync_dir(data_dir)
            else:
                gv.zeroize(seed)
        _unlink(data_dir / SPOOL_KEY_NEXT)
        if match is None:
            _log.warning("security: the locked-delivery private key is missing or does not"
                         " match the vault; spooled deliveries are not drained")
            _quarantine(data_dir)
            seed, pub = _bind_fresh_key(data_dir, sealer)
            gv.zeroize(seed)
            return SpoolKeys(seed=None, pub=pub, tampered=True, created=True)
        return SpoolKeys(seed=match, pub=pub)
    finally:
        sealer.close()


def rotate_keys(data_dir: os.PathLike | str, dek: bytes | bytearray, keys: SpoolKeys) -> None:
    """Replace the spool keypair. Only call with an empty spool and a verified binding."""
    data_dir = Path(data_dir)
    gv.verified_spool_public_key(data_dir / gv.VAULT_FILE, dek)  # raises if changed meanwhile
    sealer = DataSealer(dek)
    try:
        seed, pub = _bind_fresh_key(data_dir, sealer)
    finally:
        sealer.close()
    keys.wipe()
    keys.seed, keys.pub = seed, pub


# ── item format ────────────────────────────────────────────────────────────


@dataclass
class Record:
    route: str
    item_id: bytes
    arrival_ns: int
    body: bytes


def bucket_for(record_len: int) -> Optional[int]:
    for size in BUCKETS:
        if record_len + OVERHEAD <= size:
            return size
    return None


def _item_key(shared: bytes, kem_ct: bytes) -> bytes:
    return HKDF(algorithm=hashes.SHA384(), length=32, salt=MAGIC + kem_ct,
                info=_ITEM_INFO).derive(shared)


def seal_item(pub: bytes, route: str, body: bytes, *, arrival_ns: Optional[int] = None,
              item_id: Optional[bytes] = None) -> bytes:
    """Seal one delivery to the spool public key, padded to a bucket size."""
    code = ROUTE_CODES[route]
    item_id = secrets.token_bytes(16) if item_id is None else item_id
    arrival_ns = time.time_ns() if arrival_ns is None else arrival_ns
    rec = _REC_HEAD.pack(RECORD_VERSION, code, item_id, arrival_ns, len(body)) + bytes(body)
    size = bucket_for(len(rec))
    if size is None:
        raise ValueError("delivery too large for the spool")
    kem_ct, shared = kem1024_encapsulate(pub)
    key = _item_key(shared, kem_ct)
    nonce = secrets.token_bytes(_NONCE_LEN)
    plain = rec + bytes(size - OVERHEAD - len(rec))
    aad = MAGIC + kem_ct + size.to_bytes(4, "big")
    blob = MAGIC + kem_ct + nonce + AESGCM(key).encrypt(nonce, plain, aad)
    assert len(blob) == size
    return blob


def open_item(seed: bytes | bytearray, blob: bytes) -> Record:
    """Open a spool item. Raises ValueError on any problem."""
    size = len(blob)
    if size not in BUCKETS or blob[:4] != MAGIC:
        raise ValueError("not a spool item")
    kem_ct = bytes(blob[4:4 + MLKEM1024_P384_CT_BYTES])
    off = 4 + MLKEM1024_P384_CT_BYTES
    nonce = bytes(blob[off:off + _NONCE_LEN])
    try:
        shared = kem1024_decapsulate(kem_ct, bytes(seed))
        plain = AESGCM(_item_key(shared, kem_ct)).decrypt(
            nonce, bytes(blob[off + _NONCE_LEN:]), MAGIC + kem_ct + size.to_bytes(4, "big"))
    except (InvalidTag, ValueError) as exc:
        raise ValueError("spool item does not open") from exc
    ver, code, item_id, arrival_ns, blen = _REC_HEAD.unpack_from(plain)
    if ver != RECORD_VERSION or code not in ROUTE_NAMES or _REC_HEAD.size + blen > len(plain):
        raise ValueError("bad spool record")
    body = plain[_REC_HEAD.size:_REC_HEAD.size + blen]
    if any(plain[_REC_HEAD.size + blen:]):
        raise ValueError("bad spool padding")
    return Record(ROUTE_NAMES[code], item_id, arrival_ns, body)


# ── checks a locked gateway can make ───────────────────────────────────────


def _is_did_key(value) -> bool:
    return isinstance(value, str) and value.startswith("did:key:") and len(value) < 256


def locked_check(route: str, body: bytes) -> bool:
    """Whether a locked gateway should keep this delivery.

    Uses public material only: signatures from did:key identities and their
    freshness. ``sealed_dm`` hides its sender from us until unlock, so only its
    shape is checked. Everything else is refused (the sender retries later).
    """
    if route not in ROUTE_LIMITS or not body or len(body) > ROUTE_LIMITS[route]:
        return False
    try:
        data = json.loads(body)
    except (ValueError, UnicodeDecodeError, RecursionError):
        return False
    if type(data) is not dict:
        return False
    try:
        if route == ROUTE_RELAY:
            return _relay_ok(data)
        if route == ROUTE_INVITE:
            return _invite_ok(data)
        return _notice_ok(route, body)
    except Exception:
        return False


def _relay_ok(data: dict) -> bool:
    from .relay import verify_relay_envelope, verify_relay_message
    ct = data.get("content_type")
    if ct in (None, "", "dm_fanout"):
        from_webid = data.get("from_webid")
        if not _is_did_key(from_webid):
            return False  # an HTTPS WebID needs a network lookup: wait for unlock
        fields = [data.get(k) for k in ("to_webid", "message_id", "content", "timestamp", "signature")]
        if not all(isinstance(f, str) and f for f in fields):
            return False
        to_webid, message_id, content, timestamp, signature = fields
        scope = "dm-fanout" if ct == "dm_fanout" else str(data.get("message_scope") or "")
        return verify_relay_message(
            from_webid, to_webid, message_id, content, timestamp, signature,
            str(data.get("relay_nonce") or ""), message_scope=scope,
            relay_ts=str(data.get("relay_ts") or ""))
    if ct == "sealed_dm":
        sealed = data.get("sealed_payload")
        return isinstance(sealed, str) and 0 < len(sealed) <= ROUTE_LIMITS[ROUTE_RELAY]
    if ct in ENVELOPE_TYPES:
        return bool(data.get("relay_nonce")) and verify_relay_envelope(data)
    return False


def _invite_ok(data: dict) -> bool:
    if data.get("@type") != "FederationInvite":
        return False
    from .federation import FederationInvite
    from .handshake import _ed25519_verify
    invite = FederationInvite.from_dict(data)
    return bool(invite.verify(_ed25519_verify)) and invite.expires_at >= time.time()


def _notice_ok(route: str, body: bytes) -> bool:
    from ._gateway_http import HttpEndpointsMixin
    from .gateway import invite_decline_signing_input, invite_withdraw_signing_input
    signing = invite_decline_signing_input if route == ROUTE_DECLINE else invite_withdraw_signing_input
    _iid, _did, err = HttpEndpointsMixin._verify_invite_notice(body, signing)
    return err is None


# ── the locked side: writing items ─────────────────────────────────────────


class _Rate:
    """Sliding one-minute window per key, bounded in size."""

    def __init__(self, per_min: int, max_keys: int = 4096):
        self.per_min = per_min
        self.max_keys = max_keys
        self._hits: dict[str, deque] = {}

    def allow(self, key: str, now: float) -> bool:
        if len(self._hits) >= self.max_keys and key not in self._hits:
            for k in [k for k, q in self._hits.items() if not q or now - q[-1] >= 60]:
                del self._hits[k]
            if len(self._hits) >= self.max_keys:
                return False
        q = self._hits.setdefault(key, deque())
        while q and now - q[0] >= 60:
            q.popleft()
        if len(q) >= self.per_min:
            return False
        q.append(now)
        return True


class SpoolWriter:
    """Writes sealed items into ``<data_dir>/spool`` within fixed limits."""

    def __init__(self, data_dir: os.PathLike | str, pub: bytes, *, max_items: int = MAX_ITEMS,
                 max_bytes: int = MAX_BYTES, per_source_per_min: int = PER_SOURCE_PER_MIN,
                 global_per_min: int = GLOBAL_PER_MIN):
        if not isinstance(pub, (bytes, bytearray)) or len(pub) != MLKEM1024_P384_PUB_BYTES:
            raise ValueError("bad spool public key")
        self.dir = Path(data_dir) / SPOOL_DIR
        self.pub = bytes(pub)
        self.max_items = max_items
        self.max_bytes = max_bytes
        self._source_rate = _Rate(per_source_per_min)
        self._global_rate = _Rate(global_per_min, max_keys=1)
        self.count = 0
        self.bytes = 0
        self.accepted = 0
        self.refused = 0
        self._last_arrival = 0
        self._scan()

    def _scan(self) -> None:
        self.dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        for p in self.dir.iterdir():
            if p.name.startswith("."):
                _unlink(p)  # a temporary file left by a crash
                continue
            try:
                self.count += 1
                self.bytes += p.stat().st_size
            except OSError:
                pass

    def _next_arrival(self) -> int:
        now = time.time_ns()
        self._last_arrival = max(now, self._last_arrival + 1)
        return self._last_arrival

    def admit(self, source: str) -> bool:
        """Rate and capacity check before the body is even verified."""
        now = time.monotonic()
        if self.count >= self.max_items or self.bytes + BUCKETS[-1] > self.max_bytes:
            return False
        # Per source first, so one flooding source does not use up the global budget.
        return self._source_rate.allow(source or "?", now) and self._global_rate.allow("*", now)

    def write(self, route: str, body: bytes) -> bool:
        """Seal and store one delivery. Blocking (fsync): run it off the loop."""
        try:
            blob = seal_item(self.pub, route, body, arrival_ns=self._next_arrival())
        except ValueError:
            return False
        if self.count >= self.max_items or self.bytes + len(blob) > self.max_bytes:
            return False
        path = self.dir / secrets.token_hex(16)
        try:
            gv._atomic_write(path, blob)
            try:
                os.utime(path, (0, 0))
            except OSError:
                pass
        except OSError:
            return False
        self.count += 1
        self.bytes += len(blob)
        return True


# ── the locked side: the listener ──────────────────────────────────────────


def _response(status: str, body: bytes, *, cors: bool) -> bytes:
    head = (f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
            "Cache-Control: no-store\r\nConnection: close\r\n")
    if status.startswith("503"):
        head += "Retry-After: 60\r\n"
    if cors:
        head += "Access-Control-Allow-Origin: *\r\n"
    return (head + f"Content-Length: {len(body)}\r\n\r\n").encode() + body


_PREFLIGHT = (b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\n"
              b"Access-Control-Allow-Methods: POST, OPTIONS\r\n"
              b"Access-Control-Allow-Headers: Content-Type\r\nConnection: close\r\n\r\n")
_CORS_PATHS = (ROUTE_RELAY, ROUTE_INVITE)


class LockedListener:
    """HTTP(S) listener a locked gateway runs. Serves delivery POSTs and nothing else."""

    def __init__(self, writer: SpoolWriter, host: str, port: int, ssl_context=None):
        self.writer = writer
        self.host = host
        self.port = port
        self.ssl_context = ssl_context
        self._server: Optional[asyncio.AbstractServer] = None
        self._open = 0
        self._tasks: set = set()
        self._writers: set = set()

    async def start(self) -> None:
        self._server = await asyncio.start_server(
            self._handle, self.host, self.port, ssl=self.ssl_context, limit=MAX_LINE,
            ssl_handshake_timeout=IO_TIMEOUT_S if self.ssl_context else None,
            reuse_address=True if os.name != "nt" else None)
        if self.port == 0 and self._server.sockets:
            self.port = self._server.sockets[0].getsockname()[1]

    async def stop(self) -> None:
        if self._server is None:
            return
        self._server.close()
        for w in list(self._writers):
            try:
                w.close()
            except Exception:
                pass
        for t in list(self._tasks):
            t.cancel()
        try:
            await asyncio.wait_for(self._server.wait_closed(), 5)
        except (asyncio.TimeoutError, Exception):
            pass
        self._server = None

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        if task is not None:
            self._tasks.add(task)
        self._writers.add(writer)
        self._open += 1
        try:
            if self._open > MAX_CONNECTIONS:
                out = _response("503 Service Unavailable", _UNAVAILABLE_BODY, cors=False)
            else:
                try:
                    out = await asyncio.wait_for(self._request(reader, writer), IO_TIMEOUT_S)
                except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError,
                        ValueError, ConnectionError, UnicodeDecodeError):
                    out = _response("503 Service Unavailable", _UNAVAILABLE_BODY, cors=False)
            try:
                writer.write(out)
                await asyncio.wait_for(writer.drain(), IO_TIMEOUT_S)
            except Exception:
                pass
        finally:
            self._open -= 1
            self._writers.discard(writer)
            if task is not None:
                self._tasks.discard(task)
            try:
                writer.close()
            except Exception:
                pass

    async def _request(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> bytes:
        line = await reader.readline()
        parts = line.decode("latin-1").split()
        if len(parts) != 3 or not parts[2].startswith("HTTP/1."):
            raise ValueError("bad request line")
        method, target = parts[0], parts[1]
        path = target.split("?", 1)[0]
        headers: dict[str, str] = {}
        for _ in range(MAX_HEADER_LINES + 1):
            h = await reader.readline()
            if h in (b"\r\n", b"\n", b""):
                break
            k, sep, v = h.decode("latin-1").partition(":")
            if not sep:
                raise ValueError("bad header")
            headers[k.strip().lower()] = v.strip()
        else:
            raise ValueError("too many headers")
        cors = path in _CORS_PATHS
        unavailable = _response("503 Service Unavailable", _UNAVAILABLE_BODY, cors=cors)
        if method == "OPTIONS" and cors:
            return _PREFLIGHT
        if method != "POST" or path not in ROUTE_LIMITS:
            return unavailable
        if "transfer-encoding" in headers:
            return unavailable
        ctype = headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if ctype not in ("application/json", "application/ld+json"):
            return unavailable
        try:
            length = int(headers.get("content-length", ""))
        except ValueError:
            return unavailable
        if not (0 < length <= ROUTE_LIMITS[path]):
            return unavailable
        source = _source_of(writer, headers)
        if not self.writer.admit(source):
            self.writer.refused += 1
            return unavailable
        body = await reader.readexactly(length)
        ok = await asyncio.to_thread(self._check_and_write, path, body)
        if not ok:
            self.writer.refused += 1
            return unavailable
        self.writer.accepted += 1
        return _response("200 OK", _ACCEPTED_BODY, cors=cors)

    def _check_and_write(self, route: str, body: bytes) -> bool:
        return locked_check(route, body) and self.writer.write(route, body)


def _source_of(writer: asyncio.StreamWriter, headers: dict) -> str:
    peer = writer.get_extra_info("peername")
    ip = peer[0] if isinstance(peer, tuple) and peer else ""
    if ip in ("127.0.0.1", "::1"):
        fwd = headers.get("x-forwarded-for", "").split(",", 1)[0].strip()
        if fwd:
            return fwd[:64]
    return ip


# ── after unlock: the drain ────────────────────────────────────────────────


@dataclass
class DrainResult:
    delivered: int = 0
    duplicates: int = 0
    dropped: int = 0
    kept: int = 0

    @property
    def empty(self) -> bool:
        return self.kept == 0


DEDUP_PREFIX = "spool:"


def _remove_item(path: Path) -> None:
    _unlink(path)
    gv._fsync_dir(path.parent)


async def _dispatch(gw, rec: Record) -> str:
    from .relay import verification_clock
    at = datetime.fromtimestamp(rec.arrival_ns / 1e9, tz=timezone.utc)
    with verification_clock(at):
        if rec.route == ROUTE_RELAY:
            # Rate limits were applied when the item arrived.
            limiter = getattr(gw, "_relay_rate_limiter", None)
            if isinstance(limiter, dict):
                limiter.pop("spool", None)
            status, _resp = await gw._handle_relay_post(rec.body, client_ip="spool")
        elif rec.route == ROUTE_INVITE:
            status, _resp = await gw._handle_invite_post(rec.body)
        elif rec.route == ROUTE_DECLINE:
            status, _resp = await gw._handle_invite_decline_post(rec.body)
        else:
            status, _resp = await gw._handle_invite_withdraw_post(rec.body)
    return status


async def drain(gw, data_dir: os.PathLike | str, seed: bytes | bytearray) -> DrainResult:
    """Feed every spooled delivery to the unlocked gateway, oldest first.

    Each item is marked ``spool:<id>`` in the store's relay dedup table after
    its handler ran and is deleted after that, so a crash at any point neither
    loses an item nor delivers it twice. A 5xx answer stops the drain and keeps
    the rest for the next unlock.
    """
    from .relay import RELAY_ID_DEDUP_TTL_SECONDS
    spool_dir = Path(data_dir) / SPOOL_DIR
    result = DrainResult()
    if not spool_dir.is_dir():
        return result
    store = getattr(gw, "_store", None)
    now_ns = time.time_ns()
    items: list[tuple[int, str, Record]] = []
    for path in spool_dir.iterdir():
        if path.name.startswith("."):
            _unlink(path)
            continue
        try:
            with open(path, "rb") as fh:
                blob = fh.read(BUCKETS[-1] + 1)
            rec = open_item(seed, blob)
        except (OSError, ValueError, struct.error):
            result.dropped += 1
            _remove_item(path)
            continue
        if not (now_ns - MAX_AGE_S * 10**9 <= rec.arrival_ns <= now_ns + _FUTURE_SLACK_NS):
            result.dropped += 1
            _remove_item(path)
            continue
        items.append((rec.arrival_ns, path.name, rec))
    items.sort(key=lambda t: (t[0], t[1]))
    for i, (_ns, name, rec) in enumerate(items):
        path = spool_dir / name
        key = DEDUP_PREFIX + rec.item_id.hex()
        if store is not None and store.has_seen_relay_id(key, ttl_seconds=RELAY_ID_DEDUP_TTL_SECONDS):
            result.duplicates += 1
            _remove_item(path)
            continue
        try:
            status = await _dispatch(gw, rec)
        except Exception:
            _log.warning("a spooled delivery failed in its handler; it was dropped", exc_info=False)
            status = "400 Bad Request"
        if status.startswith("5") or status.startswith("429"):
            result.kept = len(items) - i
            _log.warning("spool drain paused: the gateway is busy; %d deliveries kept", result.kept)
            break
        if store is not None:
            store.record_relay_id(key)
        _remove_item(path)
        result.delivered += 1
    return result


__all__ = [
    "SpoolKeys", "SpoolWriter", "LockedListener", "Record", "DrainResult",
    "prepare_keys", "rotate_keys", "seal_item", "open_item", "locked_check", "drain",
    "spool_enabled", "BUCKETS", "SPOOL_DIR", "SPOOL_KEY_FILE", "QUARANTINE_DIR",
]
