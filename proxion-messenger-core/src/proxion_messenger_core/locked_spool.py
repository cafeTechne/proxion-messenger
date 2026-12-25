"""Sealed delivery spool: a locked gateway receives without being able to read.

See ``docs/AT_REST_SPOOL.md`` for the design. In short: while the vault is
locked the gateway still listens (``locked_front``), checks each delivery
with public material, and writes it sealed to an
MLKEM1024-P384 public key whose private half is sealed under the DEK. After
unlock :func:`drain` opens the items and feeds them, in arrival order, through
the normal inbound handlers.

Nothing here logs an address, a sender id or a body.
"""
from __future__ import annotations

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
# A PXE1 envelope (docs/RELAY_ENVELOPE.md), kept unopened: the body is
# u8(eph) || box. The admission tag is not kept. It is opened at drain time
# with the inbound keys, which are under the data key.
ROUTE_PXE = "pxe1"
ROUTE_CODES = {ROUTE_RELAY: 1, ROUTE_INVITE: 2, ROUTE_DECLINE: 3, ROUTE_WITHDRAW: 4, ROUTE_PXE: 5}
ROUTE_NAMES = {v: k for k, v in ROUTE_CODES.items()}
# Same body limits as the unlocked endpoints.
ROUTE_LIMITS = {ROUTE_RELAY: 128 * 1024, ROUTE_INVITE: 64 * 1024,
                ROUTE_DECLINE: 4 * 1024, ROUTE_WITHDRAW: 4 * 1024,
                ROUTE_PXE: 1 + 1701 + 128 * 1024}

MAX_ITEMS = 2000
MAX_BYTES = 64 * 1024 * 1024
# Spools set aside after a key swap: the newest are kept, within both caps.
QUARANTINE_MAX_BATCHES = 3
QUARANTINE_MAX_BYTES = 2 * MAX_BYTES
PER_SOURCE_PER_MIN = 30
GLOBAL_PER_MIN = 600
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
    set_aside: int = 0  # deliveries moved to spool.tampered/ by this call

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


def _quarantine(data_dir: Path) -> int:
    """Move the spool and its private key aside, unopened, for later inspection.

    The old private key goes with the items: some of them may have been
    sealed to it before the vault field was changed. Returns the number of
    deliveries moved. Older batches beyond the caps are deleted.
    """
    src = data_dir / SPOOL_DIR
    items = [p for p in src.iterdir() if not p.name.startswith(".")] if src.is_dir() else []
    keys = [data_dir / n for n in (SPOOL_KEY_FILE, SPOOL_KEY_NEXT) if (data_dir / n).exists()]
    if not items and not keys:
        return 0
    dest = data_dir / QUARANTINE_DIR / secrets.token_hex(8)
    dest.mkdir(mode=0o700, parents=True)
    if src.is_dir() and any(src.iterdir()):
        os.replace(src, dest / SPOOL_DIR)
    for k in keys:
        os.replace(k, dest / k.name)
    gv._fsync_dir(dest)
    gv._fsync_dir(data_dir)
    prune_quarantine(data_dir, keep=dest.name)
    return len(items)


def _tree_bytes(path: Path) -> int:
    total = 0
    for p in path.rglob("*"):
        try:
            if p.is_file():
                total += p.stat().st_size
        except OSError:
            pass
    return total


def prune_quarantine(data_dir: os.PathLike | str, *, keep: str = "",
                     max_batches: int = QUARANTINE_MAX_BATCHES,
                     max_bytes: int = QUARANTINE_MAX_BYTES) -> int:
    """Delete the oldest quarantined batches beyond the caps. Returns how many went.

    The batch named *keep* (the one just set aside) is never deleted.
    """
    import shutil
    root = Path(data_dir) / QUARANTINE_DIR
    if not root.is_dir():
        return 0
    batches = []
    for p in root.iterdir():
        if p.is_dir():
            try:
                batches.append((p.stat().st_mtime_ns, p.name, p, _tree_bytes(p)))
            except OSError:
                pass
    batches.sort(key=lambda t: (t[0], t[1]))  # oldest first
    total = sum(b[3] for b in batches)
    removed = 0
    for _ns, name, path, size in list(batches):
        if len(batches) - removed <= max_batches and total <= max_bytes:
            break
        if name == keep:
            continue
        shutil.rmtree(path, ignore_errors=True)
        removed += 1
        total -= size
    if removed:
        gv._fsync_dir(root)
    return removed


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
            moved = _quarantine(data_dir)
            seed, pub = _bind_fresh_key(data_dir, sealer)
            gv.zeroize(seed)
            return SpoolKeys(seed=None, pub=pub, tampered=True, created=True, set_aside=moved)
        if pub is None:
            moved = _quarantine(data_dir)  # items without a bound key cannot be trusted
            seed, pub = _bind_fresh_key(data_dir, sealer)
            return SpoolKeys(seed=seed, pub=pub, created=True, tampered=moved > 0, set_aside=moved)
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
            moved = _quarantine(data_dir)
            seed, pub = _bind_fresh_key(data_dir, sealer)
            gv.zeroize(seed)
            return SpoolKeys(seed=None, pub=pub, tampered=True, created=True, set_aside=moved)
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
    if route == ROUTE_PXE:
        return _pxe_ok(body)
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


def pxe_body(eph: int, box: bytes) -> bytes:
    """The spool body of a PXE1 envelope: ``u8(eph) || box``."""
    return bytes([eph]) + box


def pxe_outer(body: bytes) -> tuple[int, dict]:
    """``(eph, outer)`` back from a spool body made by :func:`pxe_body`."""
    from . import relay_envelope as re_
    eph, box = body[0], bytes(body[1:])
    return eph, {"pxe": 1, "epoch": struct.unpack(">I", box[4:8])[0], "eph": eph, "box": re_.b64u(box)}


def _pxe_ok(body: bytes) -> bool:
    """The envelope's shape only: the box cannot be opened while locked."""
    from . import relay_envelope as re_
    if len(body) < 9 or body[0] not in (0, 1):
        return False
    try:
        re_.parse_outer(pxe_outer(body)[1])
    except re_.EnvelopeError:
        return False
    return True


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
        elif rec.route == ROUTE_PXE:
            # Opened now, with the inbound keys; the inner object goes through
            # the handler of its route like a delivery to the unlocked gateway.
            _eph, outer = pxe_outer(rec.body)
            status = await gw._pxe_open_and_dispatch(outer, "spool")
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
    "SpoolKeys", "SpoolWriter", "Record", "DrainResult", "prune_quarantine",
    "prepare_keys", "rotate_keys", "seal_item", "open_item", "locked_check", "drain",
    "spool_enabled", "BUCKETS", "SPOOL_DIR", "SPOOL_KEY_FILE", "QUARANTINE_DIR",
]
