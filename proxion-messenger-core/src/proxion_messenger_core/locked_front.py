"""What a locked gateway shows the network: the answers an unlocked one gives.

A locked gateway (``vault_unlock``) has no data key, so it cannot open its
database or its identity key. It still listens, so that peers can deliver
into the sealed spool (``locked_spool``), and a prober must not be able to
tell it from an unlocked gateway. Two parts make that work:

* :class:`LockedGatewayFace` runs the unlocked gateway's own HTTP handler
  (``HttpEndpointsMixin._make_http_handler``) with no store, so static files,
  404s, auth failures, CORS and security headers come from the same code.
  Delivery endpoints feed the spool; every other request is answered as an
  unlocked gateway answers a caller it does not know.
* The public snapshot (``public.json``): the few answers that need state an
  unlocked gateway hands to anyone (the discovery document, the pod status
  in the WebSocket greeting, the advertised URLs). The unlocked gateway
  writes it; the locked one serves it. It holds nothing that is not already
  given to an unauthenticated caller, plus SHA-256 hashes of outstanding
  invitation ids (so an acceptor of our friend request is told to retry,
  while a prober with a made-up id gets the usual answer).

See ``docs/AT_REST_SPOOL.md``.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import secrets
import time
from pathlib import Path
from typing import Optional

from . import admission
from . import gateway_vault as gv
from . import inbound_keys
from . import locked_spool as ls
from .gateway import GatewayConfig, ProxionGateway

_log = logging.getLogger(__name__)

SNAPSHOT_FILE = "public.json"
SNAPSHOT_VERSION = 1
_MAX_SNAPSHOT_BYTES = 1024 * 1024  # 31 signed inbound key descriptors are ~270 KB
_MAX_SNAPSHOT_DESCRIPTORS = 64

# Answers a busy unlocked gateway gives; senders keep the item and retry.
_RELAY_BUSY = ("429 Too Many Requests", '{"error":"rate limit exceeded"}')
_INVITE_BUSY = ("429 Too Many Requests", '{"error":"invite_rate_limited"}')
_RECEIVED = ("200 OK", '{"status":"received"}')
_STORED = ("202 Accepted", '{"status":"stored"}')
_SEALED_UNSUPPORTED = ("400 Bad Request", '{"error":"sealed_relay_not_supported"}')
# Relays that an unlocked gateway also drops when nobody is online to take
# them: a locked gateway may answer them the same way.
DROP_OK_TYPES = frozenset({
    "typing", "presence", "voice_signal", "voice_channel_join", "voice_channel_leave",
    "voice_channel_peer_joined", "voice_channel_peer_present",
})


# ── the public snapshot ────────────────────────────────────────────────────


def snapshot_path(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / SNAPSHOT_FILE


def snapshot_wanted(gw) -> bool:
    """Whether this gateway keeps a public snapshot for its locked periods.

    Only a vaulted gateway that receives while locked and is reachable from
    the network (it requires sign-in because it is not bound to loopback).
    A loopback gateway has no network prober, so its disk carries nothing.
    """
    cfg = gw.config
    return bool(cfg.vault_dek and cfg.http_port and cfg.web_dir and ls.spool_enabled()
                and gw._auth_enforced_by_config())


def _invite_hash(invitation_id: str) -> str:
    return hashlib.sha256(("proxion-invite-id|" + invitation_id).encode()).hexdigest()


def build_snapshot(gw) -> dict:
    """The public answers of the running gateway *gw*."""
    invites: list[str] = []
    store = getattr(gw, "_store", None)
    if store is not None:
        try:
            invites = sorted(_invite_hash(i) for i in store.pending_invitation_ids())
        except Exception:
            invites = []
    ks = getattr(gw, "_inbound_keys", None)
    return {
        "v": SNAPSHOT_VERSION,
        "discovery": gw._build_discovery_data(),
        # Every stored inbound key descriptor (public, signed at generation),
        # so the locked gateway publishes [current, next] by its own clock.
        "inbound_keys": ks.descriptors() if ks is not None else [],
        "ws_url": gw._ws_public_url(),
        "pod_url": gw._pod_url or "",
        "pod_webid": gw._pod_webid or "",
        "pod_available": bool(gw._pod_available),
        "stun_urls": list(gw._stun_urls()),
        "public_url": gw.config.public_url or "",
        "http_public_url": gw.config.http_public_url or "",
        "upnp_mapped": bool(gw.config.upnp_mapped),
        "public_deployment": bool(gw._public_deployment()),
        "invites": invites[:4096],
    }


def read_snapshot(data_dir: os.PathLike | str) -> Optional[dict]:
    """The snapshot, or None when it is missing or not well formed."""
    p = snapshot_path(data_dir)
    try:
        if p.stat().st_size > _MAX_SNAPSHOT_BYTES:
            return None
        snap = json.loads(p.read_bytes())
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    if not isinstance(snap, dict) or snap.get("v") != SNAPSHOT_VERSION:
        return None
    if not isinstance(snap.get("discovery"), dict) or not isinstance(snap.get("ws_url"), str):
        return None
    did = snap["discovery"].get("did")
    if not isinstance(did, str) or not did.startswith("did:key:"):
        return None
    for key in ("pod_url", "pod_webid", "public_url", "http_public_url"):
        if not isinstance(snap.get(key, ""), str):
            return None
    if not isinstance(snap.get("stun_urls", []), list) or not isinstance(snap.get("invites", []), list):
        return None
    ik = snap.get("inbound_keys", [])
    if (not isinstance(ik, list) or len(ik) > _MAX_SNAPSHOT_DESCRIPTORS
            or not all(isinstance(d, dict) for d in ik)):
        return None
    return snap


class SnapshotKeeper:
    """Keeps ``public.json`` and ``admission.keys`` in step with the unlocked
    gateway (each written on change)."""

    def __init__(self, data_dir: os.PathLike | str):
        self.data_dir = Path(data_dir)
        self.path = snapshot_path(data_dir)
        self._last: Optional[bytes] = None
        self._last_adm: Optional[frozenset] = None

    def _refresh_admission(self, gw, wanted: bool) -> None:
        """The admission key slots for the locked phase (docs/RELAY_ENVELOPE.md
        "Admission"). Rewritten, in a new random order, only when they change."""
        try:
            if not wanted:
                if self._last_adm is not None or admission.file_path(self.data_dir).exists():
                    admission.remove_file(self.data_dir)
                    self._last_adm = None
                return
            keys = getattr(gw, "_adm_keys", None)
            slots = list(keys.slots) if keys is not None else []
            cur = frozenset(slots)
            if cur == self._last_adm:
                return
            if self._last_adm is None and frozenset(admission.read_file(self.data_dir)) == cur:
                self._last_adm = cur  # already on disk (a restart): keep the file as it is
                return
            admission.write_file(self.data_dir, slots)
            self._last_adm = cur
        except Exception:
            _log.warning("the admission keys for locked periods were not written")

    def refresh(self, gw) -> None:
        self._refresh_admission(gw, snapshot_wanted(gw))
        try:
            if not snapshot_wanted(gw):
                if self._last is not None or self.path.exists():
                    ls._unlink(self.path)
                    self._last = None
                return
            # Insertion order is kept (no sort_keys): the locked gateway serves
            # the discovery document in the order the unlocked one builds it.
            blob = json.dumps(build_snapshot(gw)).encode()
            if blob == self._last:
                return
            gv._atomic_write(self.path, blob)
            self._last = blob
        except Exception:
            _log.warning("the public snapshot for locked periods was not written")

    async def run(self, gw, interval: float = 30.0) -> None:
        while True:
            await asyncio.sleep(interval)
            self.refresh(gw)  # small: a few dict reads and, on change, one file write


# ── the locked gateway ─────────────────────────────────────────────────────


class _Checkpoint(BaseException):
    """A real handler reached the point where it would act on state.

    A BaseException, so the handlers' own ``except Exception`` blocks let it
    through to :class:`LockedGatewayFace`.
    """


class _CheckpointMemory:
    """Dedup memory whose first lookup is a checkpoint."""

    def __contains__(self, _item) -> bool:
        raise _Checkpoint

    def append(self, _item) -> None:
        raise _Checkpoint


class _PublicAgent:
    """Stands in for AgentState: only the public identity key is known."""

    def __init__(self, pub: bytes):
        self.identity_pub_bytes = pub
        self.identity_key = None


class _NoBlocklist:
    def is_blocked(self, _ident) -> bool:
        return False


class LockedGatewayFace(ProxionGateway):
    """A ProxionGateway without a store or keys, for the locked listener.

    ``__init__`` deliberately does not run ProxionGateway's: that opens the
    database and writes side files. Only the in-memory state the HTTP and
    WebSocket entry points read is set up.
    """

    def __init__(self, writer: Optional[ls.SpoolWriter], config: GatewayConfig,
                 snapshot: Optional[dict], admission_slots: Optional[list] = None):
        self._spool = writer
        self._snap = snapshot or {}
        self.config = config
        # Admission keys (no names) from admission.keys, and the quota counters
        # that move into the unlocked gateway at unlock (hand_over).
        if admission_slots is None and writer is not None:
            admission_slots = admission.read_file(Path(writer.dir).parent)
        self._adm_keys = admission.AdmissionKeys(admission_slots or [])
        self._adm_quota = admission.AdmissionQuota()
        disc = self._snap.get("discovery") or {}
        pub = b""
        if disc.get("did"):
            try:
                from .didkey import did_to_pub_key
                pub = did_to_pub_key(disc["did"])
            except Exception:
                pub = b""
        self.agent = _PublicAgent(pub or secrets.token_bytes(32))
        self._store = None
        self._sealer = None
        self.blocklist = _NoBlocklist()
        self.dm_clients = {}
        self.own_pod_clients = {}
        self.room_memberships = {}
        self.clients = set()
        self._client_webids = {}
        self._webid_sockets = {}
        self._session_meta = {}
        self._session_device_did = {}
        self._session_signing_did = {}
        self._display_names = {}
        self._pending_auth = {}
        self._auth_verified = set()
        self._auth_fail_counts = {}
        self._proven_sockets = set()
        self._revoked_sessions = set()
        self._system_ws = set()
        self._rate_counters = {}
        self._rate_auth_counters = {}
        self._rate_heavy_counters = {}
        self._rate_signal_counters = {}
        self._rate_file_counters = {}
        self._rate_read_counters = {}
        self._ip_connection_counts = {}
        self._relay_rate_limiter = {}
        self._seen_relay_ids = _CheckpointMemory()
        self._seen_relay_nonces = _CheckpointMemory()
        self._revoked_dids = set()
        self._user_presence = {}
        self._presence_by_identity = {}
        self._peer_gateway_urls = {}
        self._relay_queue = {}
        self._local_rooms = {}
        self._room_codes = {}
        self._voice_sessions = {}
        self._voice_channels = {}
        self._pairing_sessions = {}
        self._did_pod_webids = {}
        self._force_auth = False
        self._owner_account_dids = set()
        self._owner_claim = None
        self._owner_claim_fails = {}
        self._pod_url = self._snap.get("pod_url") or None
        self._pod_webid = self._snap.get("pod_webid") or None
        self._pod_available = bool(self._snap.get("pod_available"))
        self._short_invite_token = secrets.token_hex(8)
        self._start_time = time.time()
        self._local_ip = disc.get("local_ip") or "127.0.0.1"
        self._stun_transport = None
        self._invite_hashes = frozenset(h for h in self._snap.get("invites", []) if isinstance(h, str))
        self._vapid_private_pem = os.environ.get("PROXION_VAPID_PRIVATE_KEY", "")
        self._vapid_public_b64 = os.environ.get("PROXION_VAPID_PUBLIC_KEY", "")
        self._vapid_subject = os.environ.get("PROXION_VAPID_SUBJECT", "")
        if not self._vapid_private_pem:
            try:
                from .webpush import generate_vapid_keypair
                self._vapid_private_pem, self._vapid_public_b64 = generate_vapid_keypair()
            except Exception:
                pass
        self._own_x25519_priv = None
        self._own_x25519_pub_b64 = ""

    # ── state an unlocked gateway gives anyone (from the snapshot) ─────────

    def _ws_public_url(self) -> str:
        return self._snap.get("ws_url") or super()._ws_public_url()

    def _build_discovery_data(self) -> dict:
        disc = self._snap.get("discovery")
        if not disc:
            raise LookupError("no public snapshot")  # the handler then closes the connection
        disc = dict(disc)
        if "inbound_keys" in disc:
            # The unlocked gateway's choice by date, from the same stored set;
            # past the last stored epoch the last key stays current.
            disc["inbound_keys"] = inbound_keys.published(self._snap.get("inbound_keys") or [],
                                                          inbound_keys.now())
        return disc

    def _stun_urls(self) -> list[str]:
        return [u for u in self._snap.get("stun_urls", []) if isinstance(u, str)]

    def _public_deployment(self) -> bool:
        if "public_deployment" in self._snap:
            return bool(self._snap["public_deployment"])
        return super()._public_deployment()

    def _proxion_address(self) -> str:
        return (self._snap.get("discovery") or {}).get("proxion_address") or ""

    def hand_over(self, gw) -> None:
        """Give the unlocked gateway the per-process values a prober can see."""
        if self._vapid_private_pem and not os.environ.get("PROXION_VAPID_PRIVATE_KEY"):
            gw._vapid_private_pem = self._vapid_private_pem
            gw._vapid_public_b64 = self._vapid_public_b64
        gw._short_invite_token = self._short_invite_token
        gw._start_time = self._start_time
        # What a sender can count must not change at unlock: the admission
        # quotas of this window and the memory of boxes already taken.
        gw._adm_quota = self._adm_quota
        seen = self.__dict__.get("_pxe_seen_boxes")
        if seen is not None:
            gw.__dict__["_pxe_seen_boxes"] = seen

    # ── deliveries ─────────────────────────────────────────────────────────
    #
    # Each delivery first runs through the unlocked gateway's own handler, so
    # a malformed or forged request gets exactly the unlocked answer. The
    # handler is stopped (``_Checkpoint``) at the first point where it would
    # act on state: dedup memory, sender binding, fanout, delivery to a
    # session. What got that far is sealed into the spool.

    def _spool_one(self, route: str, body: bytes, source: str) -> str:
        """``ok`` (sealed into the spool), ``busy`` (no room or rate) or ``refused``."""
        w = self._spool
        if w is None:
            return "busy"
        if not ls.locked_check(route, body):
            return "refused"
        if not w.admit(source):
            w.refused += 1
            return "busy"
        if not w.write(route, body):
            w.refused += 1
            return "busy"
        w.accepted += 1
        return "ok"

    async def _guarded(self, coro, fallback):
        try:
            return await coro
        except Exception:
            return fallback

    async def _run_real(self, coro) -> Optional[tuple[str, str]]:
        """The unlocked handler's answer, or None when it got past validation."""
        try:
            return await coro
        except _Checkpoint:
            return None

    async def _keep(self, route: str, body: bytes, source: str, *, drop_ok: bool,
                    busy: tuple[str, str]) -> tuple[str, str]:
        got = await asyncio.to_thread(self._spool_one, route, body, source)
        if got == "ok":
            return _RECEIVED
        if got == "refused" and drop_ok:
            return _RECEIVED  # an unlocked gateway drops it too when nobody is online
        return busy  # the sender keeps it and retries

    async def _handle_relay_post(self, body: bytes, client_ip: str = "unknown", **_kw) -> tuple[str, str]:
        try:
            data = json.loads(body)
        except Exception:
            data = None
        ct = data.get("content_type") if isinstance(data, dict) else None
        drop_ok = isinstance(ct, str) and ct in DROP_OK_TYPES
        try:
            answer = await self._run_real(super()._handle_relay_post(body, client_ip=client_ip))
        except Exception:
            return _RECEIVED if drop_ok else _RELAY_BUSY
        if answer == _SEALED_UNSUPPORTED and isinstance(data, dict) and data.get("sealed_payload"):
            answer = None  # sealed to our key: everything before unsealing passed
        if answer is not None:
            return answer
        # What an unlocked gateway answers when the recipient is not online.
        kept = _STORED if ct in (None, "", "sealed_dm") else _RECEIVED
        got = await self._keep(ls.ROUTE_RELAY, body, client_ip, drop_ok=drop_ok, busy=_RELAY_BUSY)
        return kept if got == _RECEIVED else got

    async def _pxe_accept(self, outer: dict, eph: int, client_ip: str) -> tuple[str, str]:
        """A PXE1 envelope whose outer shape is valid (checked by the shared
        _handle_pxe_post). Ephemeral ones are dropped, as an unlocked gateway
        answers them when nobody can take them; durable ones are spooled
        unopened and opened at drain time."""
        from ._gateway_http import PXE_BUSY, pxe_answer
        from .relay_envelope import EnvelopeError, unb64u, MAX_BOX_CHARS
        if eph:
            return pxe_answer(1)
        try:
            box = unb64u(outer["box"], MAX_BOX_CHARS)
        except (EnvelopeError, KeyError):
            return PXE_BUSY
        got = await asyncio.to_thread(self._spool_one, ls.ROUTE_PXE, ls.pxe_body(0, box), client_ip)
        return pxe_answer(0) if got == "ok" else PXE_BUSY

    async def _handle_invite_post(self, body: bytes, **_kw) -> tuple[str, str]:
        try:
            answer = await self._run_real(super()._handle_invite_post(body))
        except Exception:
            return _INVITE_BUSY
        if answer is not None and not answer[0].startswith("2"):
            return answer
        return await self._keep(ls.ROUTE_INVITE, body, "", drop_ok=False, busy=_INVITE_BUSY)

    async def _notice(self, route: str, body: bytes, real) -> tuple[str, str]:
        try:
            answer = await self._run_real(real(body))
        except Exception:
            return _RELAY_BUSY
        if answer is not None and not answer[0].startswith("2"):
            return answer
        return await self._keep(route, body, "", drop_ok=False, busy=_RELAY_BUSY)

    async def _handle_invite_decline_post(self, body: bytes, **_kw) -> tuple[str, str]:
        return await self._notice(ls.ROUTE_DECLINE, body, super()._handle_invite_decline_post)

    async def _handle_invite_withdraw_post(self, body: bytes, **_kw) -> tuple[str, str]:
        return await self._notice(ls.ROUTE_WITHDRAW, body, super()._handle_invite_withdraw_post)

    # Where the unlocked handlers start acting on state.
    def _relay_seed_authorized(self, *_a, **_k):
        raise _Checkpoint

    def _relay_sender_gateway_ok(self, *_a, **_k):
        raise _Checkpoint

    def _voice_channel_gateway_ok(self, *_a, **_k):
        raise _Checkpoint

    def _device_sockets(self, *_a, **_k):
        raise _Checkpoint

    async def _send_to_identity(self, *_a, **_k):
        raise _Checkpoint

    async def _handle_invite_accept_post(self, body: bytes) -> tuple[str, str]:
        status, resp = await self._guarded(super()._handle_invite_accept_post(body),
                                           ("400 Bad Request", '{"error":"invalid JSON"}'))
        if status.startswith("503"):  # "no store": the request passed every stateless check
            try:
                iid = str(json.loads(body).get("invitation_id") or "")
            except Exception:
                iid = ""
            if iid and _invite_hash(iid) in self._invite_hashes:
                return _INVITE_BUSY  # our own friend request: the acceptor retries
            return "400 Bad Request", '{"error":"no matching pending invite"}'
        return status, resp

    # ── WebSocket ──────────────────────────────────────────────────────────

    async def locked_ws_client(self, websocket) -> None:
        """The WebSocket entry point while locked.

        Same greeting, heartbeat and sign-in challenge as ``handle_client``.
        A socket that proves its key cannot be registered without the
        database: it is closed the way a full gateway closes one.
        """
        _max = int(os.environ.get("PROXION_MAX_CLIENTS", "200"))
        if len(self.clients) >= _max * 2:
            await self._close(websocket, 1013, "Server at capacity")
            return
        _peer = getattr(websocket, "remote_address", None)
        ip = _peer[0] if isinstance(_peer, (tuple, list)) and _peer else ""
        if ip:
            n = self._ip_connection_counts.get(ip, 0) + 1
            if n > int(os.environ.get("PROXION_MAX_CONNECTIONS_PER_IP", "8")):
                await self._close(websocket, 1008, "ip_connection_limit")
                return
            self._ip_connection_counts[ip] = n
        self.clients.add(websocket)
        timeout_s = int(os.environ.get("PROXION_AUTH_TIMEOUT_SECONDS", "30"))

        async def _auth_timeout():
            await asyncio.sleep(timeout_s)
            await self._close(websocket, 1008, "auth_timeout")
        timer = asyncio.create_task(_auth_timeout())
        try:
            try:
                await websocket.send(json.dumps({
                    "type": "config", "first_run": True,
                    "pod_connected": bool(self._pod_url),
                    "pod_url": self._pod_url or "", "pod_webid": self._pod_webid or "",
                }))
            except Exception:
                pass
            try:
                async for message in websocket:
                    try:
                        data = json.loads(message)
                        if isinstance(data, dict):
                            await self.process_command(websocket, data)
                    except Exception:
                        pass
            except Exception:
                pass
        finally:
            timer.cancel()
            self.clients.discard(websocket)
            if ip:
                self._ip_connection_counts[ip] = max(0, self._ip_connection_counts.get(ip, 1) - 1)
            for d in (self._pending_auth, self._rate_counters, self._rate_auth_counters,
                      self._auth_fail_counts, self._display_names):
                d.pop(websocket, None)
            self._auth_verified.discard(websocket)

    @staticmethod
    async def _close(websocket, code: int, reason: str) -> None:
        try:
            await websocket.close(code, reason)
        except Exception:
            pass

    async def process_command(self, websocket, data: dict):
        from .command_validation import AUTH_RATE_COMMANDS, contact_request_correlation
        cmd = data.get("cmd", "")
        if not cmd or not isinstance(cmd, str):
            return
        contact = contact_request_correlation(cmd, data)
        mid = data.get("message_id")
        mid = {"message_id": mid} if isinstance(mid, str) and mid else {}
        if cmd not in ("ping", "pong") and not self._check_ws_rate_limit(websocket):
            await websocket.send(json.dumps({
                **contact, "type": "error", "code": "E_RATE", "message": "rate_limited", "cmd": cmd,
                "retry_after": self._rate_retry_after(self._rate_counters, websocket), **mid}))
            return
        if cmd in AUTH_RATE_COMMANDS and not self._check_auth_rate_limit(websocket):
            await websocket.send(json.dumps({**contact, "type": "error", "code": "E_RATE",
                                             "message": "rate_limited"}))
            return
        if cmd == "ping":
            await websocket.send(json.dumps({**contact, "type": "pong"}))
            return
        if cmd == "register":
            await self._handle_register(websocket, data)
            return
        if cmd == "auth_response":
            await self._handle_auth_response(websocket, data)
            return
        if cmd in ("pong", "disconnect_pod", "pair_submit", "pair_cancel"):
            return
        await websocket.send(json.dumps({**contact, "type": "error", "message": "Not registered"}))

    async def _handle_register(self, websocket, data: dict) -> None:
        if self._auth_enforced_by_config() and websocket not in self._auth_verified:
            await super()._handle_register(websocket, data)  # issues the challenge
            return
        await self._close(websocket, 1013, "Server at capacity")


# ── the listener ───────────────────────────────────────────────────────────


class LockedFrontend:
    """The locked gateway's HTTP(S) and WebSocket listeners."""

    def __init__(self, face: LockedGatewayFace, *, host: str, http_port: int,
                 ws_port: Optional[int] = None, ssl_context=None, web_dir: Optional[str] = None):
        self.face = face
        self.host = host
        self.http_port = http_port
        self.ws_port = ws_port
        self.ssl_context = ssl_context
        self.web_dir = web_dir
        self._http = None
        self._ws = None
        self._writers: set = set()

    async def start(self) -> None:
        handle = self.face._make_http_handler(self.web_dir, self.http_port)

        async def tracked(reader, writer):
            self._writers.add(writer)
            try:
                await handle(reader, writer)
            finally:
                self._writers.discard(writer)

        self._http = await asyncio.start_server(tracked, self.host, self.http_port, ssl=self.ssl_context)
        if self.http_port == 0 and self._http.sockets:
            self.http_port = self._http.sockets[0].getsockname()[1]
            self.face.config.http_port = self.http_port
        if self.ws_port is not None:
            import websockets
            from ._gateway_files import WS_MAX_FRAME_BYTES
            try:
                self._ws = await websockets.serve(
                    self.face.locked_ws_client, self.host, self.ws_port,
                    ssl=self.ssl_context, ping_interval=60, ping_timeout=20,
                    max_size=WS_MAX_FRAME_BYTES, origins=self.face._allowed_ws_origins())
            except OSError:
                _log.warning("locked WebSocket listener could not bind its port")
                self._ws = None
            else:
                if self.ws_port == 0 and self._ws.sockets:
                    self.ws_port = list(self._ws.sockets)[0].getsockname()[1]

    async def stop(self) -> None:
        servers = [s for s in (self._http, self._ws) if s is not None]
        self._http = self._ws = None
        for s in servers:
            s.close()
        for w in list(self._writers):
            try:
                w.close()
            except Exception:
                pass
        for s in servers:
            try:
                await asyncio.wait_for(s.wait_closed(), 5)
            except (asyncio.TimeoutError, Exception):
                pass


__all__ = [
    "SNAPSHOT_FILE", "snapshot_path", "snapshot_wanted", "build_snapshot", "read_snapshot",
    "SnapshotKeeper", "LockedGatewayFace", "LockedFrontend",
]
