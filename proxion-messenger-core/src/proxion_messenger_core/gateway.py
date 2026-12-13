from .network import async_validate_url
import asyncio
import base64
import hashlib
import json
import logging
import os
import secrets
import time
import httpx
import inspect
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Optional, Any, Callable, Awaitable

from .persist import AgentState
from .federation import RelationshipCertificate
from .solid_client import SolidClient
from .room import RoomMembership
from .readstate import ReadState
from .inbox import InboxEntry, poll_inbox
from .didkey import pub_key_to_did
from ._gateway_voice import VoiceHandlerMixin
from ._gateway_files import FileTransferMixin, WS_MAX_FRAME_BYTES
from ._gateway_mailbox import MailboxMixin, relay_node_enabled, relay_fallback_url
from ._gateway_pod import PodSyncMixin, extract_mentions
from ._gateway_rooms import RoomHandlerMixin, _MAX_DISAPPEAR_MS
from ._gateway_http import HttpEndpointsMixin
from ._gateway_dm import DmHandlerMixin
from ._gateway_native_media import NativeMediaMixin
from ._gateway_native_edits import NativeEditGatewayMixin
from ._gateway_native_refs import NativeReferenceGatewayMixin
from ._gateway_native_chunks import NativeChunkGatewayMixin
from ._gateway_stream_sink import StreamSinkGatewayMixin
from ._gateway_auth import AuthHandlerMixin
from ._gateway_misc import MiscHandlerMixin
from ._gateway_podbridge import PodBridgeMixin
from ._gateway_owner import OwnerMixin
from .linkpreview import is_safe_url
from .relay import _validate_relay_target as _is_safe_gateway_url
from .command_validation import (contact_request_correlation, validate_command_payload, SchemaError, AUTH_RATE_COMMANDS, HEAVY_COMMANDS,
                                 SNAPSHOT_READ_COMMANDS)
from .security_policy import get_policy

logger = logging.getLogger(__name__)


def _read_version_txt() -> str:
    """The release version from version.txt: the PyInstaller bundle root in a
    native build (build_sidecar adds it there), the repo root in a checkout."""
    import pathlib as _pl
    import sys as _sys
    here = _pl.Path(__file__).resolve().parent
    candidates = []
    meipass = getattr(_sys, "_MEIPASS", None)
    if meipass:
        candidates.append(_pl.Path(meipass) / "version.txt")
    candidates += [here.parents[2] / "version.txt", here.parents[1] / "version.txt",
                   here / "version.txt"]
    for p in candidates:
        try:
            if p.is_file():
                v = p.read_text().strip()
                if v:
                    return v
        except OSError:
            continue
    return "0.1.0"
# Suppress noisy "opening handshake failed" logs from zero-byte TCP probes
# (browser health checks, OS port scans) that are harmless but clutter the terminal.
logging.getLogger("websockets.server").setLevel(logging.CRITICAL)

@dataclass
class GatewayConfig:
    host: str = field(default_factory=lambda: os.environ.get("PROXION_HOST", "0.0.0.0"))
    port: int = field(default_factory=lambda: int(os.environ.get("PROXION_WS_PORT") or os.environ.get("PROXION_PORT", "7474")))
    poll_interval: float = 3.0
    push: bool = False
    turn_url: Optional[str] = field(default_factory=lambda: os.environ.get("TURN_URL"))
    turn_secret: Optional[str] = field(default_factory=lambda: os.environ.get("TURN_SECRET"))
    http_port: Optional[int] = None   # if set, serve web UI on this port
    web_dir: Optional[str] = None     # path to the web/ directory
    db_path: Optional[str] = None     # if set, persist rooms/messages/names here
    ssl_certfile: Optional[str] = field(default_factory=lambda: os.environ.get("PROXION_SSL_CERT"))
    ssl_keyfile:  Optional[str] = field(default_factory=lambda: os.environ.get("PROXION_SSL_KEY"))
    public_url:   Optional[str] = field(default_factory=lambda: os.environ.get("PROXION_PUBLIC_URL"))
    # Solid Pod credentials (optional — enables pod-backed federation)
    css_url:         Optional[str] = field(default_factory=lambda: os.environ.get("PROXION_CSS_URL"))
    css_email:       Optional[str] = field(default_factory=lambda: os.environ.get("PROXION_CSS_EMAIL"))
    css_password:    Optional[str] = field(default_factory=lambda: os.environ.get("PROXION_CSS_PASSWORD"))
    # Default CSS server shown in the onboarding "create your pod" step
    css_default_url: Optional[str] = field(default_factory=lambda: os.environ.get("PROXION_CSS_DEFAULT_URL"))
    # Override the HTTP base URL advertised to federation peers (required behind a reverse proxy)
    http_public_url: Optional[str] = field(default_factory=lambda: os.environ.get("PROXION_HTTP_PUBLIC_URL"))
    # Set automatically by run_gateway.py when UPnP succeeds
    upnp_mapped: bool = field(default_factory=lambda: os.environ.get("PROXION_UPNP_MAPPED") == "1")


def invite_decline_signing_input(invitation_id: str, from_did: str, ts: str) -> bytes:
    """Bytes the declining gateway signs for POST /invite/decline."""
    return f"proxion-invite-decline|{invitation_id}|{from_did}|{ts}".encode()


def invite_withdraw_signing_input(invitation_id: str, from_did: str, ts: str) -> bytes:
    """Bytes the requesting gateway signs for POST /invite/withdraw."""
    return f"proxion-invite-withdraw|{invitation_id}|{from_did}|{ts}".encode()


# content_type of a queued friend-request decline: it is retried to the peer's
# /invite/decline (re-signed each time), not to /relay.
INVITE_DECLINE_RELAY = "invite_decline"
# A withdrawn friend request, retried to the peer's /invite/withdraw the same way.
INVITE_WITHDRAW_RELAY = "invite_withdraw"
# A friend request whose target gateway was down: the signed invite is retried
# to the peer's /invite until it is delivered, withdrawn or expires.
FRIEND_REQUEST_RELAY = "friend_request"


def invite_issuer_did(invite: dict) -> str:
    """The did of a stored invite's issuer ('' when it cannot be told)."""
    issuer = invite.get("issuer") if isinstance(invite, dict) else None
    if not isinstance(issuer, dict):
        return ""
    if issuer.get("did"):
        return str(issuer["did"])
    try:
        from .didkey import pub_key_to_did
        return pub_key_to_did(bytes.fromhex(issuer.get("public_key", "")))
    except Exception:
        return ""


class ProxionGateway(StreamSinkGatewayMixin, NativeReferenceGatewayMixin, NativeEditGatewayMixin, NativeChunkGatewayMixin, NativeMediaMixin, VoiceHandlerMixin, FileTransferMixin, MailboxMixin, PodSyncMixin, RoomHandlerMixin, DmHandlerMixin, AuthHandlerMixin, MiscHandlerMixin, PodBridgeMixin, OwnerMixin, HttpEndpointsMixin):
    def __init__(
        self,
        agent: AgentState,
        dm_clients: Any,
        room_memberships: Any,
        config: GatewayConfig = GatewayConfig(),
        read_state: Optional[ReadState] = None,
    ):
        self.agent = agent
        # Support both old list-of-tuples and new dict-by-id signatures. dm_clients holds
        # only RELATIONSHIP pod clients, keyed by cert_id, value (cert, pod_client).
        if isinstance(dm_clients, list):
            self.dm_clients = {c.certificate_id: (c, cl) for c, cl in dm_clients}
        else:
            self.dm_clients = dm_clients
        # OUR OWN pod client(s), keyed by our pod webid, value (creds, client). Split out
        # of dm_clients (R90 A) so a key means one thing: a webid here can never be
        # mistaken for a cert_id, and iterations over dm_clients see only relationships.
        self.own_pod_clients: dict = {}

        if isinstance(room_memberships, list):
            # Try to use room_id or id if it's a dict-like or membership
            self.room_memberships = {}
            for m, cl in room_memberships:
                rid = getattr(m, "room_id", None) or m.get("id")
                self.room_memberships[rid] = (m, cl)
        else:
            self.room_memberships = room_memberships
        self.config = config
        self.read_state = read_state or ReadState()
        self.clients = set()
        self.message_cache: deque = deque(maxlen=2000)  # bounded in-memory search cache
        self.identity_cache = {} # webid -> {"card": IdentityCard, "avatar_b64": str, "expiry": timestamp}
        self._stop_event = asyncio.Event()
        # Called once run() is listening on every port (the launcher prints READY).
        self.on_listening = None
        self._http_bound = None
        
        from .blocklist import Blocklist
        from .outbox import Outbox
        import os, shutil
        # Anchor peripheral state (blocklist, outbox) to the CONFIGURED data directory,
        # the same place the SQLite store lives, so multiple gateways on one machine (and
        # the test suite) do not share them. Fall back to ~/.proxion when no db path is
        # configured. Previously these were hardcoded to ~/.proxion, which leaked block
        # state across instances.
        _db = config.db_path
        if _db and _db != ":memory:":
            _data_dir = os.path.dirname(os.path.abspath(_db)) or os.path.expanduser("~/.proxion")
        else:
            _data_dir = os.path.expanduser("~/.proxion")
        try:
            os.makedirs(_data_dir, exist_ok=True)
        except Exception:
            pass
        outbox_dir = os.path.join(_data_dir, "outbox")
        self.outbox = Outbox(outbox_dir)

        blocklist_path = os.path.join(_data_dir, "blocklist.json")
        # One-time migration from the former shared ~/.proxion location so a user's
        # existing blocks are not silently lost when a data dir is configured. Tests set
        # PROXION_SKIP_LEGACY_MIGRATION=1 so they stay hermetic and never inherit the
        # machine's blocklist.
        _legacy_bl = os.path.expanduser("~/.proxion/blocklist.json")
        if (os.environ.get("PROXION_SKIP_LEGACY_MIGRATION") != "1"
                and _legacy_bl != blocklist_path
                and os.path.exists(_legacy_bl) and not os.path.exists(blocklist_path)):
            try:
                shutil.copy2(_legacy_bl, blocklist_path)
            except Exception:
                pass
        self.blocklist = Blocklist(blocklist_path)
        self._rate_counters = {}       # websocket -> [count, window_start]  (global 30/10s)
        self._rate_auth_counters = {}  # websocket -> [count, window_start]  (auth 5/min)
        self._rate_heavy_counters = {} # websocket -> [count, window_start]  (heavy 10/min)
        self._rate_signal_counters = {} # websocket -> [count, window_start]  (call signaling)
        self._rate_file_counters = {}   # websocket -> [count, window_start]  (file chunks)
        self._rate_read_counters = {}   # websocket -> [count, window_start]  (snapshot reads)
        self._rate_lock = asyncio.Lock()
        self._ip_connection_counts: dict = {}  # remote_ip -> active connection count
        self._revoked_sessions: set = set()  # websockets awaiting close after revocation
        # Stable per-instance HMAC key for invite code hashing (derived from identity key)
        self._derive_invite_hmac_key()

        # Lightweight stash for invites and notifications, kept in the data dir
        # next to the database so separate gateways never share invite codes.
        from pathlib import Path
        stash_dir = Path(_data_dir) / "stash"
        _legacy_stash = Path(os.path.expanduser("~/.proxion/stash"))
        if (os.environ.get("PROXION_SKIP_LEGACY_MIGRATION") != "1"
                and _legacy_stash.resolve() != stash_dir.resolve()
                and _legacy_stash.is_dir() and not stash_dir.exists()):
            try:
                shutil.copytree(_legacy_stash, stash_dir)
            except Exception:
                pass
        stash_dir.mkdir(parents=True, exist_ok=True)
        from .stash import SimpleStash
        self.stash = SimpleStash(stash_dir)

        # Voice session tracking for direct WS relay
        self._voice_sessions = {}   # session_id -> {"caller_ws": ws, "callee_ws": ws|None}
        self._voice_channels: dict = {}  # channel_id -> {"members": {webid: websocket}}
        self._webhook_fire_ts: deque = deque()
        self._webhook_breakers: dict = {}  # webhook_id -> {"failures": int, "opened_at": float|None}
        self._checksum_mismatch: bool = False  # R9: set by checksum loop, cleared by ack_checksum_mismatch
        self._checksum_mismatch_tables: list = []  # R9: tables with mismatches
        self._client_webids = {}    # websocket -> identity str (did:key or pod webid)
        # Multi-device: websocket -> the device_did this session physically is,
        # when it authenticated as a delegated device (account_did lives in
        # _client_webids). Absent for primary/single-device sessions.
        self._session_device_did: dict = {}
        # R73: websocket -> the connection's auth-proven signing did:key, retained
        # even after a pod webid register supersedes it as the display identity, so
        # rehost can verify a descriptor signed by that did (not just the webid).
        self._session_signing_did: dict = {}
        # Multi-device pairing relay: pairing_code -> pairing session dict. A
        # primary starts a session; a new device submits its device_did against
        # the code; the primary signs+relays a delegation cert back. Short TTL,
        # single-use. See _gateway_misc pairing handlers.
        self._pairing_sessions: dict = {}
        self._webid_sockets: dict = {}  # identity str -> set of websockets
        self._session_meta: dict = {}   # websocket -> {session_id, connected_at, ip_addr}
        self._did_pod_webids = {}   # did:key -> pod webid (set via link_pod)
        self._system_ws = set()      # stubs for internal operations (scheduler, etc)

        # Presence tracking
        self._user_presence = {}    # webid -> {"status": "online"|"offline"|"away"|"busy", "status_message": str, "updated_at": iso_timestamp, "last_active_at": iso_timestamp}

        # Cross-gateway relay: maps peer webid -> their gateway HTTP base URL
        self._peer_gateway_urls: dict = {}
        self._relay_queue: dict[str, list[dict]] = {}
        # Per-device fanout envelopes held for OFFLINE devices until they
        # re-register (mirrors _relay_queue). Keyed (to_webid, to_device_id).
        # Without this, a fanout DM to an offline device was silently lost —
        # fanout has no server-side history to recover from.
        self._relay_rate_limiter: dict[str, deque] = {}
        self._seen_relay_ids: deque = deque(maxlen=1000)  # LRU dedup for relay posts (R9)
        self._seen_relay_nonces: deque = deque(maxlen=1000)  # auto-evicting nonce dedup
        self._revoked_dids: set = set()                   # cert-revoked peer DIDs (R12)

        # R17.2: short invite token (/i/<8-hex> → /invite?from=<address>)
        import secrets as _sec
        self._short_invite_token: str = _sec.token_hex(8)  # 16 hex chars
        
        # Connected pod URL and webid (for gateway discovery endpoint)
        self._pod_url: Optional[str] = None
        self._pod_webid: Optional[str] = None
        # R78 (L2): per-inbox seen notification set + per-WebID last-push time for the
        # outbound inbox poll (closed-app push behind NAT).
        self._inbox_seen: dict = {}
        self._last_inbox_push: dict = {}
        self._pod_available: bool = False

        # Local (pod-free) rooms
        self._local_rooms = {}      # room_id -> {"name": str, "code": str, "members": set, "invite_url": str, ...}
        self._room_codes = {}       # code -> room_id
        self._display_names = {}    # websocket -> display_name (session cache)
        self._pending_ownership_transfers = {}  # room_id -> {"from_ws": ws, "to_ws": ws, "to_did": str}
        self._pending_auth: dict = {}      # websocket -> {did, webid, display_name, nonce, expires_at}
        self._auth_verified: set = set()   # websockets that have passed DID challenge
        self._auth_fail_counts: dict = {}  # (id(ws), ip) -> {count, first_at}
        # R97: while a public tunnel is active the gateway is reachable from the
        # internet, so auth MUST be enforced even on a loopback bind (cloudflared
        # forwards from localhost). start_tunnel sets this; stop_tunnel restores it.
        self._force_auth: bool = False
        self._tunnel = None
        self._tunnel_prev_public_url = None
        self._tunnel_prev_force_auth = False
        # Account DIDs that own this gateway (see _is_owner_account), loaded
        # from the store below and kept there. A session that proves one of
        # them is the owner, so the owner's linked devices keep owner rights
        # over a tunnel and across restarts (_gateway_owner.py).
        self._owner_account_dids: set = set()
        # Sockets whose registered identity was proven by the auth challenge.
        self._proven_sockets: set = set()
        # The one-time claim code of a public gateway with no owner yet.
        self._owner_claim = None
        self._owner_claim_fails: dict = {}
        # Serializes tunnel start/stop so the two transitions are mutually
        # exclusive: concurrent starts cannot both spawn cloudflared, and a stop
        # cannot interleave a start's auth-force / public_url mutations (F3).
        self._tunnel_lock = asyncio.Lock()

        # Disappearing messages: room_id -> ms (0 = disabled) — must init before _hydrate_from_store
        self._room_disappear_timers: dict = {}
        self._dm_disappear_timers: dict = {}  # cert_id -> ms
        # thread id -> ISO time the timer was turned on (older messages stay)
        self._disappear_since: dict = {}

        # Dirty read positions for pod flush (flushed every 30s by _read_position_flush_loop)
        self._dirty_read_positions: dict = {}  # (webid, channel_id) -> ts

        # Uptime tracking for /health endpoint
        self._start_time: float = time.time()

        # Local LAN IP — detected once at startup for connectivity guidance
        try:
            import socket as _sock
            _s = _sock.socket(_sock.AF_INET, _sock.SOCK_DGRAM)
            _s.connect(("8.8.8.8", 80))
            self._local_ip: str = _s.getsockname()[0]
            _s.close()
        except Exception:
            self._local_ip = "127.0.0.1"

        # Prometheus-style counters (R13.4)
        self._metrics: dict = {
            "messages_total": 0,
            "relay_posts_total": 0,
            "relay_posts_rejected_total": 0,
            "pod_writes_total": 0,
            "pod_write_errors_total": 0,
            "ws_connections_current": 0,
            "ws_connections_total": 0,
            "identity_cache_evictions_total": 0,
            # MVP runtime counters (Round 21)
            "dm_decrypt_errors_total": 0,
            "session_recovery_attempts_total": 0,
            "catchup_batches_total": 0,
            "delivery_state_regressions_total": 0,
            # WG overlay counters (Round 22)
            "wg_peers_total": 0,
            "wg_peers_direct": 0,
            "wg_peers_relay": 0,
            "relay_fallback_total": 0,
            "relay_to_direct_recovery_total": 0,
            # Hole punch counters (Round 23)
            "hole_punch_attempts_total": 0,
            "hole_punch_succeeded_total": 0,
            "hole_punch_failed_total": 0,
        }

        # Per-identity connection count for aggregated presence (R13.13)
        self._presence_by_identity: dict = {}  # webid -> set of ws

        # Semaphore bounding concurrent fire-and-forget pod sync tasks
        self._pod_sync_sem: asyncio.Semaphore = asyncio.Semaphore(8)

        # Per-user read receipt preferences
        self._client_receipts_prefs: dict = {}  # webid → bool

        # Link previews toggle (default off)
        self._link_previews_enabled: bool = os.environ.get("PROXION_LINK_PREVIEWS", "0") == "1"

        # Persistent store (SQLite) — optional
        self._store = None
        if config.db_path:
            from .local_store import LocalStore
            self._store = LocalStore(
                config.db_path,
                db_wrap_key=(
                    self.agent.db_wrap_key()
                    if getattr(self, "agent", None) and getattr(self.agent, "identity_key", None)
                    else None
                ),
            )
            self._hydrate_from_store()
            self._peer_gateway_urls.update(self._store.get_all_peer_gateways())
            self._load_owner_dids()

        # VAPID keypair for WebPush (R18)
        import os as _os_vapid
        self._vapid_private_pem: str = _os_vapid.environ.get("PROXION_VAPID_PRIVATE_KEY", "")
        self._vapid_public_b64: str = _os_vapid.environ.get("PROXION_VAPID_PUBLIC_KEY", "")
        self._vapid_subject: str = _os_vapid.environ.get("PROXION_VAPID_SUBJECT", "")
        if not self._vapid_private_pem:
            try:
                from .webpush import generate_vapid_keypair
                self._vapid_private_pem, self._vapid_public_b64 = generate_vapid_keypair()
                logger.debug("Generated ephemeral VAPID keypair (set PROXION_VAPID_* env vars to persist)")
            except Exception as _ve:
                logger.debug("VAPID keypair generation skipped: %s", _ve)

        # Derive a stable X25519 keypair for sealed relay (derived from Ed25519 identity key)
        self._own_x25519_priv: Optional[bytes] = None
        self._own_x25519_pub_b64: str = ""
        self._derive_seal_keypair()

    def _derive_invite_hmac_key(self) -> None:
        import hashlib as _hl
        try:
            _pub = self.agent.identity_pub_bytes
            if isinstance(_pub, bytes):
                self._invite_hmac_key: bytes = _hl.blake2b(_pub, digest_size=32).digest()
            else:
                self._invite_hmac_key = secrets.token_bytes(32)
        except Exception:
            self._invite_hmac_key = secrets.token_bytes(32)

    def _derive_seal_keypair(self) -> None:
        agent = self.agent
        try:
            from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey as _X25519Priv
            from cryptography.hazmat.primitives.kdf.hkdf import HKDF as _HKDF_gw
            from cryptography.hazmat.primitives.hashes import SHA256 as _SHA256_gw
            from cryptography.hazmat.primitives.serialization import Encoding as _Enc, PrivateFormat as _PF, NoEncryption as _NE
            import base64 as _b64_gw
            _raw_ed_priv = agent.identity_key.private_bytes(_Enc.Raw, _PF.Raw, _NE())
            _x25519_priv_bytes = _HKDF_gw(_SHA256_gw(), 32, salt=b"proxion-gw-x25519-v1", info=b"").derive(_raw_ed_priv)
            self._own_x25519_priv = _x25519_priv_bytes
            _x_priv = _X25519Priv.from_private_bytes(_x25519_priv_bytes)
            _x_pub_bytes = _x_priv.public_key().public_bytes_raw()
            self._own_x25519_pub_b64 = _b64_gw.urlsafe_b64encode(_x_pub_bytes).rstrip(b"=").decode()
            if self._store:
                _gw_did_x = pub_key_to_did(agent.identity_pub_bytes)
                self._store.save_gateway_seal_key(_gw_did_x, self._own_x25519_pub_b64)
                self._store.migrate_seal_keys_out_of_x25519_pubs(_gw_did_x, self._own_x25519_pub_b64)
        except Exception as _xe:
            logger.debug("X25519 keypair derivation failed: %s", _xe)

    def _identity_replaced(self) -> None:
        """Re-derive everything computed from the identity key after /restore
        swaps self.agent, so the running gateway signs, seals and unseals as the
        restored identity without a restart."""
        self._own_gateway_did_cache = None
        self._derive_invite_hmac_key()
        self._derive_seal_keypair()

    def _make_turn_creds(self, identity: str) -> Optional[dict]:
        """Return coturn-compatible time-limited TURN credentials, or None if not configured."""
        secret = self.config.turn_secret
        url = self.config.turn_url
        if not secret or not url:
            return None
        ttl = 3600  # 1 hour
        expiry = int(time.time()) + ttl
        username = f"{expiry}:{identity}"
        import hmac
        mac = hmac.new(secret.encode(), username.encode(), hashlib.sha1)
        password = base64.b64encode(mac.digest()).decode()
        return {"urls": [url], "username": username, "credential": password}

    def _hydrate_from_store(self, only_new: bool = False) -> None:
        """Re-populate _local_rooms and _room_codes from the persistent store on startup.

        With *only_new* (after an /import), add just the rooms not loaded yet."""
        for room in self._store.get_all_rooms():
            if only_new and room["room_id"] in self._local_rooms:
                continue
            self._local_rooms[room["room_id"]] = {
                "name": room["name"],
                "code": room["code"],
                "invite_url": room.get("invite_url", ""),
                "history_mode": room["history_mode"],
                "e2e": bool(room.get("e2e")),
                "creator_webid": room.get("creator_webid", ""),
                "topic": room.get("topic", "") or "",
                "members": set(),   # repopulated as clients reconnect
                "messages": [],     # served from DB on demand
            }
            if room["code"]:
                self._room_codes[room["code"]] = room["room_id"]
            # Back-fill room_members for rooms that predate the membership table.
            # Not for a mirror of a room hosted elsewhere (the creator is a
            # federated member there), nor for a room whose owner already left
            # (hosted on for members on other gateways only).
            creator = room.get("creator_webid", "")
            if creator and not self._store.get_room_members(room["room_id"]) \
                    and not self._store.get_federated_room_members(room["room_id"]):
                self._store.add_room_member(room["room_id"], creator)
        logger.info(f"Hydrated {len(self._local_rooms)} local rooms from store")
        # R11.2.3: restore per-room disappear timers from SQLite
        for room in self._store.get_all_rooms():
            ms = room.get("disappear_after_ms", 0)
            if ms and not (only_new and room["room_id"] in self._room_disappear_timers):
                # Heal a pre-existing poisoned row so an over-large persisted ms
                # cannot overflow the expiry sweep after a restart.
                self._room_disappear_timers[room["room_id"]] = min(int(ms), _MAX_DISAPPEAR_MS)
        # Restore per-DM disappear timers (dedicated dm_disappear_timers table)
        # so DM disappearing messages survive a gateway restart. The prior
        # UPDATE-rooms persistence was a no-op for DM ids, so this never worked.
        try:
            for _tid, _dms in self._store.get_all_dm_disappear_timers().items():
                if _dms and not (only_new and _tid in self._dm_disappear_timers):
                    self._dm_disappear_timers[_tid] = min(int(_dms), _MAX_DISAPPEAR_MS)
        except Exception:
            logger.debug("DM disappear-timer restore skipped", exc_info=True)
        try:
            self._disappear_since.update(self._store.get_all_disappear_since())
            # A timer turned on before start times were recorded starts now, so
            # it never reaches back over messages sent before it existed.
            _now_iso = datetime.now(timezone.utc).isoformat()
            for _tid, _ms in [*self._room_disappear_timers.items(), *self._dm_disappear_timers.items()]:
                if _ms and _tid not in self._disappear_since:
                    self._disappear_since[_tid] = _now_iso
                    self._store.set_disappear_since(_tid, _now_iso)
        except Exception:
            logger.debug("disappear-since restore skipped", exc_info=True)
        # R12: load revoked DIDs into fast in-memory set
        if self._store:
            self._revoked_dids = self._store.get_revoked_dids()

    def _strip_thread_prefix(self, thread_id: str) -> str:
        """Strip 'room:' or 'dm:' prefix added by the client for pin/unpin lookups."""
        if thread_id.startswith("room:"):
            return thread_id[5:]
        if thread_id.startswith("dm:"):
            return thread_id[3:]
        return thread_id

    def _name_for(self, websocket, webid: str) -> str:
        """Resolve a display name for a websocket/webid, with a unique fallback."""
        name = self._display_names.get(websocket)
        if not name and webid and self._store:
            name = self._store.get_display_name(webid)
        if not name and webid:
            # Use last 6 chars — unique for did:key, readable for URLs
            name = "…" + webid[-6:]
        return name or "?"

    def _any_socket(self, identity: str):
        """Return any connected websocket for identity, or None.

        Handles both the live set[WebSocket] stored by register() and single-socket
        values that unit-test fixtures inject directly.
        """
        val = self._webid_sockets.get(identity)
        if val is None:
            return None
        candidates = val if isinstance(val, set) else {val}
        for ws in candidates:
            if ws in self.clients:
                return ws
        return None

    async def _supervised(self, loop_fn) -> None:
        """Run a background loop, restarting it (with backoff) if it raises.

        run() stops the whole gateway when a main task ends with an exception,
        so an unexpected error in a housekeeping loop (one sqlite "database is
        locked") used to take the server down with it."""
        name = getattr(loop_fn, "__name__", "background loop")
        failures = 0
        while True:
            try:
                await loop_fn()
                return
            except asyncio.CancelledError:
                raise
            except Exception:
                failures += 1
                delay = min(5 * (2 ** min(failures, 6)), 300)
                logger.exception("%s crashed, restarting in %ss", name, delay)
                await asyncio.sleep(delay)

    def _own_gateway_did(self) -> str:
        """This gateway's own identity DID (the DID half of its Proxion address). Cached."""
        d = getattr(self, "_own_gateway_did_cache", None)
        if d is None:
            from .didkey import pub_key_to_did
            d = pub_key_to_did(self.agent.identity_pub_bytes)
            self._own_gateway_did_cache = d
        return d

    def _auth_enforced(self) -> bool:
        """Whether registration actually required proof of identity, mirroring the
        register handler (_gateway_auth.py). When True, ``_client_webids[ws]`` is a
        cryptographically proven identity (auth challenge and/or delegation cert),
        so a participant/owner check on it is meaningful and secure. When False
        (loopback single-user dev, PROXION_REQUIRE_AUTH=0), the registered DID is an
        unauthenticated self-claim: the check is unenforceable (an attacker could
        just claim the owner DID) AND wrongly rejects the real local user, whose
        browser registers under its own session DID (≠ the gateway/account DID).
        So auth-scoped local participant checks must be gated on this."""
        # R97: a live public tunnel forces auth regardless of bind address.
        if getattr(self, "_force_auth", False):
            return True
        # Only genuine loopback skips auth; wildcard (0.0.0.0/::) is routable → auth.
        return self._auth_enforced_by_config()

    def _relay_sender_gateway_ok(self, from_webid: str, relay_sig_did: str,
                                 require_established: bool = False,
                                 may_seed: bool = True,
                                 room_id: str = "",
                                 room_host_vouch: bool = False) -> bool:
        """TOFU continuity binding for ephemeral room/voice/file relays.

        The envelope signature only proves *some* gateway (relay_sig_did) signed the
        payload — not that ``from_webid`` legitimately lives on that gateway. Without
        binding the two, a peer gateway could sign with its OWN key while setting
        ``from_webid`` to another member's did (membership check passes → forgery).

        A member's relays must consistently arrive signed by the SAME gateway key.
        The first sighting of a (from_webid → signing-gateway-key) pair is trusted
        (trust-on-first-use, matching the R10 HTTPS-WebID key-continuity model); a
        later relay claiming the same ``from_webid`` but signed by a DIFFERENT
        gateway key is rejected. When ``from_webid`` IS the signer (DM-style actors
        whose from_webid is their own gateway did) there is nothing to bind.

        ``may_seed`` gates the first-use seed: the caller must have already verified
        the envelope signature AND confirmed ``from_webid`` is authorized for the
        relay target (a room member / DM peer) before allowing a new binding. A
        validly-signed but unauthorized POST must not create a ``relaygw:<victim>``
        row, else it permanently drops the victim's real federated traffic. The
        MATCH path (authorizing an already-established binding) never seeds and is
        unaffected by ``may_seed``.

        ``room_host_vouch`` (room relays only) also accepts traffic the host of
        *room_id* forwards for a member on a third gateway; see
        _relay_room_host_vouches.
        """
        if not self._store or not from_webid or not relay_sig_did:
            return False
        if from_webid == relay_sig_did:
            return True
        # An identity that lives on THIS gateway is never relayed in from another
        # gateway, so no peer may hold (or create) a relaygw binding for it. Without
        # this a federated member's gateway could claim the room owner, a local
        # member or our own gateway DID on first use and then act as them.
        if self._relay_identity_is_local(from_webid, room_id):
            return False
        if room_host_vouch and self._room_host_key_known(room_id):
            # A mirror of a room hosted elsewhere hears about the room from its
            # host only, so nobody else may act (or seed a binding) for it.
            return self._relay_room_host_vouches(room_id, from_webid, relay_sig_did)
        try:
            from .didkey import did_to_pub_key
            gw_pub_hex = did_to_pub_key(relay_sig_did).hex()
        except Exception:
            return False
        _key = "relaygw:" + from_webid
        try:
            _hist = self._store.get_identity_key_history(_key)
            if not _hist:
                # Empty slot. A privileged op (moderation/emoji) must NOT be
                # authorized by a first-use TOFU seed: a room's owner is never
                # legitimately first-seen via an inbound privileged relay on the
                # gateway where they are local, so the first (attacker) POST would
                # otherwise grab the owner's binding and impersonate them. Require an
                # ALREADY-established binding (seeded by the owner's prior normal
                # traffic) for privileged ops; keep TOFU for ordinary relays.
                if require_established:
                    return False
                # Only seed when the caller has authorized this from_webid for the
                # relay target (verified signature + membership/relationship).
                if not may_seed:
                    return False
                self._store.record_identity_key_seen(_key, gw_pub_hex, trusted=True)
                return True
            if any(h.get("pubkey_hex") == gw_pub_hex for h in _hist):
                return True
        except Exception:
            return False
        return False

    def _room_host_key_known(self, room_id: str) -> bool:
        """Whether *room_id* is a mirror whose host key was recorded on join."""
        if (not room_id or not self._store or room_id not in self._local_rooms
                or self._room_is_hosted_here(room_id)):
            return False
        try:
            return bool(self._store.get_identity_key_history("roomhost:" + room_id))
        except Exception:
            return False

    def _relay_room_host_vouches(self, room_id: str, member_did: str, signer_did: str) -> bool:
        """Whether the host of the room *room_id* (hosted elsewhere, mirrored
        here) signed a relay for *member_did*, a member the host told us about.

        The host passes each member's room traffic on to every other member
        gateway (hub fan-out), so a member on a third gateway arrives signed by
        the host, which already checked that member's own gateway binding. The
        host key is the one recorded for this room when we joined it. Scoped to
        the one room: no relaygw binding is created, so the host cannot speak
        for anyone in a room it does not host.
        """
        if not room_id or not member_did or not signer_did or not self._store:
            return False
        room = self._local_rooms.get(room_id)
        if not room:
            return False
        try:
            from .didkey import did_to_pub_key
            signer_hex = did_to_pub_key(signer_did).hex()
            hist = self._store.get_identity_key_history("roomhost:" + room_id)
        except Exception:
            return False
        if not any(h.get("pubkey_hex") == signer_hex for h in hist):
            return False
        return any(m.get("member_did") == member_did
                   for m in self._store.get_federated_room_members(room_id))

    def _relay_identity_is_local(self, did: str, room_id: str = "") -> bool:
        """Whether *did* is an identity that lives on this gateway.

        Local means: our own gateway DID, an identity with a live session here, or
        (for *room_id*) the room creator or a stored room member. A federated
        member of *room_id* is never local: their relays legitimately arrive from
        their home gateway even if they also once connected here to join.
        """
        if not did:
            return False
        if did == self._own_gateway_did():
            return True
        if room_id and self._store:
            try:
                if any(m.get("member_did") == did
                       for m in self._store.get_federated_room_members(room_id)):
                    return False
            except Exception:
                pass
        if did in self._webid_sockets or did in set(self._client_webids.values()):
            return True
        if did in set(self._session_signing_did.values()):
            return True
        room = self._local_rooms.get(room_id) if room_id else None
        if room is not None:
            if did == room.get("creator_webid"):
                return True
            if self._store and did in set(self._store.get_room_members(room_id)):
                return True
        return False

    def _relay_signer_is_member_gateway(self, room_id: str, member_did: str,
                                        signer_did: str) -> bool:
        """Whether *member_did* is a federated member of *room_id* whose recorded
        home gateway is the one that signed the relay. When we know the signer's
        URL it must match the recorded gateway_url; when we do not, the recorded
        federated membership alone is the authorization (first-use)."""
        if not room_id or room_id not in self._local_rooms or not self._store:
            return False
        rows = [m for m in self._store.get_federated_room_members(room_id)
                if m.get("member_did") == member_did]
        if not rows:
            return False
        known = self._resolve_peer_gateway(signer_did) if signer_did else None
        if not known:
            return True

        def _norm(u: str) -> str:
            return (u or "").replace("wss://", "https://").replace("ws://", "http://").rstrip("/")
        return any(_norm(r.get("gateway_url", "")) == _norm(known) for r in rows)

    def _relay_from_is_room_member(self, room_id: str, from_webid: str) -> bool:
        """Whether *from_webid* is a known member (local or federated) of the local
        room *room_id*.

        Mirrors the membership check the room relay handlers use to authorize
        delivery; here it gates the first-use relaygw seed so a stranger cannot
        poison a binding for a room they are not part of.
        """
        if not room_id or not self._store or room_id not in self._local_rooms:
            return False
        _known = set(self._store.get_room_members(room_id))
        _known |= {m.get("member_did") for m in self._store.get_federated_room_members(room_id)
                   if not m.get("departed")}
        _known.discard("")
        return from_webid in _known

    def _relay_seed_authorized(self, data: dict, content_type: str, from_webid: str) -> bool:
        """Whether *from_webid* is authorized for the relay target it names, and may
        therefore SEED a first-use relaygw binding.

        Mirrors each relay handler's own membership/relationship authz so a
        validly-signed but UNAUTHORIZED POST cannot poison a victim's binding.
        ``from_webid`` must be a well-formed did:key. Room/voice relays require
        membership of the named room; file relays require an existing relationship.
        """
        if not from_webid or not from_webid.startswith("did:key:") or not self._store:
            return False
        try:
            from .didkey import did_to_pub_key
            if len(did_to_pub_key(from_webid)) != 32:
                return False
        except Exception:
            return False
        # Room/voice: only a FEDERATED member may be first-seen over a relay, and
        # only from the gateway recorded for them. Local members and the owner
        # never arrive inbound, so they can never be seeded.
        _signer = data.get("relay_sig_did", "")
        if content_type.startswith("room_"):
            return self._relay_signer_is_member_gateway(
                data.get("room_id", ""), from_webid, _signer)
        if content_type.startswith("voice_channel_"):
            return self._relay_signer_is_member_gateway(
                data.get("channel_id", ""), from_webid, _signer)
        if content_type.startswith("file_"):
            return self._store.get_relationship_by_did(from_webid) is not None
        # Presence/typing are contact-scoped ephemerals: from_webid must be a peer
        # we hold a relationship with (mirrors the handlers' _authorized_relationship
        # gate), so a first-use relaygw binding may seed off a contact's own signed
        # presence even before any room/DM traffic has established one.
        if content_type in ("presence", "typing"):
            return self._store.get_relationship_by_did(from_webid) is not None
        return False

    def _voice_channel_gateway_ok(self, channel_id: str, signer_did: str) -> bool:
        """Whether ``signer_did`` may relay a peer notification for this channel.

        voice_channel_peer_joined/peer_present carry no from_webid to bind, so a
        valid signature alone would let ANY gateway inject a fake peer into a local
        user's mesh view (the client then tries to open WebRTC to an attacker-chosen
        peer/gateway). We instead require the signer to be a gateway that
        participates in the channel. Participant gateway dids are learned from the
        signed, room-membership-authorized voice_channel_join relays; the first
        gateway seen for a channel is trusted (per-channel TOFU) to bootstrap the
        joiner→host direction, where the joiner cannot know the host's did a priori.
        """
        if not channel_id or not signer_did:
            return False
        ch = getattr(self, "_voice_channels", {}).get(channel_id)
        if not ch:
            return False  # no local channel → nothing to inject into
        gws = ch.setdefault("gateway_dids", set())
        if signer_did in gws:
            return True
        if not gws:
            gws.add(signer_did)   # TOFU: first participant gateway for this channel
            return True
        return False

    def _sockets_for(self, identity: str) -> list:
        """Return all connected sockets for identity (handles set and single-socket values).

        One-gateway-per-user: a delivery addressed to THIS gateway's own identity
        (the DID peers send to — the Proxion address) is for our local user, whose
        browser registers under its OWN client DID, not the gateway DID. So when the
        identity is our own and the normal lookup yields nothing, return the connected
        client(s). Centralizes the fix that cross-gateway DMs/voice/receipts all need;
        without it those silently never reach the local browser.
        """
        val = self._webid_sockets.get(identity)
        result = []
        if val is not None:
            candidates = val if isinstance(val, set) else {val}
            result = [ws for ws in candidates if ws in self.clients]
        if not result and identity and identity == self._own_gateway_did():
            return [ws for ws in self.clients]
        return result

    def _sockets_for_exact(self, identity: str) -> list:
        """Live sockets registered as exactly *identity*, without the gateway-DID
        fallback. For deliveries addressed to a specific local account (a room
        member, the sender of a queued relay): when that account is offline the
        event must not spill onto every other session on the gateway."""
        val = self._webid_sockets.get(identity) if identity else None
        if val is None:
            return []
        candidates = val if isinstance(val, set) else {val}
        return [ws for ws in candidates if ws in self.clients]

    async def _send_to_identity(self, identity: str, payload: str, exact: bool = False):
        """Send a message to all connected sockets for an identity, skipping broken ones.
        exact=True skips the gateway-DID fallback (see _sockets_for_exact)."""
        for ws in (self._sockets_for_exact(identity) if exact else self._sockets_for(identity)):
            try:
                await ws.send(payload)
            except Exception:
                pass

    async def _notify_thread_read(self, websocket, reader: str, thread_id: str) -> None:
        """The reader opened thread_id on this socket: clear its unread badge on
        their other tabs and devices too."""
        if not reader or not thread_id:
            return
        payload = json.dumps({"type": "thread_read", "thread_id": thread_id})
        for ws in self._sockets_for_exact(reader):
            if ws is websocket:
                continue
            try:
                await ws.send(payload)
            except Exception:
                pass

    async def _fire_outgoing_webhook(self, wh: dict, event: dict):
        from .network import async_safe_post_status
        import time as _time
        wh_id = wh.get("id", "")
        wh_url = wh.get("url", "")
        if not wh_url.startswith(("http://", "https://")):
            logger.warning("Skipping webhook fire — non-HTTP URL: %s", wh_url)
            return

        # Per-webhook circuit breaker check
        _BREAKER_THRESHOLD = 10
        _BREAKER_COOLDOWN = 600  # 10 minutes
        _breaker = self._webhook_breakers.get(wh_id, {"failures": 0, "opened_at": None})
        if _breaker["opened_at"] is not None:
            _elapsed = _time.time() - _breaker["opened_at"]
            if _elapsed < _BREAKER_COOLDOWN:
                logger.debug("Webhook %s circuit open, suppressing delivery (%.0fs remaining)", wh_id, _BREAKER_COOLDOWN - _elapsed)
                return
            else:
                # Half-open: allow one attempt through
                logger.info("Webhook %s circuit half-open, allowing probe attempt", wh_id)

        _now = _time.monotonic()
        while self._webhook_fire_ts and _now - self._webhook_fire_ts[0] >= 60.0:
            self._webhook_fire_ts.popleft()
        if len(self._webhook_fire_ts) >= 30:
            logger.warning("Outgoing webhook rate limit (30/min) exceeded, dropping: %s", wh_id)
            return
        self._webhook_fire_ts.append(_now)
        import hmac as _hmac
        payload = json.dumps(event).encode()
        sig = _hmac.new(wh["token"].encode(), payload, hashlib.sha256).hexdigest()

        # Webhook payload signing v2 (Round 6)
        _wh_ts = str(int(_time.time()))
        _body_sha256 = hashlib.sha256(payload).hexdigest()
        _sig_v2_input = f"{_wh_ts}.{_body_sha256}".encode()
        _sig_v2 = _hmac.new(wh["token"].encode(), _sig_v2_input, hashlib.sha256).hexdigest()

        headers = {
            "Content-Type": "application/json",
            "X-Proxion-Signature": f"sha256={sig}",
            "X-Proxion-Hook-Id": wh_id,
            "X-Proxion-Timestamp": _wh_ts,
            "X-Proxion-Body-SHA256": _body_sha256,
            "X-Proxion-Signature-V2": f"sha256={_sig_v2}",
        }
        # Webhook delivery logging (Round 6)
        _t0 = _time.time()
        _status_code = None
        _success = False
        try:
            _status_code = await async_safe_post_status(wh_url, event, headers=headers, timeout=5)
            _success = _status_code is not None and 200 <= _status_code < 300
        except Exception as exc:
            logger.warning("Outgoing webhook %s failed: %s", wh_id, exc)
        finally:
            _latency_ms = int((_time.time() - _t0) * 1000)
            # Update circuit breaker state
            _breaker = self._webhook_breakers.get(wh_id, {"failures": 0, "opened_at": None})
            if _success:
                # Close breaker on success
                _breaker = {"failures": 0, "opened_at": None}
            else:
                _breaker["failures"] = _breaker.get("failures", 0) + 1
                if _breaker["failures"] >= _BREAKER_THRESHOLD and _breaker["opened_at"] is None:
                    _breaker["opened_at"] = _time.time()
                    logger.warning("Webhook %s circuit breaker opened after %d consecutive failures", wh_id, _breaker["failures"])
                    if self._store:
                        self._store.save_security_event(
                            "webhook_circuit_opened", "warning",
                            webid=None, ip=None,
                            details=f"webhook_id={wh_id} failures={_breaker['failures']}",
                        )
            self._webhook_breakers[wh_id] = _breaker
            if self._store:
                self._store.save_webhook_delivery_log(
                    webhook_id=wh_id,
                    thread_id=wh.get("thread_id", ""),
                    status_code=_status_code,
                    success=_success,
                    latency_ms=_latency_ms,
                )

    async def broadcast(self, event: dict):
        """Send JSON event to all connected WebSocket clients."""
        if not self.clients:
            return
        message = json.dumps(event)
        for client in list(self.clients):
            try:
                await client.send(message)
            except Exception as exc:
                logger.warning(f"Failed to send to client: {exc}")

    # Alias used by some handlers
    _broadcast = broadcast

    async def _broadcast_to_owner(self, event: dict) -> None:
        """Send event only to WebSocket sessions authenticated as the gateway owner."""
        owner_did = pub_key_to_did(self.agent.identity_pub_bytes)
        message = json.dumps(event)
        for ws, webid in list(self._client_webids.items()):
            if webid == owner_did:
                try:
                    await ws.send(message)
                except Exception as exc:
                    logger.warning(f"_broadcast_to_owner: failed: {exc}")

    async def broadcast_to_room(self, room_id: str, event: dict):
        """Send JSON event only to members of a specific room."""
        room = self._local_rooms.get(room_id)
        if not room:
            return
        message = json.dumps(event)
        for ws in list(room["members"]):
            try:
                await ws.send(message)
            except Exception as exc:
                logger.warning(f"broadcast_to_room {room_id}: failed to send: {exc}")

    async def handle_client(self, websocket):
        """Handle individual WebSocket connection."""
        _max = int(os.environ.get("PROXION_MAX_CLIENTS", "200"))
        current = len(self.clients)
        if current >= _max * 2:
            try:
                await websocket.close(1013, "Server at capacity")
            except Exception:
                pass
            return
        if current >= _max:
            logger.warning("Client count at soft limit (%d/%d)", current, _max)

        # Per-IP connection limit
        _peer = getattr(websocket, "remote_address", None)
        _remote_ip = _peer[0] if isinstance(_peer, (tuple, list)) and _peer else ""
        _max_per_ip = int(os.environ.get("PROXION_MAX_CONNECTIONS_PER_IP", "8"))
        if _remote_ip:
            _cur_ip = self._ip_connection_counts.get(_remote_ip, 0) + 1
            if _cur_ip > _max_per_ip:
                try:
                    await websocket.close(1008, "ip_connection_limit")
                except Exception:
                    pass
                return
            self._ip_connection_counts[_remote_ip] = _cur_ip

        self.clients.add(websocket)
        self._metrics["ws_connections_current"] += 1
        self._metrics["ws_connections_total"] += 1
        # Hard timeout for unauthenticated sockets
        _auth_timeout_s = int(os.environ.get("PROXION_AUTH_TIMEOUT_SECONDS", "30"))
        async def _auth_timeout_task():
            await asyncio.sleep(_auth_timeout_s)
            if websocket in self.clients and websocket not in self._client_webids:
                logger.info("Closing unauthenticated socket after %ds timeout", _auth_timeout_s)
                try:
                    await websocket.close(1008, "auth_timeout")
                except Exception:
                    pass
        _timeout_task = asyncio.create_task(_auth_timeout_task())

        # Idle session timeout
        _idle_timeout_s = int(os.environ.get("PROXION_SESSION_IDLE_TIMEOUT_S", "86400"))
        _last_activity = [time.time()]

        async def _idle_timeout_task():
            while websocket in self.clients:
                await asyncio.sleep(60)
                if websocket in self.clients and time.time() - _last_activity[0] > _idle_timeout_s:
                    logger.info("Closing idle socket after %ds", _idle_timeout_s)
                    try:
                        await websocket.close(1001, "idle_timeout")
                    except Exception:
                        pass
                    break
        _idle_task = asyncio.create_task(_idle_timeout_task())

        try:
            # Always send config on connect; client uses this to sync pod state and decide onboarding.
            try:
                await websocket.send(json.dumps({
                    "type": "config",
                    "first_run": True,
                    "pod_connected": bool(self._pod_url),
                    "pod_url": self._pod_url or "",
                    "pod_webid": self._pod_webid or "",
                }))
            except Exception:
                pass

            try:
                async for message in websocket:
                    try:
                        _last_activity[0] = time.time()
                        data = json.loads(message)
                        await self.process_command(websocket, data)
                    except json.JSONDecodeError:
                        logger.warning("Received invalid JSON from client")
                    except Exception as exc:
                        logger.error(f"Error processing command: {exc}")
            except Exception:
                pass  # connection closed or dropped — not an error
        finally:
            _timeout_task.cancel()
            try:
                await _timeout_task
            except (asyncio.CancelledError, Exception):
                pass
            _idle_task.cancel()
            try:
                await _idle_task
            except (asyncio.CancelledError, Exception):
                pass
            self.clients.discard(websocket)
            self._metrics["ws_connections_current"] = max(0, self._metrics["ws_connections_current"] - 1)
            if _remote_ip:
                self._ip_connection_counts[_remote_ip] = max(
                    0, self._ip_connection_counts.get(_remote_ip, 1) - 1
                )
            self._pending_auth.pop(websocket, None)
            self._auth_verified.discard(websocket)
            self._proven_sockets.discard(websocket)
            # Only drops the socket-keyed fallback entry (unknown source IP).
            # IP-keyed lockouts deliberately survive the disconnect — otherwise
            # reconnecting would reset the brute-force counter.
            self._auth_fail_counts.pop(websocket, None)
            webid = self._client_webids.pop(websocket, None)
            self._session_device_did.pop(websocket, None)
            self._session_signing_did.pop(websocket, None)
            # Drop any pairing session this socket was part of (primary or new device).
            for _pc in [
                _c for _c, _s in self._pairing_sessions.items()
                if _s.get("primary_ws") is websocket or _s.get("device_ws") is websocket
            ]:
                self._pairing_sessions.pop(_pc, None)
            self._session_meta.pop(websocket, None)
            self._rate_counters.pop(websocket, None)
            self._rate_auth_counters.pop(websocket, None)
            self._rate_heavy_counters.pop(websocket, None)
            self._rate_signal_counters.pop(websocket, None)
            self._rate_file_counters.pop(websocket, None)
            self._rate_read_counters.pop(websocket, None)
            self._pb_forget_socket(websocket)
            self._cleanup_stream_sinks(websocket)
            self._display_names.pop(websocket, None)
            self._revoked_sessions.discard(websocket)
            if webid:
                self._detach_socket_identity(websocket, webid)

            await self._cleanup_voice_sessions(websocket, webid or "")
            for room in self._local_rooms.values():
                room["members"].discard(websocket)

    def _detach_socket_identity(self, websocket, webid: str) -> None:
        """Drop *websocket* from *webid*'s socket and presence sets. When it was
        that identity's last connection, mark it offline and tell contacts (and
        their gateways). Used on disconnect and when a socket re-registers as a
        different identity, which otherwise left it listed under the old one."""
        sockets = self._webid_sockets.get(webid, set())
        sockets.discard(websocket)
        if not sockets:
            self._webid_sockets.pop(webid, None)
        # R13.13: multi-device presence aggregation
        _pid_set = self._presence_by_identity.get(webid, set())
        _pid_set.discard(websocket)
        if _pid_set:
            return
        self._presence_by_identity.pop(webid, None)
        # Last connection gone: tell its own sessions and contacts it is offline
        now = datetime.now(timezone.utc).isoformat()
        old_presence = self._user_presence.get(webid, {})
        self._user_presence[webid] = {
            "status": "offline",
            "status_message": old_presence.get("status_message", ""),
            "updated_at": now,
            "last_active_at": now,
        }
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        loop.create_task(self._push_presence_to_contacts(webid, {
            "type": "presence_update",
            "webid": webid,
            "status": "offline",
            "status_message": old_presence.get("status_message", ""),
            "updated_at": now,
            "last_active_at": now,
        }))
        loop.create_task(self._relay_presence_to_contacts(
            webid, "offline", old_presence.get("status_message", "")))

    def _check_ws_rate_limit(self, websocket) -> bool:
        """Return True if command is allowed; False if global rate limit exceeded.

        Global limit: 60 commands per 10-second sliding window.
        Uses in-memory counters (per-socket) — SQLite is too slow for per-command writes.
        """
        import time as _time
        now = _time.monotonic()
        entry = self._rate_counters.get(websocket)
        if entry is None:
            self._rate_counters[websocket] = [1, now]
            return True
        count, window_start = entry
        if now - window_start >= 10.0:
            self._rate_counters[websocket] = [1, now]
            return True
        if count >= 60:
            return False
        entry[0] += 1
        return True

    def _rate_retry_after(self, counters: dict, websocket, window: float = 10.0) -> int:
        """Whole seconds until the socket's current window in *counters* resets."""
        import math
        import time as _time
        entry = counters.get(websocket)
        if not entry:
            return 1
        return max(1, math.ceil(window - (_time.monotonic() - entry[1])))

    # Snapshot reads (command_validation.SNAPSHOT_READ_COMMANDS) have their own
    # budget: an account with many rooms sends a burst of them on connect and a
    # few more per room opened, which used to exhaust the general 60/10s budget
    # and leave the room and DM sidebars empty.
    _READ_RATE_LIMIT = 300

    def _check_read_rate_limit(self, websocket) -> bool:
        """Return True if a snapshot read is allowed (300 per 10s per socket)."""
        import time as _time
        now = _time.monotonic()
        entry = self._rate_read_counters.get(websocket)
        if entry is None or now - entry[1] >= 10.0:
            self._rate_read_counters[websocket] = [1, now]
            return True
        if entry[0] >= self._READ_RATE_LIMIT:
            return False
        entry[0] += 1
        return True

    # Call signaling has its own budget: one call sends a few dozen ICE
    # candidates, which used to eat the general 60/10s budget so the next call's
    # invite or hangup was refused, leaving a call that could not be ended.
    _SIGNAL_RATE_COMMANDS = frozenset({"ice_candidate", "voice_invite", "voice_answer", "voice_hangup"})
    _SIGNAL_RATE_LIMIT = 150

    def _check_signal_rate_limit(self, websocket) -> bool:
        """Return True if a call-signaling command is allowed (150 per 10s per socket)."""
        import time as _time
        now = _time.monotonic()
        entry = self._rate_signal_counters.get(websocket)
        if entry is None or now - entry[1] >= 10.0:
            self._rate_signal_counters[websocket] = [1, now]
            return True
        if entry[0] >= self._SIGNAL_RATE_LIMIT:
            return False
        entry[0] += 1
        return True

    # A max-size file is ~400 chunks, far past the general 60/10s budget, so
    # chunks get their own. The sender keeps a small window of unacked chunks,
    # so in practice the relay round trip paces it well under this.
    _FILE_CHUNK_RATE_LIMIT = 512

    def _check_file_chunk_rate_limit(self, websocket) -> bool:
        """Return True if a file_chunk is allowed (512 per 10s per socket)."""
        import time as _time
        now = _time.monotonic()
        entry = self._rate_file_counters.get(websocket)
        if entry is None or now - entry[1] >= 10.0:
            self._rate_file_counters[websocket] = [1, now]
            return True
        if entry[0] >= self._FILE_CHUNK_RATE_LIMIT:
            return False
        entry[0] += 1
        return True

    def _check_auth_rate_limit(self, websocket) -> bool:
        """Return True if auth command is allowed (5 per minute per socket)."""
        webid = self._client_webids.get(websocket, "")
        if self._store and webid:
            bucket_key = f"auth:{webid}"
            return self._store.rate_limit_check_and_increment(bucket_key, limit=5, window_seconds=60.0)
        import time as _time
        now = _time.monotonic()
        entry = self._rate_auth_counters.get(websocket)
        if entry is None:
            self._rate_auth_counters[websocket] = [1, now]
            return True
        count, window_start = entry
        if now - window_start >= 60.0:
            self._rate_auth_counters[websocket] = [1, now]
            return True
        if count >= 5:
            return False
        entry[0] += 1
        return True

    def _check_heavy_rate_limit(self, websocket) -> bool:
        """Return True if heavy command is allowed (10 per minute per socket)."""
        webid = self._client_webids.get(websocket, "")
        if self._store and webid:
            bucket_key = f"heavy:{webid}"
            return self._store.rate_limit_check_and_increment(bucket_key, limit=10, window_seconds=60.0)
        import time as _time
        now = _time.monotonic()
        entry = self._rate_heavy_counters.get(websocket)
        if entry is None:
            self._rate_heavy_counters[websocket] = [1, now]
            return True
        count, window_start = entry
        if now - window_start >= 60.0:
            self._rate_heavy_counters[websocket] = [1, now]
            return True
        if count >= 10:
            return False
        entry[0] += 1
        return True

    async def process_command(self, websocket, data: dict):
        """Process inbound commands from clients."""
        if self._session_device_did.get(websocket) in self._revoked_dids:
            try:
                await websocket.close(1008, "device_revoked")
            except Exception:
                pass
            return
        cmd = data.get("cmd", "")
        _contact = contact_request_correlation(cmd, data)
        _RATE_EXEMPT = {"ping", "pong"}
        # pair_submit / pair_cancel are sent by a NOT-yet-registered new device
        # (it has no account identity until it receives the delegation cert), so
        # they must be reachable before register — like auth_response.
        _AUTH_EXEMPT = {"ping", "pong", "auth_response", "register", "disconnect_pod",
                        "pair_submit", "pair_cancel"}

        if not cmd:
            return
        # A refusal of a send names its message_id so the client can fail or
        # retry that one pending message right away.
        _mid = data.get("message_id")
        _mid = {"message_id": _mid} if isinstance(_mid, str) and _mid else {}

        # Call signaling: its own budget (see _check_signal_rate_limit).
        if cmd in self._SIGNAL_RATE_COMMANDS:
            if not self._check_signal_rate_limit(websocket):
                await websocket.send(json.dumps({**_contact, "type": "error", "code": "E_RATE", "message": "rate_limited"}))
                return
        elif cmd in ("file_chunk", "native_media_part", "native_media_fetch", "stream_sink_write", "stream_sink_read", "stream_source_read"):
            if not self._check_file_chunk_rate_limit(websocket):
                if cmd in ("native_media_part", "native_media_fetch", "stream_sink_write", "stream_sink_read", "stream_source_read"):
                    await websocket.send(json.dumps({**_contact, "type": "error", "code": "E_RATE", "message": "rate_limited",
                        "cmd": cmd, "seq": data.get("seq"), **_mid}))
                else:
                    await websocket.send(json.dumps({**_contact, "type": "file_send_failed", "file_id": data.get("file_id", ""),
                                                     "reason": "rate_limited"}))
                return
        # Pod bridge: its own budget, enforced in the handlers (_gateway_podbridge),
        # which answer a refused pod_fetch with its req_id so the client fails fast.
        elif cmd in self.POD_BRIDGE_COMMANDS:
            pass
        # Snapshot reads: their own budget (see _check_read_rate_limit). The
        # refusal names the command so the client can retry it.
        elif cmd in SNAPSHOT_READ_COMMANDS:
            if not self._check_read_rate_limit(websocket):
                await websocket.send(json.dumps({**_contact,
                    "type": "error", "code": "E_RATE", "message": "rate_limited", "cmd": cmd,
                    "retry_after": self._rate_retry_after(self._rate_read_counters, websocket)}))
                return
        # Global rate limit: 60 cmd per 10s
        elif cmd not in _RATE_EXEMPT and not self._check_ws_rate_limit(websocket):
            await websocket.send(json.dumps({**_contact,
                "type": "error", "code": "E_RATE", "message": "rate_limited", "cmd": cmd,
                "retry_after": self._rate_retry_after(self._rate_counters, websocket), **_mid}))
            return
        # Auth-specific limit: 5/min
        if cmd in AUTH_RATE_COMMANDS and not self._check_auth_rate_limit(websocket):
            await websocket.send(json.dumps({**_contact, "type": "error", "code": "E_RATE", "message": "rate_limited"}))
            return
        # Heavy command limit: 10/min
        if cmd in HEAVY_COMMANDS and not self._check_heavy_rate_limit(websocket):
            await websocket.send(json.dumps({**_contact, "type": "error", "code": "E_RATE", "message": "rate_limited",
                                             "cmd": cmd, **_mid}))
            return

        # Drop all commands from explicitly-revoked sessions immediately.
        if websocket in self._revoked_sessions:
            return

        # Heartbeat (web/connection.js): any reply proves the socket is alive.
        if cmd == "ping":
            await websocket.send(json.dumps({**_contact, "type": "pong"}))
            return

        # R1: Reject commands from unregistered clients; internal stubs bypass.
        # Note: 'link_pod' and 'handshake' commands are often sent before a pod is linked,
        # but the client MUST have completed 'register' (DID proof) first.
        is_internal = websocket in self._system_ws or isinstance(websocket, getattr(self, "_NullWs", type(None)))
        if cmd not in _AUTH_EXEMPT and websocket not in self._client_webids and not is_internal:
            logger.warning("Rejecting unauthenticated command '%s' from %s", cmd, websocket)
            await websocket.send(json.dumps({**_contact, "type": "error", "message": "Not registered"}))
            return

        # Schema validation (after auth — unregistered clients get "Not registered" not schema errors)
        try:
            validate_command_payload(cmd, data)
        except SchemaError as _se:
            logger.warning("Schema error cmd=%s: %s", cmd, _se)
            await websocket.send(json.dumps({**_contact, "type": "error", "code": "E_SCHEMA", "message": "invalid payload"}))
            if self._store:
                _ip = (self._session_meta.get(websocket) or {}).get("ip_addr", "")
                _webid = self._client_webids.get(websocket, "")
                self._store.save_security_event(
                    "schema_reject", "info",
                    webid=_webid or None,
                    ip=_ip or None,
                    details=f"cmd={cmd} reason={str(_se)[:200]}",
                )
            return

        # R12: Reject mutating commands from identities in the revoked-DID set.
        from .command_validation import blocked_when_locked
        if blocked_when_locked(cmd) and websocket in self._client_webids:
            _sender_wid = self._client_webids[websocket]
            if _sender_wid in getattr(self, "_revoked_dids", set()):
                await websocket.send(json.dumps({**_contact,
                    "type": "error", "code": "E_REVOKED",
                    "message": "identity_revoked",
                }))
                return

        # R9: Route all commands through the centralized security policy engine
        _caller_webid_pol = self._client_webids.get(websocket, "")
        try:
            _owner_did_pol = pub_key_to_did(self.agent.identity_pub_bytes)
        except Exception:
            _owner_did_pol = ""
        # The local browser registers under its own session DID, not the account
        # DID, so for tunnel control the owner proof is _is_tunnel_owner (account
        # DID, or genuine non-proxied loopback while auth is not enforced).
        if (cmd in self._TUNNEL_CONTROL_COMMANDS and _owner_did_pol
                and self._is_tunnel_owner(websocket)):
            _caller_webid_pol = _owner_did_pol
        # Same for the pod bridge: the owner proof is _is_pod_owner_socket.
        if (cmd in self.POD_BRIDGE_OWNER_COMMANDS and _owner_did_pol
                and self._is_pod_owner_socket(websocket)):
            _caller_webid_pol = _owner_did_pol
        _pol_decision = get_policy().evaluate_ws_command(cmd, _caller_webid_pol, _owner_did_pol)
        if not _pol_decision.allow:
            await websocket.send(json.dumps({**_contact,
                "type": "error",
                "code": _pol_decision.deny_code or "E_FORBIDDEN",
                "message": _pol_decision.deny_reason or "policy_deny",
            }))
            if self._store and _pol_decision.audit_event_type:
                try:
                    self._store.save_security_event(
                        _pol_decision.audit_event_type,
                        _pol_decision.severity or "warning",
                        webid=_caller_webid_pol,
                        details=f"cmd={cmd} denied by policy",
                    )
                except Exception:
                    pass
            return

        # Fine-grained ACL groups (defensive layer — handlers also validate internally)
        _caller_webid_acl = self._client_webids.get(websocket, "")
        _ROOM_MEMBER_CMDS = frozenset({"send_room", "get_history", "get_reactions"})
        _ROOM_OWNER_CMDS = frozenset({"delete_room", "transfer_ownership"})
        _DM_PARTICIPANT_CMDS = frozenset({"get_message"})

        if cmd in _ROOM_MEMBER_CMDS or cmd in _ROOM_OWNER_CMDS:
            _room_id_acl = data.get("room_id", "")
            if _room_id_acl and _room_id_acl in self._local_rooms:
                from .authz import is_room_member, is_room_owner
                if cmd in _ROOM_MEMBER_CMDS:
                    if not is_room_member(self._store, self._local_rooms, _room_id_acl, _caller_webid_acl, websocket):
                        await websocket.send(json.dumps({**_contact,
                            "type": "error", "code": "E_FORBIDDEN", "message": "not_room_member", **_mid,
                        }))
                        return
                if cmd in _ROOM_OWNER_CMDS:
                    if not is_room_owner(self._store, self._local_rooms, _room_id_acl, _caller_webid_acl):
                        await websocket.send(json.dumps({**_contact,
                            "type": "error", "code": "E_FORBIDDEN", "message": "not_room_owner",
                        }))
                        return

        if cmd in _DM_PARTICIPANT_CMDS and self._store:
            _thread_id_acl = data.get("thread_id", "")
            if _thread_id_acl and not _thread_id_acl.startswith("room-"):
                from .authz import is_dm_participant
                if not is_dm_participant(self._store, _thread_id_acl, _caller_webid_acl):
                    await websocket.send(json.dumps({**_contact,
                        "type": "error", "code": "E_FORBIDDEN", "message": "not_dm_participant",
                    }))
                    return

        # Safe mode: block mutating commands
        import os as _os_sm
        if _os_sm.environ.get("PROXION_SAFE_MODE") == "1":
            if blocked_when_locked(cmd):
                await websocket.send(json.dumps({**_contact, "type": "error", "code": "E_SAFE_MODE", "message": "safe_mode_enabled"}))
                return

        # R8: DB integrity guard — block mutating WebSocket commands when DB is corrupt
        if self._store and not getattr(self._store, "_integrity_ok", True):
            from .command_validation import MUTATING_COMMANDS as _MUT_CMDS_IC
            if cmd in _MUT_CMDS_IC:
                await websocket.send(json.dumps({**_contact, "type": "error", "code": "E_DB_INTEGRITY", "message": "db_integrity_failed"}))
                return

        try:
            if cmd == "send_dm":
                _op_id = data.get("op_id")
                _actor = self._client_webids.get(websocket, "")
                if _op_id and self._store:
                    _prior = self._store.get_operation_result(_op_id)
                    if _prior is not None:
                        await websocket.send(json.dumps({**_contact, "type": "send_dm_ack", "op_id": _op_id, "result_code": _prior.get("result_code", "ok"), "replayed": True}))
                    else:
                        await self._handle_send_dm(websocket, data)
                        self._store.record_operation_result(_op_id, "send_dm", _actor, data.get("device_id"), "ok")
                else:
                    return await self._handle_send_dm(websocket, data)
            elif cmd == "edit_message":
                await self._handle_edit_message(websocket, data)
            elif cmd == "send_room":
                _op_id = data.get("op_id")
                _actor = self._client_webids.get(websocket, "")
                if _op_id and self._store:
                    _prior = self._store.get_operation_result(_op_id)
                    if _prior is not None:
                        await websocket.send(json.dumps({**_contact, "type": "send_room_ack", "op_id": _op_id, "result_code": _prior.get("result_code", "ok"), "replayed": True}))
                    else:
                        await self._handle_send_room(websocket, data)
                        self._store.record_operation_result(_op_id, "send_room", _actor, data.get("device_id"), "ok")
                else:
                    return await self._handle_send_room(websocket, data)
            elif cmd == "set_presence":
                await self._handle_set_presence(websocket, data)
            elif cmd == "publish_device_xwing":
                await self._handle_publish_device_xwing(websocket, data)
            elif cmd == "get_rooms":
                await self._handle_get_rooms(websocket, data)
            elif cmd == "get_dms":
                await self._handle_get_dms(websocket, data)
            elif cmd == "send_file":
                await self._handle_send_file(websocket, data)
            elif cmd == "get_files":
                await self._handle_get_files(websocket, data)
            elif cmd == "file_offer":
                await self._handle_file_offer(websocket, data)
            elif cmd == "file_accept":
                await self._handle_file_accept(websocket, data)
            elif cmd == "file_reject":
                await self._handle_file_reject(websocket, data)
            elif cmd == "file_chunk":
                await self._handle_file_chunk(websocket, data)
            elif cmd == "file_complete":
                await self._handle_file_complete(websocket, data)
            elif cmd == "file_received":
                await self._handle_file_received(websocket, data)
            elif cmd == "auth_response":
                await self._handle_auth_response(websocket, data)
            elif cmd == "register":
                await self._handle_register(websocket, data)
            elif cmd == "link_pod":
                await self._handle_link_pod(websocket, data)
            elif cmd == "local_dm":
                return await self._handle_local_dm(websocket, data)
            elif cmd == "get_local_history":
                await self._handle_get_local_history(websocket, data)
            elif cmd == "export_ticket":
                await self._handle_export_ticket(websocket, data)
            elif cmd == "delete_local_message":
                await self._handle_delete_local_message(websocket, data)
            elif cmd == "edit_local_message":
                await self._handle_edit_local_message(websocket, data)
            elif cmd == "forward_message":
                await self._handle_forward_message(websocket, data)
            elif cmd == "get_room_members":
                await self._handle_get_room_members(websocket, data)
            elif cmd == "announce_room_join":
                await self._handle_announce_room_join(websocket, data)
            elif cmd == "leave_local_room":
                await self._handle_leave_local_room(websocket, data)
            elif cmd == "delete_room":
                await self._handle_delete_room(websocket, data)
            elif cmd == "transfer_ownership":
                await self._handle_transfer_ownership(websocket, data)
            elif cmd == "accept_ownership":
                await self._handle_accept_ownership(websocket, data)
            elif cmd == "decline_ownership":
                await self._handle_decline_ownership(websocket, data)
            elif cmd == "resolve_did":
                await self._handle_resolve_did(websocket, data)
            elif cmd == "discover_peer":
                await self._handle_discover_peer(websocket, data)
            elif cmd == "voice_invite":
                await self._handle_voice_invite(websocket, data)

            elif cmd == "voice_answer":
                await self._handle_voice_answer(websocket, data)

            elif cmd == "ice_candidate":
                await self._handle_ice_candidate(websocket, data)

            elif cmd == "voice_hangup":
                await self._handle_voice_hangup(websocket, data)

            elif cmd == "join_voice_channel":
                await self._handle_join_voice_channel(websocket, data)

            elif cmd == "leave_voice_channel":
                await self._handle_leave_voice_channel(websocket, data)

            elif cmd == "get_voice_channel_state":
                await self._handle_get_voice_channel_state(websocket, data)

            elif cmd == "get_presence":
                await self._handle_get_presence(websocket, data)
            elif cmd == "get_all_presence":
                await self._handle_get_all_presence(websocket, data)
            elif cmd == "search":
                await self._handle_search(websocket, data)
            elif cmd == "ack_delivered":
                await self._handle_ack_delivered(websocket, data)
            elif cmd == "ack_read":
                await self._handle_ack_read(websocket, data)
            elif cmd == "upload_prekeys":
                await self._handle_upload_prekeys(websocket, data)
            elif cmd == "get_prekey_bundle":
                await self._handle_get_prekey_bundle(websocket, data)
            elif cmd == "sealed_dm":
                await self._handle_sealed_dm(websocket, data)
            elif cmd == "verify_contact":
                await self._handle_verify_contact(websocket, data)
            elif cmd == "get_contact_verification":
                await self._handle_get_contact_verification(websocket, data)
            elif cmd == "list_verified_contacts":
                await self._handle_list_verified_contacts(websocket, data)
            elif cmd == "subscribe_push":
                await self._handle_subscribe_push(websocket, data)
            elif cmd == "unsubscribe_push":
                await self._handle_unsubscribe_push(websocket, data)
            elif cmd == "get_inbox_webhook":
                await self._handle_get_inbox_webhook(websocket, data)
            elif cmd == "get_gateway_webid":
                await self._handle_get_gateway_webid(websocket, data)
            elif cmd == "list_dm_sessions":
                await self._handle_list_dm_sessions(websocket, data)
            elif cmd == "expire_dm_session":
                await self._handle_expire_dm_session(websocket, data)
            elif cmd == "save_session_state":
                await self._handle_save_session_state(websocket, data)
            elif cmd == "upload_sender_key":
                await self._handle_upload_sender_key(websocket, data)
            elif cmd == "get_sender_key":
                await self._handle_get_sender_key(websocket, data)
            elif cmd == "distribute_sender_key":
                _op_id = data.get("op_id")
                _actor = self._client_webids.get(websocket, "")
                if _op_id and self._store:
                    _prior = self._store.get_operation_result(_op_id)
                    if _prior is not None:
                        await websocket.send(json.dumps({**_contact, "type": "distribute_sender_key_ack", "op_id": _op_id, "result_code": _prior.get("result_code", "ok"), "replayed": True}))
                    else:
                        await self._handle_distribute_sender_key(websocket, data)
                        self._store.record_operation_result(_op_id, "distribute_sender_key", _actor, data.get("device_id"), "ok")
                else:
                    await self._handle_distribute_sender_key(websocket, data)
            elif cmd == "ack_sender_key_rotation":
                await self._handle_ack_sender_key_rotation(websocket, data)
            elif cmd == "register_device":
                await self._handle_register_device(websocket, data)
            elif cmd == "list_devices":
                await self._handle_list_devices(websocket, data)
            elif cmd == "unregister_device":
                await self._handle_unregister_device(websocket, data)
            elif cmd == "rotate_spk":
                await self._handle_rotate_spk(websocket, data)
            elif cmd == "session_unknown":
                await self._handle_session_unknown(websocket, data)
            elif cmd == "session_ready":
                await self._handle_session_ready(websocket, data)
            elif cmd == "catch_up":
                await self._handle_catch_up(websocket, data)
            elif cmd == "catch_up_ack":
                await self._handle_catch_up_ack(websocket, data)
            elif cmd == "get_peer_devices":
                await self._handle_get_peer_devices(websocket, data)
            elif cmd == "get_peer_device_keys":
                await self._handle_get_peer_device_keys(websocket, data)
            elif cmd == "native_ref_capability":
                await self._handle_native_ref_capability(websocket, data)
            elif cmd == "native_ref_send":
                await self._handle_native_ref_send(websocket, data)
            elif cmd == "native_edit_capability":
                await self._handle_native_edit_capability(websocket, data)
            elif cmd == "native_edit_send":
                await self._handle_native_edit_send(websocket, data)
            elif cmd == "native_media_capability":
                await self._handle_native_media_capability(websocket, data)
            elif cmd == "native_direct_control":
                await self._handle_native_direct_control(websocket, data)
            elif cmd == "native_media_begin":
                await self._handle_native_media_begin(websocket, data)
            elif cmd == "native_media_part":
                await self._handle_native_media_part(websocket, data)
            elif cmd == "native_media_fetch":
                await self._handle_native_media_fetch(websocket, data)
            elif cmd == "native_media_decline":
                await self._handle_native_media_commit(websocket, data, decline=True)
            elif cmd == "native_media_header_commit":
                await self._handle_native_media_commit(websocket, data, header_only=True)
            elif cmd == "native_media_commit":
                await self._handle_native_media_commit(websocket, data)
            elif cmd == "native_media_recover":
                await self._handle_native_media_recover(websocket, data)
            elif cmd == "stream_sink_open":
                await self._handle_stream_sink_open(websocket, data)
            elif cmd == "stream_sink_write":
                await self._handle_stream_sink_write(websocket, data)
            elif cmd == "stream_sink_finalize":
                await self._handle_stream_sink_finalize(websocket, data)
            elif cmd == "stream_sink_abort":
                await self._handle_stream_sink_abort(websocket, data)
            elif cmd == "stream_sink_read":
                await self._handle_stream_sink_read(websocket, data)
            elif cmd == "stream_sink_suspend":
                await self._handle_stream_sink_suspend(websocket, data)
            elif cmd == "stream_source_open":
                await self._handle_stream_source_open(websocket, data)
            elif cmd == "stream_source_read":
                await self._handle_stream_source_read(websocket, data)
            elif cmd == "stream_source_close":
                await self._handle_stream_source_close(websocket, data)
            elif cmd == "dm_receive_commit":
                await self._handle_dm_receive_commit(websocket, data)
            elif cmd == "dm_receive_recover":
                await self._handle_dm_receive_recover(websocket, data)
            elif cmd == "send_dm_fanout":
                await self._handle_send_dm_fanout(websocket, data)
            elif cmd == "sync_contact_verifications":
                await self._handle_sync_contact_verifications(websocket, data)
            elif cmd == "apply_contact_verification_sync":
                await self._handle_apply_contact_verification_sync(websocket, data)
            elif cmd == "dm_decrypt_failed":
                await self._handle_dm_decrypt_failed(websocket, data)
            elif cmd == "set_primary_device":
                await self._handle_set_primary_device(websocket, data)
            elif cmd == "revoke_device_and_rekey":
                await self._handle_revoke_device_and_rekey(websocket, data)
            elif cmd == "claim_gateway":
                await self._handle_claim_gateway(websocket, data)
            elif cmd == "list_owner_devices":
                await self._handle_list_owner_devices(websocket, data)
            elif cmd == "remove_owner_device":
                await self._handle_remove_owner_device(websocket, data)
            elif cmd == "pair_start":
                await self._handle_pair_start(websocket, data)
            elif cmd == "pair_submit":
                await self._handle_pair_submit(websocket, data)
            elif cmd == "pair_approve":
                await self._handle_pair_approve(websocket, data)
            elif cmd == "pair_cancel":
                await self._handle_pair_cancel(websocket, data)
            elif cmd == "device_recovery_code_generate":
                await self._handle_device_recovery_code_generate(websocket, data)
            elif cmd == "device_recovery_code_use":
                await self._handle_device_recovery_code_use(websocket, data)
            elif cmd == "join_voice_channel":
                await self._handle_join_voice_channel(websocket, data)
            elif cmd == "get_identity":
                await self._handle_get_identity(websocket, data)
            elif cmd == "get_connect_id":
                await self._handle_get_connect_id(websocket, data)
            elif cmd == "resolve_connect_id":
                await self._handle_resolve_connect_id(websocket, data)
            elif cmd == "request_hole_punch":
                await self._handle_request_hole_punch(websocket, data)
            elif cmd == "hole_punch_complete_notify":
                await self._handle_hole_punch_complete_notify(websocket, data)
            elif cmd == "typing":
                await self._handle_typing(websocket, data)
            elif cmd == "add_reaction":
                await self._handle_add_reaction(websocket, data)
            elif cmd == "remove_reaction":
                await self._handle_remove_reaction(websocket, data)
            elif cmd == "set_thread_mute":
                await self._handle_set_thread_mute(websocket, data)
            elif cmd == "get_account_sync":
                await self._handle_get_account_sync(websocket, data)
            elif cmd == "set_account_pref":
                await self._handle_set_account_pref(websocket, data)
            elif cmd == "block":
                await self._handle_block(websocket, data)
            elif cmd == "unblock":
                await self._handle_unblock(websocket, data)
            elif cmd == "list_blocks":
                await self._handle_list_blocks(websocket, data)
            elif cmd == "start_tunnel":
                await self._handle_start_tunnel(websocket, data)
            elif cmd == "stop_tunnel":
                await self._handle_stop_tunnel(websocket, data)
            elif cmd == "tunnel_status":
                await self._handle_tunnel_status(websocket, data)
            elif cmd == "pod_bridge_info":
                await self._handle_pod_bridge_info(websocket, data)
            elif cmd == "pod_fetch":
                await self._handle_pod_fetch(websocket, data)
            elif cmd == "pod_watch":
                await self._handle_pod_watch(websocket, data)
            elif cmd == "pod_unwatch":
                await self._handle_pod_unwatch(websocket, data)
            elif cmd == "pod_thread":
                await self._handle_pod_thread(websocket, data)
            elif cmd == "pod_room_register":
                await self._handle_pod_room_register(websocket, data)
            elif cmd == "pod_room_unregister":
                await self._handle_pod_room_unregister(websocket, data)
            elif cmd == "mark_read":
                await self._handle_mark_read(websocket, data)
            elif cmd == "update_last_read":
                await self._handle_update_last_read(websocket, data)
            elif cmd == "get_message":
                await self._handle_get_message(websocket, data)
            elif cmd == "get_receipts":
                await self._handle_get_receipts(websocket, data)
            elif cmd == "create_invite":
                await self._handle_create_invite(websocket, data)
            elif cmd == "join_by_invite":
                await self._handle_join_by_invite(websocket, data)
            elif cmd == "get_notifications":
                await self._handle_get_notifications(websocket, data)
            elif cmd == "mark_notification_read":
                await self._handle_mark_notification_read(websocket, data)
            elif cmd == "set_identity":
                await self._handle_set_identity(websocket, data)
            elif cmd == "set_receipts_enabled":
                _pref_webid = self._client_webids.get(websocket, "")
                if _pref_webid:
                    self._client_receipts_prefs[_pref_webid] = bool(data.get("enabled", True))
            elif cmd == "set_link_previews_enabled":
                self._link_previews_enabled = bool(data.get("enabled", False))
            elif cmd == "read_dm":
                await self._handle_read_dm(websocket, data)
            elif cmd == "read_room":
                await self._handle_read_room(websocket, data)
            elif cmd == "chat_room_create":
                await self._handle_chat_room_create(websocket, data)
            elif cmd == "rehost_room":
                await self._handle_rehost_room(websocket, data)
            elif cmd == "new_room_invite":
                await self._handle_new_room_invite(websocket, data)
            elif cmd == "join_room":
                await self._handle_join_room(websocket, data)
            elif cmd == "join_remote_room":
                await self._handle_join_remote_room(websocket, data)
            elif cmd == "kick_member":
                await self._handle_kick_member(websocket, data)
            elif cmd == "add_room_emoji":
                await self._handle_add_room_emoji(websocket, data)
            elif cmd == "remove_room_emoji":
                await self._handle_remove_room_emoji(websocket, data)
            elif cmd == "list_room_emoji":
                await self._handle_list_room_emoji(websocket, data)
            elif cmd == "ban_member":
                await self._handle_ban_member(websocket, data)
            elif cmd == "unban_member":
                await self._handle_unban_member(websocket, data)
            elif cmd == "mute_member":
                await self._handle_mute_member(websocket, data)
            elif cmd == "unmute_member":
                await self._handle_unmute_member(websocket, data)
            elif cmd == "get_room_bans":
                await self._handle_get_room_bans(websocket, data)
            elif cmd == "get_message_readers":
                await self._handle_get_message_readers(websocket, data)
            elif cmd == "pin_message":
                await self._handle_pin_message(websocket, data)
            elif cmd == "get_pins":
                await self._handle_get_pins(websocket, data)
            elif cmd == "unpin_message":
                await self._handle_unpin_message(websocket, data)
            elif cmd == "connect_css":
                await self._handle_connect_css(websocket, data)
            elif cmd == "disconnect_pod":
                await self._handle_disconnect_pod(websocket, data)
            elif cmd == "reconnect_pod":
                await self._handle_reconnect_pod(websocket, data)
            elif cmd == "get_my_address":
                await self._handle_get_my_address(websocket, data)
            elif cmd == "get_relationships":
                await self._handle_get_relationships(websocket, data)
            elif cmd == "pod_status":
                await self._handle_pod_status(websocket, data)
            elif cmd == "send_friend_request":
                await self._handle_send_friend_request(websocket, data)

            elif cmd == "accept_friend_request":
                await self._handle_accept_friend_request(websocket, data)
            elif cmd == "decline_friend_request":
                await self._handle_decline_friend_request(websocket, data)
            elif cmd == "withdraw_friend_request":
                await self._handle_withdraw_friend_request(websocket, data)

            elif cmd == "list_friend_requests":
                await self._handle_list_friend_requests(websocket, data)

            elif cmd == "restore_contacts":
                await self._handle_restore_contacts(websocket, data)

            elif cmd == "schedule_message":
                await self._handle_schedule_message(websocket, data)
            elif cmd == "list_scheduled":
                await self._handle_list_scheduled(websocket, data)
            elif cmd == "cancel_scheduled":
                await self._handle_cancel_scheduled(websocket, data)
            elif cmd == "set_disappear_timer":
                await self._handle_set_disappear_timer(websocket, data)
            elif cmd == "update_room":
                await self._handle_update_room(websocket, data)
            elif cmd == "get_disappear_timer":
                await self._handle_get_disappear_timer(websocket, data)
            elif cmd == "send_voice_message":
                await self._handle_send_voice_message(websocket, data)
            elif cmd == "screenshare_started":
                await self._handle_screenshare_started(websocket, data)
            elif cmd == "screenshare_stopped":
                await self._handle_screenshare_stopped(websocket, data)
            elif cmd == "list_sessions":
                await self._handle_list_sessions(websocket, data)
            elif cmd == "revoke_session":
                await self._handle_revoke_session(websocket, data)
            elif cmd == "logout_all_devices":
                await self._handle_logout_all_devices(websocket, data)
            elif cmd == "delete_account":
                await self._handle_delete_account(websocket, data)
            elif cmd == "set_member_role":
                await self._handle_set_member_role(websocket, data)
            elif cmd == "get_room_roles":
                await self._handle_get_room_roles(websocket, data)
            elif cmd == "create_webhook":
                await self._handle_create_webhook(websocket, data)
            elif cmd == "list_webhooks":
                await self._handle_list_webhooks(websocket, data)
            elif cmd == "delete_webhook":
                await self._handle_delete_webhook(websocket, data)
            elif cmd == "rotate_webhook":
                await self._handle_rotate_webhook(websocket, data)
            elif cmd == "revoke_contact":
                await self._handle_revoke_contact(websocket, data)
            elif cmd == "get_audit_logs":
                await self._handle_get_audit_logs(websocket, data)
            elif cmd == "get_security_events":
                await self._handle_get_security_events(websocket, data)
            elif cmd == "get_runtime_security_state":
                await self._handle_get_runtime_security_state(websocket, data)
            elif cmd == "get_security_summary":
                await self._handle_get_security_summary(websocket, data)
            elif cmd == "get_degraded_mode_state":
                await self._handle_get_degraded_mode_state(websocket, data)
            elif cmd == "get_realtime_abuse_signals":
                await self._handle_get_realtime_abuse_signals(websocket, data)
            elif cmd == "approve_peer_gateway_change":
                await self._handle_approve_peer_gateway_change(websocket, data)
            elif cmd == "reject_peer_gateway_change":
                await self._handle_reject_peer_gateway_change(websocket, data)
            elif cmd == "get_peer_gateway_changes":
                await self._handle_get_peer_gateway_changes(websocket, data)
            elif cmd == "prepare_recovery_operation":
                await self._handle_prepare_recovery_operation(websocket, data)
            elif cmd == "confirm_recovery_operation":
                await self._handle_confirm_recovery_operation(websocket, data)
            elif cmd == "export_security_snapshot":
                await self._handle_export_security_snapshot(websocket, data)
            elif cmd == "resolve_peer_trust_dispute":
                await self._handle_resolve_peer_trust_dispute(websocket, data)
            elif cmd == "list_quarantine_items":
                await self._handle_list_quarantine_items(websocket, data)
            elif cmd == "release_quarantine_item":
                await self._handle_release_quarantine_item(websocket, data)
            elif cmd == "drop_quarantine_item":
                await self._handle_drop_quarantine_item(websocket, data)
            elif cmd == "ack_checksum_mismatch":
                await self._handle_ack_checksum_mismatch(websocket, data)
            elif cmd == "set_security_tier":
                await self._handle_set_security_tier(websocket, data)
            elif cmd == "get_security_tier_state":
                await self._handle_get_security_tier_state(websocket, data)
            elif cmd == "set_retention_lock":
                await self._handle_set_retention_lock(websocket, data)
            elif cmd == "list_retention_locks":
                await self._handle_list_retention_locks(websocket, data)
            elif cmd == "clear_retention_lock":
                await self._handle_clear_retention_lock(websocket, data)
            elif cmd == "run_security_self_test":
                await self._handle_run_security_self_test(websocket, data)
            # R11 commands
            elif cmd == "request_admin_action":
                await self._handle_request_admin_action(websocket, data)
            elif cmd == "confirm_admin_action":
                await self._handle_confirm_admin_action(websocket, data)
            elif cmd == "simulate_incident_policy":
                await self._handle_simulate_incident_policy(websocket, data)
            elif cmd == "create_trust_revocation":
                await self._handle_create_trust_revocation(websocket, data)
            elif cmd == "list_trust_revocations":
                await self._handle_list_trust_revocations(websocket, data)
            elif cmd == "start_compromise_recovery":
                await self._handle_start_compromise_recovery(websocket, data)
            elif cmd == "get_compromise_recovery_status":
                await self._handle_get_compromise_recovery_status(websocket, data)
            elif cmd == "resume_compromise_recovery":
                await self._handle_resume_compromise_recovery(websocket, data)
            elif cmd == "abort_compromise_recovery":
                await self._handle_abort_compromise_recovery(websocket, data)
            elif cmd == "get_security_event_stream":
                await self._handle_get_security_event_stream(websocket, data)
            elif cmd == "get_solid_migration_errors":
                await self._handle_get_solid_migration_errors(websocket, data)
            elif cmd == "get_access_grants_policy_state":
                await self._handle_get_access_grants_policy_state(websocket, data)
            elif cmd == "get_security_exit_gate_status":
                await self._handle_get_security_exit_gate_status(websocket, data)
            elif cmd == "list_recovery_drill_templates":
                await self._handle_list_recovery_drill_templates(websocket, data)
            elif cmd == "run_recovery_drill":
                await self._handle_run_recovery_drill(websocket, data)
            elif cmd == "get_recovery_drill_report":
                await self._handle_get_recovery_drill_report(websocket, data)
            else:
                logger.warning(f"Unknown command: {cmd}")
                await websocket.send(json.dumps({**_contact, "type": "error", "message": f"Unknown command: {cmd}"}))

        except Exception as exc:
            # A client closing its tab mid-command is not a gateway error: the
            # handler's send raises ConnectionClosed{OK,Error} — log quietly and
            # don't try to reply on the dead socket.
            from websockets.exceptions import ConnectionClosed
            if isinstance(exc, ConnectionClosed):
                logger.debug("Client disconnected during command %s (close code %s)", cmd, exc.rcvd.code if exc.rcvd else None)
                return
            logger.error("Error executing command %s: %s", cmd, exc, exc_info=True)
            try:
                import sqlite3
                if isinstance(exc, sqlite3.Error) and (cmd in ("native_media_begin", "native_media_part")
                        or cmd == "send_file" and data.get("native_media_v") == 1):
                    await self._native_storage_refusal(websocket, data, cmd)
                    return
                await websocket.send(json.dumps({**_contact, "type": "error", "code": "E_INTERNAL", "message": "internal error"}))
            except Exception:
                pass  # socket may have died between the failure and the reply

    async def _handle_send_friend_request(self, websocket, data: dict):
        """Handle send_friend_request command."""
        correlation = contact_request_correlation("send_friend_request", data)
        target_address = data.get("target_address", "")
        
        # Split on last @
        if "@" not in target_address:
            await websocket.send(json.dumps({**correlation,
                "type": "error", "message": "invalid_address",
                "detail": "Expected format: did:key:…@wss://gateway or did:key:…@https://gateway",
            }))
            return

        last_at = target_address.rfind("@")
        target_did = target_address[:last_at]
        target_gateway_url = target_address[last_at + 1:]

        if not target_did or not target_gateway_url:
            await websocket.send(json.dumps({**correlation,
                "type": "error", "message": "invalid_address",
                "detail": "Expected format: did:key:…@wss://gateway or did:key:…@https://gateway",
            }))
            return

        # Extract target_pub_hex from DID
        try:
            from .didkey import did_to_pub_key
            target_pub_bytes = did_to_pub_key(target_did)
            target_pub_hex = target_pub_bytes.hex()
        except Exception as exc:
            logger.warning(f"Failed to parse DID {target_did}: {exc}")
            await websocket.send(json.dumps({**correlation,
                "type": "error", "message": "invalid_address",
                "detail": f"Could not parse DID '{target_did}' — check the address and try again.",
            }))
            return

        # Our own address: the invite would land in our own request list as a
        # request "from" ourselves.
        if target_did == self._own_gateway_did():
            await websocket.send(json.dumps({**correlation,
                "type": "error", "message": "cannot_add_self",
                "detail": "That is your own address.",
            }))
            return

        # Build capabilities
        from .federation import Capability, call_binding_capability
        # R86: advertise that we bind our calls, so the acceptor knows this contact is
        # call-capable from the relationship and can refuse a later stripped call.
        caps = [Capability(with_="stash://dm/", can="crud/write"), call_binding_capability()]
        
        # Create invite — include our HTTP base URL so the acceptor can POST back
        from . import handshake
        my_http_url = self._gateway_http_url()
        if not my_http_url:
            ws = self._ws_public_url()
            my_http_url = ws.replace("wss://", "https://").replace("ws://", "http://")
        sender_webid = self._client_webids.get(websocket, "")
        sender_dn = (self._display_names.get(websocket)
                     or (self._store.get_display_name(sender_webid) if self._store else None))
        invite = handshake.create_invite(
            self.agent.identity_key,
            self.agent.store_pub_bytes,
            caps,
            endpoint_hints=[my_http_url],
            display_name=sender_dn or None,
            e2e_pub=self._store.get_peer_browser_e2e_key(self._client_webids.get(websocket, "")) if self._store else None,
        )

        # POST invite to target gateway — accept both http:// and ws:// target URLs
        http_target = target_gateway_url.replace("wss://", "https://").replace("ws://", "http://")
        if not (await async_validate_url(_is_safe_gateway_url, http_target)):
            await websocket.send(json.dumps({**correlation,
                "type": "error",
                "message": "invalid_address",
                "detail": "Target gateway URL resolves to a private or disallowed address.",
            }))
            return
        # R7: HTTPS enforcement for federation endpoints
        if not os.environ.get("PROXION_ALLOW_INSECURE_FEDERATION") == "1":
            if http_target.startswith("http://"):
                await websocket.send(json.dumps({**correlation,
                    "type": "error",
                    "message": "insecure_federation_endpoint",
                    "detail": "Federation endpoints must use HTTPS. Set PROXION_ALLOW_INSECURE_FEDERATION=1 to override.",
                }))
                return
        from .network import async_safe_post
        sent = await async_safe_post(f"{http_target}/invite", invite.to_dict())
        if not sent and not self._store:
            await websocket.send(json.dumps({**correlation,
                "type": "error",
                "message": "delivery_failed",
                "detail": f"Could not reach {http_target} — check the address and try again.",
            }))
            return

        # Save pending invite if store is available. The target gateway is kept
        # beside it so a later withdrawal knows where to send the notice.
        if self._store:
            self._store.save_pending_invite(
                {**invite.to_dict(), "target_gateway": http_target}, target_did,
                sender_webid=sender_webid)
        # Their gateway is down: queue the signed request and deliver it when
        # they are back, until the request itself expires.
        if not sent:
            self._store.enqueue_relay(
                f"{FRIEND_REQUEST_RELAY}:{invite.invitation_id}"[:128], target_did, http_target,
                {"content_type": FRIEND_REQUEST_RELAY, "to_webid": target_did,
                 "invitation_id": invite.invitation_id, "invite": invite.to_dict(),
                 "_q_sender": ""},
                expires_at=invite.expires_at)

        await websocket.send(json.dumps({**correlation,
            "type": "friend_request_sent",
            "invitation_id": invite.invitation_id,
            "target_did": target_did,
            "target_address": target_address,
            "queued": not sent,
            "expires_at": invite.expires_at,
        }))

    async def _handle_decline_friend_request(self, websocket, data: dict):
        """Ignore an inbound friend request: mark it declined so it is not pushed
        again on the next connect, and tell the requester's gateway so their
        side stops showing the request as pending."""
        invitation_id = str(data.get("invitation_id") or "")
        if self._auth_enforced():
            caller_did = self._client_webids.get(websocket, "")
            if caller_did != self._own_gateway_did():
                await websocket.send(json.dumps({"type": "error", "message": "not_owner"}))
                return
        if not self._store or not invitation_id:
            await websocket.send(json.dumps({"type": "error", "message": "invitation_id required"}))
            return
        row = self._store.get_pending_invite_row(invitation_id)
        invite = (row or {}).get("invite") or {}
        if row and row.get("status") == "accepting":
            await websocket.send(json.dumps({"type": "error", "message": "acceptance_in_progress",
                                             "invitation_id": invitation_id}))
            return
        # Inbound only: a request this gateway issued is withdrawn, not declined.
        if (not row or row.get("status") != "pending"
                or invite_issuer_did(invite) == self._own_gateway_did()):
            await websocket.send(json.dumps({"type": "error", "message": "invite_not_found"}))
            return
        self._store.mark_invite_status(invitation_id, "declined")
        hints = invite.get("endpoint_hints") or []
        endpoint = hints[0] if hints and isinstance(hints[0], str) else ""
        if endpoint:
            http_base = endpoint.replace("wss://", "https://").replace("ws://", "http://").rstrip("/")
            if (await async_validate_url(_is_safe_gateway_url, http_base)):
                asyncio.create_task(self._send_invite_decline(
                    http_base, invitation_id, invite_issuer_did(invite)))
        _caller = self._client_webids.get(websocket, "")
        _evt = json.dumps({"type": "friend_request_dismissed", "invitation_id": invitation_id})
        if _caller:
            await self._send_to_identity(_caller, _evt)
        else:
            await websocket.send(_evt)

    async def _handle_withdraw_friend_request(self, websocket, data: dict):
        """Cancel a friend request this gateway sent that is still waiting. It is
        marked withdrawn (so a late acceptance is refused) and the target's
        gateway is told, signed, so their card goes. A request that was never
        delivered is just taken off the outbound queue."""
        invitation_id = str(data.get("invitation_id") or "")
        if self._auth_enforced():
            caller_did = self._client_webids.get(websocket, "")
            if caller_did != self._own_gateway_did():
                await websocket.send(json.dumps({"type": "error", "message": "not_owner"}))
                return
        if not self._store or not invitation_id:
            await websocket.send(json.dumps({"type": "error", "message": "invitation_id required"}))
            return
        row = self._store.get_pending_invite_row(invitation_id)
        invite = (row or {}).get("invite") or {}
        # Outbound only, and only while nobody has answered it. Once they accepted
        # it the contact exists on both sides, so the withdrawal is refused.
        if (not row or row.get("status") != "pending"
                or invite_issuer_did(invite) != self._own_gateway_did()):
            _accepted = bool(row) and row.get("status") == "accepted" and (
                invite_issuer_did(invite) == self._own_gateway_did())
            await websocket.send(json.dumps({"type": "error",
                                             "message": ("request_already_accepted" if _accepted
                                                         else "invite_not_found"),
                                             "invitation_id": invitation_id,
                                             "cmd": "withdraw_friend_request"}))
            return
        self._store.mark_invite_status(invitation_id, "withdrawn")
        async with self._relay_queue_lock():
            never_sent = self._store.take_pending_relay(
                f"{FRIEND_REQUEST_RELAY}:{invitation_id}"[:128])
        target = str(invite.get("target_gateway") or "").rstrip("/")
        if not never_sent and target and (await async_validate_url(_is_safe_gateway_url, target)):
            asyncio.create_task(self._send_invite_withdraw(
                target, invitation_id, row.get("target_did") or "",
                invite.get("expires_at")))
        _caller = self._client_webids.get(websocket, "")
        _evt = json.dumps({"type": "friend_request_withdrawn", "invitation_id": invitation_id})
        if _caller:
            await self._send_to_identity(_caller, _evt)
        else:
            await websocket.send(_evt)

    async def _handle_accept_friend_request(self, websocket, data: dict):
        """Accept an inbound FederationInvite: issue a RelationshipCertificate,
        persist it, notify the requester's gateway, and emit the cert to the browser."""
        invitation_id = data.get("invitation_id")

        # Only the gateway owner may accept an invite: acceptance issues the
        # owner's RelationshipCertificate, so a non-owner session holding a known
        # invitation_id must not be able to force the owner to friend a peer. When
        # auth is enforced the registered DID is a proven identity, so we can bind
        # this to the owner; the loopback single-user path (auth not enforced)
        # registers under a session DID (not the owner DID) and is unenforceable
        # anyway, so it keeps the existing single-user behaviour.
        if self._auth_enforced():
            from .didkey import pub_key_to_did as _p2d_accept
            caller_did = self._client_webids.get(websocket, "")
            owner_did = _p2d_accept(self.agent.identity_pub_bytes)
            if caller_did != owner_did:
                await websocket.send(json.dumps({"type": "error", "message": "not_owner"}))
                return

        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no_store"}))
            return

        # Only a still-pending request someone else sent us: a request this gateway
        # issued (listed beside the inbound ones) or one already accepted, ignored
        # or cancelled must not create a relationship, so a double-click or a
        # stale card cannot add a second, one-sided contact.
        _row = self._store.get_pending_invite_row(str(invitation_id or ""))
        invite_dict = (_row or {}).get("invite") or {}
        if _row and _row.get("status") == "accepting":
            queued = self._store.get_friend_acceptance(str(invitation_id))
            if queued:
                async with self._relay_queue_lock():
                    await self._attempt_friend_acceptance(queued, websocket)
                return
        if (not _row or _row.get("status") != "pending" or not invite_dict
                or invite_issuer_did(invite_dict) == self._own_gateway_did()):
            await websocket.send(json.dumps({"type": "error", "message": "invite_not_found",
                                             "invitation_id": invitation_id}))
            return

        from .federation import (
            FederationInvite, RelationshipCertificate, Capability,
            call_binding_capability, CALL_BINDING_CAP, _caps_have,
        )
        from .handshake import _ed25519_verify
        from .didkey import pub_key_to_did
        import time

        try:
            invite = FederationInvite.from_dict(invite_dict)
        except Exception as exc:
            logger.warning(f"Failed to deserialize invite: {exc}")
            await websocket.send(json.dumps({"type": "error", "message": "invalid_invite"}))
            return

        if not invite.verify(_ed25519_verify):
            await websocket.send(json.dumps({"type": "error", "message": "invalid_signature"}))
            return

        if invite.expires_at < time.time():
            await websocket.send(json.dumps({"type": "error", "message": "expired",
                                             "invitation_id": invitation_id}))
            return

        # Extract requester identity
        alice_pub_hex = invite.issuer.get("public_key", "")
        try:
            alice_pub_bytes = bytes.fromhex(alice_pub_hex)
            alice_did = pub_key_to_did(alice_pub_bytes)
        except Exception:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_issuer_key"}))
            return

        bob_pub_hex = self.agent.identity_pub_bytes.hex()
        bob_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if alice_did == bob_did:
            await websocket.send(json.dumps({"type": "error", "message": "invite_not_found",
                                             "invitation_id": invitation_id}))
            return
        # Build RelationshipCertificate (Bob is issuer, Alice is subject)
        # R86: mark that we (issuer) bind calls, and mark the subject too when their
        # invite advertised it, so the single shared cert tells BOTH parties whether the
        # OTHER is call-capable (each checks the marker for the other's role).
        _rel_caps = [Capability(with_="stash://dm/", can="crud/write"), call_binding_capability()]
        if _caps_have(invite.capabilities, CALL_BINDING_CAP):
            _rel_caps.append(call_binding_capability(peer=True))
        cert = RelationshipCertificate(
            issuer=bob_pub_hex,
            subject=alice_pub_hex,
            capabilities=_rel_caps,
        )
        cert.sign(self.agent.identity_key)

        requester_gw_ws = (invite.endpoint_hints or [None])[0]
        http_base = (requester_gw_ws or "").replace("wss://", "https://").replace("ws://", "http://").rstrip("/")
        if not http_base or not (await async_validate_url(_is_safe_gateway_url, http_base)):
            await websocket.send(json.dumps({"type": "error", "message": "requester_unreachable", "invitation_id": invitation_id}))
            return
        owner = self._client_webids.get(websocket, "") or self._own_gateway_did()
        payload = {
            "owner": owner, "peer_did": alice_did, "gateway": http_base,
            "certificate": cert.to_dict(), "invite": invite_dict,
            "acceptance": {
                "@type": "InviteAcceptance", "invitation_id": invitation_id,
                "certificate": cert.to_dict(), "from_did": bob_did, "from_pub_hex": bob_pub_hex,
                "from_gateway_http_url": self._gateway_http_url(),
                "from_e2e_key": self._store.get_peer_browser_e2e_key(owner) or "",
                "from_display_name": self._display_names.get(websocket) or self._store.get_display_name(owner) or "",
            },
        }
        try:
            if not self._store.queue_friend_acceptance(invitation_id, payload):
                return
        except Exception:
            logger.warning("Could not persist friend acceptance", exc_info=True)
            await websocket.send(json.dumps({"type": "error", "message": "friend_acceptance_store_failed", "invitation_id": invitation_id}))
            return
        await websocket.send(json.dumps({"type": "friend_request_acceptance_pending", "invitation_id": invitation_id}))
        async with self._relay_queue_lock():
            queued = self._store.get_friend_acceptance(invitation_id)
            if queued:
                await self._attempt_friend_acceptance(queued, websocket)

    async def _attempt_friend_acceptance(self, queued: dict, websocket=None) -> bool:
        try:
            return await self._deliver_friend_acceptance(queued, websocket)
        except Exception:
            logger.warning("Friend acceptance completion failed", exc_info=True)
            current = self._store.get_friend_acceptance(queued['invitation_id'])
            if current:
                self._store.retry_friend_acceptance(queued['invitation_id'])
                event = json.dumps({"type": "friend_request_acceptance_pending", "invitation_id": queued['invitation_id'], "retryable": True})
                if websocket is not None:
                    await websocket.send(event)
                else:
                    await self._send_to_identity(json.loads(current['payload_json'])['owner'], event)
            return False

    async def _deliver_friend_acceptance(self, queued: dict, websocket=None) -> bool:
        """Retry the exact durable acceptance; only peer confirmation creates a contact."""
        invitation_id = queued['invitation_id']
        current = self._store.get_friend_acceptance(invitation_id)
        if not current:
            return True
        payload = json.loads(current['payload_json'])
        if (payload['certificate']['issuer'] != self.agent.identity_pub_bytes.hex()
                or payload['acceptance']['from_did'] != self._own_gateway_did()
                or self._is_blocked_for(payload['owner'], payload['peer_did'])):
            status = 403
        else:
            try:
                status = await self._post_invite_accept(payload['gateway'] + '/invite/accept', payload['acceptance'])
            except Exception:
                status = None
        if not self._store.get_friend_acceptance(invitation_id):
            return True  # withdrawn, revoked, or settled while the POST was in flight
        if self._is_blocked_for(payload['owner'], payload['peer_did']):
            status = 403
        if status is not None and 400 <= status < 500 and status not in (408, 425, 429):
            self._store.mark_invite_status(invitation_id, 'withdrawn' if status == 410 else 'declined')
            event = {"type": "friend_request_dismissed", "invitation_id": invitation_id,
                     "withdrawn": status == 410, "acceptance_failed": websocket is None or status != 410}
        elif status is not None and 200 <= status < 300:
            cert_dict, peer_did, owner = payload['certificate'], payload['peer_did'], payload['owner']
            if not self._store.complete_friend_acceptance(invitation_id, cert_dict, peer_did, owner):
                return True
            from .federation import RelationshipCertificate
            cert = RelationshipCertificate.from_dict(cert_dict)
            self._lift_revocation_on_readd(peer_did)
            issuer = payload['invite'].get('issuer') or {}
            if issuer.get('e2e_key'):
                self._store.save_e2e_key(peer_did, issuer['e2e_key'])
            self._save_peer_name_if_unknown(peer_did, issuer.get('display_name'))
            self._record_peer_gateway(peer_did, payload['gateway'])
            asyncio.create_task(self._sync_cert_to_pod(cert_dict))
            pod_client = self._pod_client()
            if pod_client:
                self.dm_clients[cert.certificate_id] = (cert, pod_client)
            await self._settle_other_invites_for_peer(peer_did, invitation_id)
            event = {"type": "friend_request_accepted", "invitation_id": invitation_id,
                     "certificate": cert_dict, "peer_did": peer_did}
        else:
            self._store.retry_friend_acceptance(invitation_id)
            event = {"type": "friend_request_acceptance_pending", "invitation_id": invitation_id, "retryable": True}
        if websocket is not None:
            try:
                await websocket.send(json.dumps(event))
                if status == 410:
                    await websocket.send(json.dumps({"type": "error", "message": "request_withdrawn", "invitation_id": invitation_id}))
            except Exception:
                pass
        else:
            await self._send_to_identity(payload['owner'], json.dumps(event))
        return event['type'] != 'friend_request_acceptance_pending'

    async def _flush_friend_acceptances(self) -> None:
        for queued in self._store.pending_friend_acceptances():
            try:
                await self._attempt_friend_acceptance(queued)
            except Exception:
                self._store.retry_friend_acceptance(queued['invitation_id'])
                logger.warning("Friend acceptance retry failed", exc_info=True)

    def _signed_invite_decline(self, invitation_id: str) -> dict:
        """The signed body of a POST /invite/decline, stamped now."""
        import base64 as _b64
        own = self._own_gateway_did()
        ts = datetime.now(timezone.utc).isoformat()
        sig = _b64.urlsafe_b64encode(self.agent.identity_key.sign(
            invite_decline_signing_input(invitation_id, own, ts))).rstrip(b"=").decode()
        return {"invitation_id": invitation_id, "from_did": own,
                "timestamp": ts, "signature": sig}

    async def _send_invite_decline(self, http_base: str, invitation_id: str,
                                   requester_did: str) -> bool:
        """Tell the requester's gateway their request was ignored. When it is
        down the notice goes on the outbound relay queue and is retried (see
        _attempt_pending_relay), so the sender does not wait on it forever."""
        from .network import async_safe_post
        if await async_safe_post(http_base + "/invite/decline",
                                 self._signed_invite_decline(invitation_id)):
            return True
        if self._store:
            try:
                self._store.enqueue_relay(
                    f"invite_decline:{invitation_id}"[:128], requester_did or "", http_base,
                    {"content_type": INVITE_DECLINE_RELAY, "to_webid": requester_did or "",
                     "invitation_id": invitation_id, "_q_sender": ""})
            except Exception:
                logger.warning("Could not queue the invite decline for retry", exc_info=True)
        return False

    def _signed_invite_withdraw(self, invitation_id: str) -> dict:
        """The signed body of a POST /invite/withdraw, stamped now."""
        import base64 as _b64
        own = self._own_gateway_did()
        ts = datetime.now(timezone.utc).isoformat()
        sig = _b64.urlsafe_b64encode(self.agent.identity_key.sign(
            invite_withdraw_signing_input(invitation_id, own, ts))).rstrip(b"=").decode()
        return {"invitation_id": invitation_id, "from_did": own,
                "timestamp": ts, "signature": sig}

    async def _send_invite_withdraw(self, http_base: str, invitation_id: str,
                                    target_did: str, expires_at=None) -> bool:
        """Tell the target's gateway we withdrew our request. When it is down the
        notice is queued and retried (re-signed) until the request would have
        expired anyway."""
        from .network import async_safe_post
        if await async_safe_post(http_base + "/invite/withdraw",
                                 self._signed_invite_withdraw(invitation_id)):
            return True
        if self._store:
            try:
                exp = float(expires_at or 0)
            except (TypeError, ValueError):
                exp = 0.0
            try:
                self._store.enqueue_relay(
                    f"{INVITE_WITHDRAW_RELAY}:{invitation_id}"[:128], target_did or "", http_base,
                    {"content_type": INVITE_WITHDRAW_RELAY, "to_webid": target_did or "",
                     "invitation_id": invitation_id, "_q_sender": ""},
                    expires_at=exp if exp > time.time() else None)
            except Exception:
                logger.warning("Could not queue the request withdrawal for retry", exc_info=True)
        return False

    async def _settle_other_invites_for_peer(self, peer_did: str, keep_id: str = "") -> None:
        """A relationship with peer_did now exists: mark every other request still
        pending to or from them accepted and drop their cards, so neither side can
        accept a second request and end up with two relationships."""
        if not self._store or not peer_did:
            return
        try:
            ids = self._store.settle_pending_invites_for_peer(peer_did, "accepted",
                                                              exclude_id=keep_id)
        except Exception:
            logger.debug("settling pending invites failed", exc_info=True)
            return
        for _iid in ids:
            await self._send_to_identity(self._own_gateway_did(), json.dumps({
                "type": "friend_request_dismissed", "invitation_id": _iid}))

    def _save_peer_name_if_unknown(self, peer_did: str, name) -> None:
        """Remember a new contact's self-chosen display name, never replacing one
        we already have for that did."""
        if not self._store or not peer_did or not isinstance(name, str):
            return
        name = name.strip()[:100]
        if not name or peer_did == self._own_gateway_did():
            return
        try:
            if not self._store.get_display_name(peer_did):
                self._store.save_display_name(peer_did, name)
        except Exception:
            logger.debug("saving contact display name failed", exc_info=True)

    def _lift_revocation_on_readd(self, peer_did: str) -> None:
        """Clear the peer-level revocation for a contact the owner explicitly added
        again (they accepted a new request, or their own request was accepted).
        Old certificates stay revoked; only the new one is live. A revoked linked
        device stays revoked: accepting its friend request must not let it
        register as the account again."""
        if not peer_did or peer_did not in self._revoked_dids or not self._store:
            return
        try:
            cert_ids = self._store.contact_revocation_cert_ids(peer_did)
            if self._store.clear_revocation_for_peer(peer_did):
                self._revoked_dids.discard(peer_did)
        except Exception:
            logger.debug("clear_revocation_for_peer failed", exc_info=True)
            return
        # The pod tombstones go too, or the next cold start restores them and
        # revokes the re-added friend again.
        if cert_ids:
            try:
                asyncio.get_running_loop().create_task(
                    self._delete_revocation_tombstones_from_pod(cert_ids))
            except RuntimeError:
                for cid in cert_ids:
                    self._store.record_pending_pod_op(f"stash://pod/revocations/{cid}.json", "delete")

    async def _post_invite_accept(self, url: str, payload: dict) -> "int | None":
        """POST the acceptance notification to the requester's gateway via SSRF-safe
        transport. Returns the HTTP status, or None when it could not be reached."""
        from .network import async_safe_post_status
        status = await async_safe_post_status(url, payload)
        if status is None or status >= 300:
            logger.warning(f"invite/accept POST to {url!r} failed or was SSRF-blocked ({status})")
        return status

    async def _handle_restore_contacts(self, websocket, data: dict) -> None:
        """Rehydrate dm_clients and SQLite from pod-persisted RelationshipCertificates."""
        # Owner-gate: a stored relationship row IS the authorization (it grants the
        # peer DM/reaction/file/voice), so only the gateway owner may rehydrate it.
        # On an auth-enforced deployment every other registered session is a
        # self-claimed-DID stranger who could otherwise inject a relationship
        # binding the owner to an attacker-controlled peer.
        caller_did = self._client_webids.get(websocket, "")
        if caller_did != self._own_gateway_did():
            await websocket.send(json.dumps({
                "type": "error", "code": "E_FORBIDDEN", "message": "gateway_owner_only",
            }))
            return
        certs = data.get("certs", [])
        if not isinstance(certs, list):
            return
        from .didkey import pub_key_to_did
        from .handshake import _ed25519_verify
        from .federation import cert_authorizes_owner
        owner_pub_hex = self.agent.identity_pub_bytes.hex()
        restored = 0
        for cert_dict in certs:
            if not isinstance(cert_dict, dict):
                continue
            cert_id = cert_dict.get("certificate_id")
            if not cert_id:
                continue
            try:
                # The stored row IS the authorization, so require owner consent
                # before it enters. Owner-as-issuer: the issuer signature suffices.
                # Owner-as-subject: require the durable subject counter-signature by
                # the owner's own key (R113) — an issuer-only cert naming us as
                # subject (which a hostile backup could contain) is refused.
                try:
                    cert_obj = RelationshipCertificate.from_dict(cert_dict)
                except Exception:
                    continue
                if not cert_authorizes_owner(cert_obj, owner_pub_hex, _ed25519_verify):
                    logger.warning(
                        f"restore_contacts: rejected cert {cert_id} — "
                        "owner is not a consenting party (missing/invalid signature)"
                    )
                    continue
                issuer = cert_dict.get("issuer", "")
                subject = cert_dict.get("subject", "")
                peer_pub_hex = subject if issuer == owner_pub_hex else issuer
                peer_did = None
                if peer_pub_hex:
                    peer_did = pub_key_to_did(bytes.fromhex(peer_pub_hex))
                if self._store:
                    self._store.save_relationship(cert_dict, peer_did=peer_did)
                    asyncio.create_task(self._sync_cert_to_pod(cert_dict))
                pod_client = self._pod_client()
                if pod_client and cert_id not in self.dm_clients:
                    self.dm_clients[cert_id] = (cert_obj, pod_client)
                if peer_did:
                    endpoint = cert_dict.get("endpoint_hints", [None])[0] if cert_dict.get("endpoint_hints") else None
                    if endpoint:
                        self._record_peer_gateway(peer_did, endpoint)
                restored += 1
            except Exception as exc:
                logger.debug(f"restore_contacts: skipped cert {cert_id}: {exc}")
        logger.info(f"restore_contacts: rehydrated {restored} certs")

    async def _handle_list_friend_requests(self, websocket, data: dict):
        """Handle list_friend_requests command."""
        pending = []
        sent = []
        relationships = []
        caller_did = self._client_webids.get(websocket, "")
        from .didkey import pub_key_to_did as _p2d
        owner_did = _p2d(self.agent.identity_pub_bytes)
        owner_pub_hex = self.agent.identity_pub_bytes.hex()

        if self._store:
            # Only show pending invites to the gateway owner. Received requests go
            # in "pending" (what the client renders as cards), the ones this
            # gateway sent in "sent", so a sent request never looks incoming.
            # Without enforced auth the local user registers under a session did,
            # as accept and decline allow (_auth_enforced).
            if caller_did == owner_did or not self._auth_enforced():
                pending_invites = self._store.list_pending_invites("pending") + self._store.list_pending_invites("accepting")
                for inv_dict in pending_invites:
                    _iid = inv_dict.get("invitation_id")
                    _from = invite_issuer_did(inv_dict)
                    if _from == owner_did:
                        try:
                            _exp = float(inv_dict.get("expires_at") or 0)
                        except (TypeError, ValueError):
                            _exp = 0.0
                        if _exp and _exp < time.time():
                            continue
                        _row = self._store.get_pending_invite_row(_iid) or {}
                        _tdid = _row.get("target_did", "")
                        sent.append({
                            "invitation_id": _iid,
                            "target_did": _tdid,
                            "display_name": (self._store.get_display_name(_tdid) or None) if _tdid else None,
                            "status": "pending",
                            # Still on the outbound queue: their gateway was down.
                            "queued": self._store.has_pending_relay(
                                f"{FRIEND_REQUEST_RELAY}:{_iid}"[:128]),
                            "expires_at": _exp or None,
                        })
                    elif _from:
                        pending.append({
                            "invitation_id": _iid,
                            "from_did": _from,
                            "display_name": (inv_dict.get("issuer") or {}).get("display_name"),
                            "status": (self._store.get_pending_invite_row(_iid) or {}).get("status", "pending"),
                        })

            # Scope relationships to the calling identity
            rels = self._store.list_relationships(owner_webid=caller_did)
            for rel_dict in rels:
                relationships.append({
                    "certificate_id": rel_dict.get("id"),
                    "peer_did": rel_dict.get("subject"),
                    "expires_at": rel_dict.get("expires_at")
                })
        
        await websocket.send(json.dumps({
            "type": "friend_requests",
            "pending": pending,
            "sent": sent,
            "relationships": relationships
        }))

    def _revoke_contact_state(self, cert_id: str, peer_did: str) -> None:
        """Revoke a contact locally: revocation record, in-memory set, cancelled
        pending requests, revoked relationship rows and a durable pod tombstone."""
        self._store.mark_revoked(cert_id, peer_did)
        self._revoked_dids.add(peer_did)
        # A request sent to them earlier must not re-add them when accepted later.
        self._store.cancel_pending_invites_for_peer(peer_did)
        # Also set the relationships.revoked column so the cert-lookup helpers
        # (which filter revoked=0) stop returning it and relationship_is_revoked
        # reports it revoked. mark_revoked + _revoked_dids alone left the column
        # unset, so a UI-revoked cert still read back as valid.
        self._store.revoke_relationship(cert_id)
        self._store.revoke_relationships_for_peer(peer_did)
        # Write a durable pod tombstone so the revocation survives a SQLite cold
        # start / DID rotation and is the authority on restore (harasser stays out).
        asyncio.create_task(self._sync_revocation_to_pod(cert_id, peer_did))

    async def _handle_contact_removed_relay(self, data: dict) -> tuple[str, str]:
        """A contact's gateway says they removed us. End the relationship on this
        side too (same revocation as a local remove, so cold start and pod import
        keep it ended), fail what is still queued for them, and tell the owner.

        Only a relationship made before the signed removal time is ended: a
        relationship from a later re-add is never touched by an old notice."""
        from_webid = data.get("from_webid", "")
        rel = self._authorized_relationship(from_webid) if from_webid else None
        if not rel or not self._store:
            return "200 OK", '{"status":"received"}'
        cert_dict, our_cert_id = rel
        try:
            removed_at = datetime.fromisoformat(
                str(data.get("timestamp", "")).replace("Z", "+00:00")).timestamp()
        except Exception:
            return "200 OK", '{"status":"received"}'
        try:
            created_at = float(cert_dict.get("created_at") or 0)
        except (TypeError, ValueError):
            created_at = 0.0
        if created_at > removed_at:
            return "200 OK", '{"status":"received"}'
        owner = ""
        try:
            owner = self._store.get_relationship_owner(from_webid) or ""
        except Exception:
            pass
        self._revoke_contact_state(our_cert_id, from_webid)
        try:
            for relay in self._store.take_pending_relays_to(from_webid):
                await self._fail_queued_relay(relay, "contact removed")
        except Exception:
            logger.debug("failing relays queued for removed contact failed", exc_info=True)
        await self._send_to_identity(owner or self._own_gateway_did(), json.dumps({
            "type": "contact_removed_by_peer",
            "cert_id": our_cert_id,
            "peer_did": from_webid,
        }))
        return "200 OK", '{"status":"ok"}'

    async def _handle_revoke_contact(self, websocket, data: dict) -> None:
        """R12.3.1 — Mark a contact's cert as revoked, update in-memory set, broadcast event."""
        cert_id = data.get("cert_id", "")
        caller_webid = self._client_webids.get(websocket, "")
        if not cert_id or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "cert_id required"}))
            return
        cert_dict = self._store.get_relationship_by_cert_id(cert_id)
        if not cert_dict:
            await websocket.send(json.dumps({"type": "error", "message": "cert_not_found"}))
            return
        peer_did = cert_dict.get("peer_did", "")
        self._revoke_contact_state(cert_id, peer_did)
        # Tell the peer's gateway, so their side ends the relationship too instead
        # of queueing DMs our gateway now refuses. Queued for retry while the peer
        # gateway is down; the removal time lets the receiver ignore a notice for
        # a relationship made after it (a later re-add).
        if peer_did and not self._sockets_for(peer_did):
            _pg = self._resolve_peer_gateway(peer_did)
            if _pg:
                asyncio.create_task(self._relay_ephemeral(_pg, {
                    "content_type": "contact_removed",
                    "from_webid": self._own_gateway_did(),
                    "to_webid": peer_did,
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                }))
        # Scope to the revoker's OWN identity (all their devices, so each purges
        # the contact + cached DM plaintext) rather than telling every session on
        # the gateway that this user revoked this peer (a relationship-metadata
        # leak on a shared gateway). Fall back to broadcast if the caller isn't
        # identified — single-user-safe (their own sessions only).
        _revoke_event = {
            "type": "contact_revoked",
            "cert_id": cert_id,
            "peer_did": peer_did,
        }
        if caller_webid:
            await self._send_to_identity(caller_webid, json.dumps(_revoke_event))
        else:
            await self.broadcast(_revoke_event)

    def _build_discovery_data(self) -> dict:
        """Build the /.well-known/proxion discovery payload."""
        import pathlib as _pl
        from .didkey import pub_key_to_did as _p2d
        from .pop import fingerprint as _fp
        gw_did = _p2d(self.agent.identity_pub_bytes)
        _gw_version = _read_version_txt()
        # Report what registration enforces (a wildcard bind and a live tunnel
        # both require auth), not a separate guess at it.
        _require_auth_flag = self._auth_enforced()
        data = {
            "proxion_version": "0.1",
            "gateway_version": _gw_version,
            "did": gw_did,
            "gateway_url": self._ws_public_url(),
            "gateway_http_url": self._gateway_http_url(),
            "proxion_address": self._proxion_address(),
            "require_auth": _require_auth_flag,
            "fingerprint": _fp(self.agent.identity_pub_bytes),
        }
        if not self.config.public_url:
            data["nat_warning"] = True
        data["upnp_mapped"] = self.config.upnp_mapped
        data["local_ip"]    = getattr(self, "_local_ip", "127.0.0.1")
        data["local_port"]  = self.config.http_port or 8080
        if self.dm_clients and self._pod_url:
            data["pod_url"] = self._pod_url
        if self._store:
            # The gateway's seal key, never a browser key registered under gw_did.
            own_x25519 = getattr(self, "_own_x25519_pub_b64", None) or self._store.get_gateway_seal_key(gw_did)
            if own_x25519:
                data["x25519_pub"] = own_x25519
            dn = self._store.get_display_name(gw_did)
            if dn:
                data["display_name"] = dn
        # This gateway accepts and forwards the post-quantum ratchet fields.
        data["pq_dm_fields"] = 1
        return data

    def _make_ssl_context(self):
        """Build and return an SSLContext from config, or None if no certs configured."""
        if self.config.ssl_certfile and self.config.ssl_keyfile:
            import ssl
            from .network import hybrid_tls_available, make_server_tls_context
            if not hybrid_tls_available():
                logger.warning("TLS key exchange is classical only: %s predates OpenSSL 3.5", ssl.OPENSSL_VERSION)
            return make_server_tls_context(self.config.ssl_certfile, self.config.ssl_keyfile)
        return None

    def _ws_public_url(self) -> str:
        """Return the public WebSocket URL for this gateway."""
        tls_on = bool(self.config.ssl_certfile and self.config.ssl_keyfile)
        if self.config.public_url:
            url = self.config.public_url
            # When this gateway terminates TLS, the web UI is served over https and
            # a secure page cannot open an insecure ws:// socket (browsers block it
            # as mixed content). An explicit ws:// public_url in that case can never
            # connect, so upgrade it to wss://. (Reverse-proxy setups terminate TLS
            # upstream and leave ssl_certfile unset, so they're untouched.)
            if tls_on and url.startswith("ws://"):
                url = "wss://" + url[len("ws://"):]
            return url
        scheme = "wss" if tls_on else "ws"
        # Use 127.0.0.1 (not "localhost") when binding to all interfaces — on Windows,
        # "localhost" resolves to ::1 (IPv6) first but the server only binds IPv4 (0.0.0.0),
        # causing the browser WebSocket to get connection-refused before falling back.
        host = self.config.host if self.config.host != "0.0.0.0" else "127.0.0.1"
        return f"{scheme}://{host}:{self.config.port}"

    @staticmethod
    def _is_trusted_origin(origin: bytes, http_port: int, peer_ip: str = "") -> bool:
        """Return True if the HTTP Origin header is local/Tauri (trusted for sensitive endpoints).

        b"null" is NOT trusted — browsers send it from sandboxed iframes and it is
        trivially forgeable.  An absent Origin header is only trusted when the TCP
        connection comes from a loopback address (127.0.0.1 or ::1); a remote peer
        with no Origin header is not trusted (closes the curl-from-LAN bypass).
        peer_ip="" means the caller did not provide an IP (test / internal context);
        treat as loopback for backward compatibility.
        """
        if peer_ip not in ("", "127.0.0.1", "::1"):
            # A local Origin from a non-loopback (or reverse-proxied) peer is
            # forged: the gateway's own page and the desktop webview connect
            # from loopback.
            return False
        if not origin:
            return True
        o = origin.decode("utf-8", errors="replace").lower().rstrip("/")
        return o in ProxionGateway._local_origins(http_port)

    @staticmethod
    def _local_origins(http_port: int) -> list:
        """Browser Origins of the gateway's own page and the desktop webview.

        Both schemes are listed: with PROXION_SSL_CERT set the page is served
        over https on the same loopback port, and only this process can serve it.
        """
        return [
            f"http://127.0.0.1:{http_port}",
            f"http://localhost:{http_port}",
            f"https://127.0.0.1:{http_port}",
            f"https://localhost:{http_port}",
            "tauri://localhost",
            "https://tauri.localhost",
        ]

    def _has_authenticated_client_ip(self, peer_ip: str) -> bool:
        """Whether an authenticated WS client is connected from *peer_ip*.

        Binds an otherwise-unauthenticated HTTP GET (TURN credentials, profile,
        operational status) to a real actor when auth is enforced: the browser
        that drives a call has already registered over the WebSocket from the
        same address, while an anonymous remote caller has not. When auth is
        enforced ``_client_webids`` holds only proven identities (see
        _auth_enforced). Empty peer_ip (test/internal caller) is treated as
        present so in-process callers keep working.
        """
        if not peer_ip:
            return True
        for ws in list(self._client_webids):
            addr = getattr(ws, "remote_address", None)
            if isinstance(addr, (tuple, list)) and addr and addr[0] == peer_ip:
                return True
        return False

    def _http_actor_ok(self, origin_header: bytes, http_port: int, peer_ip: str = "",
                       trust_ip: Optional[str] = None) -> bool:
        """Whether a sensitive, otherwise-unauthenticated HTTP GET may return its
        full body: the caller is a trusted (local/desktop) origin, or an
        authenticated WS actor is connected from the same address. Only consulted
        when auth is enforced; loopback single-user dev skips the gate entirely.
        *trust_ip* is the address used for the local-origin check (it differs
        from *peer_ip* for a reverse-proxied request)."""
        return (self._is_trusted_origin(origin_header, http_port,
                                        peer_ip if trust_ip is None else trust_ip)
                or self._has_authenticated_client_ip(peer_ip))

    def _serialize_tunnel(self) -> "asyncio.Lock":
        """Lock guarding tunnel start/stop transitions.

        Lazily created so a bare ProxionGateway (tests built with __new__) still
        works even though it skipped __init__."""
        lock = getattr(self, "_tunnel_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._tunnel_lock = lock
        return lock

    _TUNNEL_CONTROL_COMMANDS = frozenset({"start_tunnel", "stop_tunnel"})

    def _is_tunnel_owner(self, websocket) -> bool:
        """Whether *websocket* may control or read the public tunnel.

        Opening, closing, or reading the tunnel exposes or reveals the whole
        gateway's public reach, so it is owner-only. The owner is proven one of
        three ways:

        * its registered identity is the gateway's own account DID (the
          meaningful check whenever auth is enforced, which a live tunnel forces
          on, so it holds even over the tunnel where cloudflared collapses
          peer_ip to loopback), or
        * its registered identity is a recorded owner (_gateway_owner.py) and
          this socket proved it with the auth challenge, or
        * it is a genuine loopback connection while auth is NOT enforced
          (loopback single-user dev, where the browser registers under its own
          session DID, not the account DID). A live tunnel forces auth on, so
          this branch never trusts a remote caller arriving over the tunnel."""
        # The connection that opened the live tunnel passed this check before
        # auth was forced on; it stays the owner for its lifetime so it can
        # still stop the tunnel it started. A new connection gets no such pass.
        tunnel_ws = getattr(self, "_tunnel_owner_ws", None)
        if tunnel_ws is not None and websocket is tunnel_ws and self._tunnel_active():
            return True
        return self._owner_by_did_or_local(websocket)

    def _is_pod_owner_socket(self, websocket) -> bool:
        """Whether *websocket* is the gateway owner, for owner-only features such
        as the pod bridge: a registered connection that is the gateway's own
        account DID (proven whenever auth is enforced), or, while auth is NOT
        enforced (the desktop app on loopback, where the browser registers under
        its own session DID), a genuine non-proxied loopback connection. A public
        deployment or a live tunnel never takes the loopback branch."""
        if (not self._client_webids.get(websocket, "")
                or self._session_device_did.get(websocket) in self._revoked_dids):
            return False
        return self._owner_by_did_or_local(websocket)

    def _owner_by_did_or_local(self, websocket) -> bool:
        try:
            owner_did = self._own_gateway_did()
        except Exception:
            owner_did = ""
        caller = self._client_webids.get(websocket, "")
        if owner_did and caller == owner_did:
            return True
        # A recorded owner identity, proven on this socket.
        if self._is_persisted_owner(websocket):
            return True
        if not self._auth_enforced():
            # A reverse proxy also connects from loopback; its callers are remote.
            if self._ws_is_proxied(websocket) or self._public_deployment():
                return False
            ip = (self._session_meta.get(websocket) or {}).get("ip_addr", "")
            return ip in ("", "127.0.0.1", "::1", "localhost", "unknown")
        return False

    def _is_owner_account(self, websocket, identity: str) -> bool:
        """Whether *identity*, registered on *websocket*, is the gateway owner's account.

        A session that passes _is_tunnel_owner is the owner, and its account is
        recorded in the store (_remember_owner). A later session proven (by the
        auth challenge or a delegation cert) to be one of those accounts is the
        owner too, in this run or after a restart: that is how the owner's
        linked device, reaching the gateway over a tunnel with auth forced on,
        is told apart from a guest account."""
        if self._is_tunnel_owner(websocket):
            if identity:
                self._remember_owner(identity, "local")
            return True
        return False

    def _tunnel_active(self) -> bool:
        """Whether the app-managed public tunnel (cloudflared) is live.

        start_tunnel sets ``self._tunnel``; stop_tunnel and a failed start clear it
        back to None. cloudflared proxies from 127.0.0.1, so while the tunnel is up
        a remote caller reaches the HTTP server with peer_ip=127.0.0.1 and (with no
        Origin header) passes _is_trusted_origin — loopback trust is meaningless.
        The identity recovery/backup endpoints consult this so they do not hand the
        owner's keys to an anonymous remote caller over the tunnel."""
        return getattr(self, "_tunnel", None) is not None

    # Headers a reverse proxy (Caddy, nginx, cloudflared, ...) adds when it
    # forwards a request. A browser or the desktop webview talking straight to
    # the loopback port never sends them.
    _PROXY_HEADERS = ("x-forwarded-for", "x-forwarded-host", "x-real-ip",
                      "forwarded", "cf-connecting-ip", "true-client-ip")
    _LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1", "tauri.localhost")

    @staticmethod
    def _host_only(host: str) -> str:
        """Strip the port (and IPv6 brackets) from a Host header value."""
        host = (host or "").strip().lower()
        if host.startswith("["):
            return host[1:].split("]", 1)[0]
        if host.count(":") == 1:
            return host.split(":", 1)[0]
        return host

    def _request_is_proxied(self, get_header) -> bool:
        """Whether a request reached us through a reverse proxy.

        *get_header* maps a lowercase header name to its value (str/bytes) or a
        falsy value. Behind Caddy/nginx/cloudflared every request arrives from
        127.0.0.1 with no Origin, so the loopback peer address says nothing about
        who is calling. A forwarding header, or a Host that is not a loopback name
        or the configured bind address, marks the caller as remote."""
        for name in self._PROXY_HEADERS:
            if get_header(name):
                return True
        raw_host = get_header("host")
        if not raw_host:
            return False
        if isinstance(raw_host, bytes):
            raw_host = raw_host.decode("utf-8", errors="replace")
        host = self._host_only(raw_host)
        if host in self._LOOPBACK_HOSTS:
            return False
        bind = ((getattr(self, "config", None) and self.config.host) or "").lower()
        if bind and bind not in ("0.0.0.0", "::") and host == bind:
            return False
        return True

    def _http_request_is_proxied(self, headers_raw: dict) -> bool:
        """_request_is_proxied for the HTTP server's lowercase-bytes header map."""
        return self._request_is_proxied(lambda n: headers_raw.get(n.encode(), b""))

    def _ws_is_proxied(self, websocket) -> bool:
        """_request_is_proxied for a WebSocket's opening handshake."""
        headers = None
        req = getattr(websocket, "request", None)
        if req is not None:
            headers = getattr(req, "headers", None)
        if headers is None:
            headers = getattr(websocket, "request_headers", None)
        if headers is None or not hasattr(headers, "get"):
            return False
        # This is a synchronous handshake check. An async header adapter cannot
        # establish direct-loopback trust and must not create an unawaited call.
        if inspect.iscoroutinefunction(headers.get):
            return True
        try:
            return self._request_is_proxied(lambda n: headers.get(n))
        except Exception:
            return False

    def _public_deployment(self) -> bool:
        """Whether the operator configured a public URL that names a real host.

        A reverse proxy can be set up so it adds no forwarding header and rewrites
        Host to the upstream (nginx's default ``proxy_pass``), which makes a remote
        request look exactly like a local one. A configured public hostname is the
        signal that this gateway is reachable that way, so loopback is not trusted
        as the owner and the sensitive endpoints need the provisioned token.
        Loopback or private-IP public URLs (tests, LAN) and UPnP-mapped URLs (direct
        exposure, where the peer address is real) do not count. The app tunnel is
        handled separately by _tunnel_active."""
        if os.environ.get("PROXION_UPNP_MAPPED") == "1":
            return False
        cfg = getattr(self, "config", None)
        if cfg is None:
            return False
        if self._tunnel_active():
            urls = [getattr(self, "_tunnel_prev_public_url", None),
                    getattr(cfg, "http_public_url", None)]
        else:
            urls = [getattr(cfg, "public_url", None), getattr(cfg, "http_public_url", None)]
        import ipaddress as _ipa
        from urllib.parse import urlsplit as _us
        for url in urls:
            if not url:
                continue
            try:
                host = (_us(url).hostname or "").lower()
            except ValueError:
                continue
            if not host or host in self._LOOPBACK_HOSTS:
                continue
            try:
                ip = _ipa.ip_address(host)
            except ValueError:
                return True   # a DNS name: reachable through whatever serves it
            if not (ip.is_loopback or ip.is_private or ip.is_link_local):
                return True
        return False

    def _allowed_ws_origins(self) -> list:
        """Build the WebSocket handshake Origin allowlist.

        WebSocket is exempt from the same-origin policy, so without an allowlist
        any browser page (including http://evil.com) could complete the handshake
        and drive the gateway. A missing Origin header (None) is always allowed:
        gateway-to-gateway federation peers and non-browser/CLI clients send no
        Origin and are authenticated afterwards by the normal require_auth/cert
        path. Browser Origins are restricted to the same set trusted by
        _is_trusted_origin (local build + desktop webview).

        PROXION_ALLOWED_ORIGINS overrides the browser allowlist; None is still
        appended so federation peers keep connecting.
        """
        http_port = self.config.http_port or 8080
        env = os.environ.get("PROXION_ALLOWED_ORIGINS", "")
        explicit = [o.strip() for o in env.split(",") if o.strip()]
        if explicit:
            return explicit + [None]
        return self._local_origins(http_port) + [None]

    @staticmethod
    def _redact_dict(data: dict, keys: set = None) -> dict:
        """Return a copy of *data* with sensitive keys replaced by '<redacted>'."""
        if keys is None:
            keys = {"passphrase", "token", "secret", "secret_token", "bearer", "authorization",
                    "password", "key", "private_key", "webhook_token"}
        return {
            k: "<redacted>" if k.lower() in keys else v
            for k, v in data.items()
        }

    # _serve_http: moved to _gateway_http.py (HttpEndpointsMixin).

    async def _handle_voice_signal_relay(self, data: dict) -> tuple[str, str]:
        """Handle an inbound voice signal relayed from a peer gateway.

        Delivers immediately to the target's WebSocket; never queued.
        """
        to_webid = data.get("to_webid", "")
        from_webid = data.get("from_webid", "")
        signal_type = data.get("signal_type", "")
        signal_data = data.get("signal_data") or {}
        session_id = data.get("session_id", "")

        if not to_webid or not signal_type:
            return "400 Bad Request", '{"error":"missing voice signal fields"}'

        # Anti-spoof: only accept a voice signal from a peer the recipient has a
        # relationship with, or one destined for a member of a voice channel whose
        # participants include the SIGNING gateway. from_webid here is the sending
        # GATEWAY did (voice_signal is self-signed, envelope-verified at dispatch),
        # so the channel check compares it against the channel's participant gateway
        # dids (recorded from signed joins) — this authorizes group-call signaling
        # between co-members who aren't direct friends. Otherwise any gateway could
        # spam voice invites at any webid and spoof the caller.
        if self._store and from_webid:
            _related = bool(self._store.get_relationship_by_did(from_webid))
            _co_channel = any(
                to_webid in ch.get("members", {}) and from_webid in ch.get("gateway_dids", set())
                for ch in self._voice_channels.values()
            )
            if not (_related or _co_channel):
                return "202 Accepted", '{"status":"ignored"}'
            # Relationship-gated signals deliver to the relationship OWNER, never
            # the wire's to_webid: on a multi-account gateway a contact of user X
            # must not push spoofed call signals at user Y by naming Y. The
            # co-channel path is bounded by channel membership, so it keeps to_webid.
            if _related and not _co_channel:
                _owner = self._store.get_relationship_owner(from_webid) or ""
                if _owner:
                    to_webid = _owner
            if from_webid in getattr(self, "_revoked_dids", set()) or self._is_blocked_for(to_webid, from_webid):
                return "202 Accepted", '{"status":"ignored"}'

        # A 1:1 call this gateway placed: track it from the far side's signals. The
        # answer marks it connected (the redial throttle and the unanswered-ring
        # expiry key off that) and a hangup ends it here too.
        _sess = self._voice_sessions.get(session_id) if session_id else None
        if _sess and from_webid and _sess.get("target_webid") == from_webid:
            if signal_type == "answer":
                _sess["answered"] = True
            elif signal_type == "hangup":
                self._voice_sessions.pop(session_id, None)
                if _sess.get("answered"):
                    from ._gateway_voice import _voice_invite_ts
                    _voice_invite_ts.pop((_sess.get("caller_webid"), from_webid), None)

        target_sockets = self._sockets_for(to_webid)  # _sockets_for handles the own-identity fallback
        if not target_sockets:
            # A call offer for an offline callee on this gateway: push a missed-call
            # nudge so a closed app still learns (R82 W2).
            if signal_type == "offer":
                try:
                    asyncio.get_event_loop().run_in_executor(
                        None, self._push_missed_call, to_webid, from_webid)
                except Exception:
                    pass
                # Not 2xx, so the caller's gateway says "unavailable" right away
                # instead of letting the caller ring out for 30 seconds. Only a
                # contact gets this far (strangers got the 202 above).
                return "404 Not Found", '{"status":"offline"}'
            return "202 Accepted", '{"status":"offline"}'

        event = json.dumps({
            "type": "voice_signal",
            "signal_type": signal_type,
            "session_id": session_id,
            "from_webid": from_webid,
            "signal_data": signal_data,
        })
        delivered = False
        for ws in target_sockets:
            try:
                await ws.send(event)
                delivered = True
            except Exception:
                pass
        return ("200 OK", '{"status":"delivered"}') if delivered else ("202 Accepted", '{"status":"offline"}')

    async def _handle_room_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed room message — deliver to local members of that room."""
        room_id = data.get("room_id", "")
        from_webid = data.get("from_webid", "")
        message_id = data.get("message_id", "")
        content = data.get("content", "")
        timestamp = data.get("timestamp", "")
        display_name = data.get("from_display_name") or data.get("display_name") or from_webid[:12]

        if not room_id or not from_webid or not message_id:
            return "400 Bad Request", '{"error":"missing_room_relay_fields"}'

        # Charset guard on the id before it is broadcast/persisted — belt-and-
        # suspenders on the ingestion path so a hostile peer gateway cannot smuggle
        # markup/control characters through message_id (client-side escaping is the
        # primary XSS defense).
        import re as _re_mid
        if not _re_mid.match(r"^[A-Za-z0-9._:-]{1,128}$", message_id):
            return "400 Bad Request", '{"error":"invalid_message_id"}'

        room = self._local_rooms.get(room_id)
        if not room:
            return "404 Not Found", '{"error":"room_not_found"}'

        # Moderation enforcement (R-C1): drop relayed messages from banned/muted
        # senders. This is what makes ban/mute effective across gateways — a
        # banned user on another gateway cannot get messages into the room.
        if self._store:
            if self._store.is_room_banned(room_id, from_webid):
                return "403 Forbidden", '{"error":"sender_banned"}'
            if self._store.is_room_muted(room_id, from_webid):
                return "403 Forbidden", '{"error":"sender_muted"}'
            # Sender verification: from_webid must be a known member (local or
            # federated) of the room. Without this a peer gateway could inject a
            # message appearing "from" an arbitrary non-banned webid into a room
            # you host. This does NOT fail open on an empty member set: a
            # pod-restored room now records its creator (see _restore_rooms_from_pod),
            # and a known room with no resolvable members refuses the relay rather
            # than accepting an unverifiable sender. A departed owner's row is
            # only the route to the host, not a membership.
            _known = set(self._store.get_room_members(room_id))
            _known |= {m.get("member_did") for m in self._store.get_federated_room_members(room_id)
                       if not m.get("departed")}
            _known.discard("")
            if from_webid not in _known:
                return "403 Forbidden", '{"error":"sender_not_member"}'

        from ._gateway_http import _utc_iso
        timestamp = _utc_iso(timestamp)
        event = {
            "type": "message",
            "source": "relay",
            "room_id": room_id,
            "thread_id": room_id,
            "from_webid": from_webid,
            "from_display_name": display_name,
            "content": content,
            "timestamp": timestamp,
            "message_id": message_id,
            "own": False,
        }
        from ._gateway_http import _relay_reply_to_id
        _reply_to = _relay_reply_to_id(data)
        if _reply_to:
            event["reply_to_id"] = _reply_to
        # Persist first: members who are offline right now still need the
        # message in history when they reconnect.
        if self._store:
            self._store.save_message(
                message_id, room_id, "relay",
                from_webid, display_name, content, timestamp,
                reply_to_id=_reply_to,
            )
        delivered = False
        for ws in list(room.get("members", set())):
            try:
                await ws.send(json.dumps(event))
                delivered = True
            except Exception:
                pass

        # WebPush for members with no active socket
        _vpk  = getattr(self, "_vapid_private_pem", None)
        _vsub = getattr(self, "_vapid_subject", None)
        if self._store and _vpk and _vsub:
            _push_subs = []
            _all_member_dids = self._store.get_room_members(room_id) or []
            for _mid in _all_member_dids:
                if _mid == from_webid:
                    continue
                if self._any_socket(_mid):
                    continue  # already delivered via WebSocket
                if self._store.is_thread_muted(_mid, room_id):
                    continue  # member muted this room — no push
                _push_subs.extend(self._store.get_push_subscriptions(_mid) or [])
            # send_web_push blocks on the network (up to 10 s per subscription);
            # run it off the loop and do not hold the peer's relay reply for it.
            self._spawn_push_fanout(_push_subs, {
                "type": "message",
                "thread_id": room_id,
                "display_name": display_name,
                "room_name": room.get("name", ""),
            }, _vpk, _vsub)

        return "200 OK", '{"status":"delivered"}' if delivered else '{"status":"offline"}'

    def _authorized_relationship(self, from_webid: str):
        """Reduce an inbound relayed actor's identity to the relationship that authorizes
        it, or None. One place decides "may this relayed actor act on a DM with us", so
        every secondary-op relay handler (react/edit/delete/pin/disappear) agrees instead
        of repeating the check, which is where the R54 identity-conflation bugs lived.

        Returns (cert_dict, our_cert_id) for a known, non-revoked, non-blocked actor;
        None when there is no store, no relationship, or the actor is revoked/blocked
        (callers treat None as "accept the POST but reveal nothing"). Note the cert_id
        asymmetry: our_cert_id is OUR side's id for the relationship, not the sender's.
        See docs/IDENTITY.md.
        """
        if not self._store or not from_webid:
            return None
        cert_dict = self._store.get_relationship_by_did(from_webid)
        if not cert_dict:
            return None
        if from_webid in getattr(self, "_revoked_dids", set()):
            return None
        # Block check scoped to the LOCAL owner of this relationship (R90 B), not a
        # gateway-wide set, so one account's block does not silence another's peer.
        _owner = ""
        try:
            _owner = self._store.get_relationship_owner(from_webid) or ""
        except Exception:
            pass
        if self._is_blocked_for(_owner, from_webid):
            return None
        our_cert_id = cert_dict.get("certificate_id") or cert_dict.get("id") or ""
        return cert_dict, our_cert_id

    def _canonical_block_id(self, ident: str) -> str:
        """Normalize a block identity to ONE canonical form (the account did:key), so a
        block set by did matches a check made by pubkey hex and vice versa (R90 B). A
        did:key passes through; a bare Ed25519 pubkey hex maps to its did:key; anything
        else is returned unchanged."""
        if not ident or not isinstance(ident, str):
            return ident
        if ident.startswith("did:key:"):
            return ident
        try:
            from .didkey import pub_key_to_did
            return pub_key_to_did(bytes.fromhex(ident))
        except Exception:
            return ident

    def _is_blocked_for(self, recipient_owner: str, sender_id: str) -> bool:
        """Whether a receive-path sender is blocked FROM THE RECIPIENT'S point of view.
        The enforcement analogue of _authorized_relationship: one place decides "did this
        local owner block this sender", scoped per owner instead of a gateway-wide set.

        Checks the recipient's per-owner store blocks, then the legacy owner-less union
        file as a fallback so no pre-R90 block is ever silently dropped (that file is no
        longer written by new blocks, so it cannot leak one owner's NEW block onto another;
        it only carries legacy blocks during the deprecation window). Both sides are
        canonicalized so did vs pubkey-hex forms match. With no store, only the flat file
        remains."""
        canonical = self._canonical_block_id(sender_id)
        if self._store and recipient_owner:
            try:
                if self._store.is_blocked_by(recipient_owner, canonical):
                    return True
                # A federated peer addresses us by this gateway's did, but the local
                # account that holds the relationship (and set the block) can be
                # registered under its own session did. Check that owner too.
                if recipient_owner == self._own_gateway_did():
                    _rel_owner = self._store.get_relationship_owner(canonical) or ""
                    if (_rel_owner and _rel_owner != recipient_owner
                            and self._store.is_blocked_by(_rel_owner, canonical)):
                        return True
            except Exception:
                pass
        # Legacy union file (owner-less) + raw form, so both stored representations match.
        return self.blocklist.is_blocked(canonical) or self.blocklist.is_blocked(sender_id)

    def _dm_client_for_target(self, target_webid: str):
        """Resolve an outbound DM TARGET to the pod client that can deliver to them, or
        None. The outbound counterpart to _authorized_relationship: map target_webid ->
        relationship cert -> pod client, resolving the dm_clients key asymmetry (keyed by
        cert_id for federated peers, by webid for our own pod) in one place. Returns
        (cert_dict, cert_id, client_entry). See docs/IDENTITY.md.
        """
        # Either kind of client may deliver: a relationship client (dm_clients) or our own
        # pod (own_pod_clients). Before the R90 split both lived in dm_clients, so require
        # at least one now to preserve the original "have any client" guard.
        if not (self._store and (self.dm_clients or self.own_pod_clients) and target_webid):
            return None
        cert_dict = self._store.get_relationship_by_did(target_webid)
        if not cert_dict:
            return None
        cert_id = cert_dict.get("certificate_id")
        client_entry = self.dm_clients.get(cert_id) or self.own_pod_clients.get(target_webid)
        if not client_entry:
            return None
        return cert_dict, cert_id, client_entry

    def _any_pod_client_entry(self):
        """First available pod client entry for sites that just need SOME usable pod
        client (presence write, own SolidStore). Relationship clients first, then our own
        pod, preserving the historical single-dict insertion order after the R90 split."""
        for entry in self.dm_clients.values():
            return entry
        for entry in self.own_pod_clients.values():
            return entry
        return None

    async def _handle_dm_disappear_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed DM disappear-timer from a peer gateway. Set the timer
        on OUR cert_id so our expiry loop deletes the shared messages too."""
        from_webid = data.get("from_webid", "")
        to_webid   = data.get("to_webid", "")
        try:
            ms = max(0, int(data.get("ms", 0)))
        except (TypeError, ValueError):
            return "400 Bad Request", '{"error":"invalid_ms"}'
        # Clamp a peer-relayed timer to the same ceiling as the local setter so a
        # hostile peer gateway cannot poison our expiry sweep with an over-large ms.
        ms = min(ms, _MAX_DISAPPEAR_MS)
        if not from_webid or not to_webid:
            return "400 Bad Request", '{"error":"missing_fields"}'
        rel = self._authorized_relationship(from_webid)
        if not rel:
            return "200 OK", '{"status":"received"}'
        cert_dict, our_cert_id = rel
        # Deliver to the LOCAL owner who actually has this peer as a contact, not the
        # attacker-chosen to_webid on the wire (which could push a spurious event to a
        # different local user). Same derivation presence relay uses.
        _deliver = (self._store.get_relationship_owner(from_webid) if self._store else "") or to_webid
        if our_cert_id:
            self._note_disappear_since(our_cert_id, self._dm_disappear_timers.get(our_cert_id, 0), ms)
            self._dm_disappear_timers[our_cert_id] = ms
            if self._store:
                try:
                    self._store.set_dm_disappear_timer(our_cert_id, ms)
                except Exception:
                    pass
            await self._send_to_identity(_deliver, json.dumps({
                "type": "disappear_timer_updated", "room_id": our_cert_id, "ms": ms,
                **self._disappear_since_field(our_cert_id),
            }))
        return "200 OK", '{"status":"received"}'

    async def _handle_dm_pin_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed DM pin/unpin from a peer gateway. Persist keyed by OUR
        cert_id and deliver message_pinned/unpinned to the local recipient."""
        from_webid = data.get("from_webid", "")
        to_webid   = data.get("to_webid", "")
        message_id = data.get("message_id", "")
        action     = data.get("action", "pin")
        if not all([from_webid, to_webid, message_id]):
            return "400 Bad Request", '{"error":"missing_pin_fields"}'
        rel = self._authorized_relationship(from_webid)
        if not rel:
            return "200 OK", '{"status":"received"}'
        cert_dict, our_cert_id = rel
        # Deliver to the LOCAL owner who actually has this peer as a contact, not the
        # attacker-chosen to_webid on the wire (which could push a spurious event to a
        # different local user). Same derivation presence relay uses.
        _deliver = (self._store.get_relationship_owner(from_webid) if self._store else "") or to_webid
        if self._store and our_cert_id:
            try:
                if action == "unpin":
                    self._store.remove_pin(our_cert_id, message_id)
                else:
                    _mr = self._store.get_messages_by_ids([message_id])
                    _c = (_mr[0].get("content", "") if _mr else "")
                    self._store.save_pin(our_cert_id, message_id, from_webid, _c)
            except Exception:
                pass
        await self._send_to_identity(_deliver, json.dumps({
            "type": "unpinned" if action == "unpin" else "message_pinned",
            "thread_id": our_cert_id,
            "message_id": message_id,
        }))
        return "200 OK", '{"status":"received"}'

    async def _handle_dm_delete_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed DM delete-for-everyone from a peer gateway. Remove our
        stored copy (only if the peer authored it) and deliver message_deleted to
        the local recipient, keyed by OUR cert_id for the relationship."""
        from_webid = data.get("from_webid", "")
        to_webid   = data.get("to_webid", "")
        message_id = data.get("message_id", "")
        if not all([from_webid, to_webid, message_id]):
            return "400 Bad Request", '{"error":"missing_delete_fields"}'
        rel = self._authorized_relationship(from_webid)
        if not rel:
            return "200 OK", '{"status":"received"}'
        cert_dict, our_cert_id = rel
        # Deliver to the LOCAL owner who actually has this peer as a contact, not the
        # attacker-chosen to_webid on the wire (which could push a spurious event to a
        # different local user). Same derivation presence relay uses.
        _deliver = (self._store.get_relationship_owner(from_webid) if self._store else "") or to_webid
        # Only let a peer delete a message THEY authored (if we have it stored).
        if self._store:
            try:
                _sender = self._store.get_message_sender(message_id)
                if _sender and _sender != from_webid:
                    return "200 OK", '{"status":"received"}'
                self._store.delete_message(message_id)
            except Exception:
                pass
        await self._send_to_identity(_deliver, json.dumps({
            "type": "message_deleted",
            "thread_id": our_cert_id,
            "message_id": message_id,
        }))
        return "200 OK", '{"status":"received"}'

    async def _handle_dm_edit_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed DM edit from a peer gateway. Update our stored copy
        and deliver message_edited to the local recipient, keyed by OUR cert_id
        for the relationship (cert_id asymmetry)."""
        from_webid  = data.get("from_webid", "")
        to_webid    = data.get("to_webid", "")
        message_id  = data.get("message_id", "")
        new_content = data.get("new_content", "")
        if not all([from_webid, to_webid, message_id]) or not isinstance(new_content, str):
            return "400 Bad Request", '{"error":"missing_edit_fields"}'
        if len(new_content.encode("utf-8")) > 16_384:
            return "400 Bad Request", '{"error":"content_too_large"}'
        # E2E-sealed edit: new_content is ratchet ciphertext; forward the header.
        from .command_validation import sealed_fields, sealed_header, SEALED_KEYS, SEALED_PQ_KEYS
        _sealed = sealed_fields({**{k: data.get(k) for k in (*SEALED_KEYS, *SEALED_PQ_KEYS) if k in data},
                                 "content": new_content})
        if _sealed is None:
            return "400 Bad Request", '{"error":"invalid_e2e_fields"}'
        rel = self._authorized_relationship(from_webid)   # no relationship/revoked → no reveal
        if not rel:
            return "200 OK", '{"status":"received"}'
        cert_dict, our_cert_id = rel
        # Deliver to the LOCAL owner who actually has this peer as a contact, not the
        # attacker-chosen to_webid on the wire (which could push a spurious event to a
        # different local user). Same derivation presence relay uses.
        _deliver = (self._store.get_relationship_owner(from_webid) if self._store else "") or to_webid
        # Only let a peer edit a message THEY authored (mirror the delete relay).
        # update_message is a global UPDATE by message_id, so without this any
        # friended peer could rewrite ANY stored message's content by id.
        if self._store:
            try:
                _sender = self._store.get_message_sender(message_id)
                if _sender and _sender != from_webid:
                    return "200 OK", '{"status":"received"}'
                self._store.update_message(message_id, new_content,
                                           edited_at=datetime.now(timezone.utc).isoformat())
            except Exception:
                pass
        await self._send_to_identity(_deliver, json.dumps({
            "type": "message_edited",
            "thread_id": our_cert_id,
            "message_id": message_id,
            "new_content": new_content,
            "from_webid": from_webid,
            **sealed_header(_sealed),
        }))
        return "200 OK", '{"status":"received"}'

    async def _handle_dm_reaction_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed DM reaction add/remove from a peer gateway. Deliver a
        reaction_added/removed to the local recipient, keyed by OUR cert_id for
        the relationship (the sender's thread_id is their cert_id — the cert_id
        asymmetry — so we map from_webid -> our cert via get_relationship_by_did)."""
        from_webid = data.get("from_webid", "")
        to_webid   = data.get("to_webid", "")
        message_id = data.get("message_id", "")
        emoji      = data.get("emoji", "")
        action     = data.get("action", "add")
        if not all([from_webid, to_webid, message_id, emoji]):
            return "400 Bad Request", '{"error":"missing_reaction_fields"}'
        # E2E-sealed reaction: emoji is an opaque token, the header maps it.
        from .command_validation import sealed_fields
        _sealed = sealed_fields(data, max_content=1024)
        if _sealed is None:
            return "400 Bad Request", '{"error":"invalid_e2e_fields"}'
        # Anti-spoof: only accept reactions from a peer we hold a relationship
        # with. Unknown/revoked/blocked senders are silently accepted (200, no
        # block-reveal) but not delivered — matching the relay block-enforcement model.
        rel = self._authorized_relationship(from_webid)
        if not rel:
            return "200 OK", '{"status":"received"}'
        cert_dict, our_cert_id = rel
        # Deliver to the LOCAL owner who actually has this peer as a contact, not the
        # attacker-chosen to_webid on the wire (which could push a spurious event to a
        # different local user). Same derivation presence relay uses.
        _deliver = (self._store.get_relationship_owner(from_webid) if self._store else "") or to_webid
        if self._store and our_cert_id:
            try:
                if action == "remove":
                    self._store.remove_reaction(our_cert_id, message_id, emoji, from_webid)
                else:
                    self._store.save_reaction(our_cert_id, message_id, emoji, from_webid)
            except Exception:
                pass
        event = json.dumps({
            "type": "reaction_removed" if action == "remove" else "reaction_added",
            "thread_id": our_cert_id,
            "message_id": message_id,
            "emoji": emoji,
            "from_webid": from_webid,
            **_sealed,
        })
        await self._send_to_identity(_deliver, event)
        return "200 OK", '{"status":"received"}'

    async def _handle_room_reaction_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed reaction add/remove — deliver to local room members."""
        room_id    = data.get("room_id", "")
        message_id = data.get("message_id", "")
        emoji      = data.get("emoji", "")
        from_webid = data.get("from_webid", "")
        action     = data.get("action", "add")
        if not all([room_id, message_id, emoji, from_webid]):
            return "400 Bad Request", '{"error":"missing_reaction_fields"}'
        room = self._local_rooms.get(room_id)
        if not room:
            return "404 Not Found", '{"error":"room_not_found"}'
        # Moderation enforcement (R-C1): banned/muted senders cannot react.
        if self._store and (self._store.is_room_banned(room_id, from_webid)
                            or self._store.is_room_muted(room_id, from_webid)):
            return "403 Forbidden", '{"error":"sender_moderated"}'
        # Membership re-check (mirrors _handle_room_relay): a removed (non-banned)
        # federated member must not still land reactions in a room they left. Fail
        # open only when we have NO membership records at all, so a legit member
        # whose federation join wasn't tracked isn't dropped.
        if self._store:
            _known = set(self._store.get_room_members(room_id))
            _known |= {m.get("member_did") for m in self._store.get_federated_room_members(room_id)
                       if not m.get("departed")}
            _known.discard("")
            if _known and from_webid not in _known:
                return "403 Forbidden", '{"error":"sender_not_member"}'
        if self._store:
            if action == "add":
                self._store.save_reaction(room_id, message_id, emoji, from_webid)
            else:
                self._store.remove_reaction(room_id, message_id, emoji, from_webid)
        event_type = "reaction_added" if action == "add" else "reaction_removed"
        event = json.dumps({
            "type": event_type,
            "thread_id": room_id,
            "message_id": message_id,
            "emoji": emoji,
            "from_webid": from_webid,
        })
        for ws in list(room.get("members", set())):
            try:
                await ws.send(event)
            except Exception:
                pass
        return "200 OK", '{"status":"ok"}'

    async def _handle_room_moderation_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed moderation action (R-C1) — apply locally and notify members.

        Lets a ban/mute issued on the host gateway propagate to federated member
        gateways so they enforce and display it consistently.
        """
        room_id = data.get("room_id", "")
        action  = data.get("action", "")
        target  = data.get("webid", "")
        caller  = data.get("from_webid", "")
        if not room_id or not action or not target or not self._store:
            return "400 Bad Request", '{"error":"missing_moderation_fields"}'
        # Authz: the moderation action must come from the room's owner or an
        # admin. Without this ANY gateway reaching /relay could ban legit members
        # or UNBAN a banned user (defeating moderation) in a room you host. The
        # local mod path checks admin before relaying; the receiver must re-verify.
        _room = self._local_rooms.get(room_id)
        _owner = _room.get("creator_webid") if _room else None
        # A member on another gateway leaving a room hosted here. Self-signed by
        # the member (the dispatch already checked their gateway binding).
        if action == "leave" and _room:
            if (target != caller or not self._room_is_hosted_here(room_id)
                    or not self._member_gateways(room_id, caller)):
                return "403 Forbidden", '{"error":"not_authorized_to_moderate"}'
            _home = self._member_gateways(room_id, caller)
            self._store.remove_room_member(room_id, caller)
            self._store.delete_room_role(room_id, caller)
            self._drop_ownership_offer(room_id, caller)
            await self._send_room_event(_room, {
                "type": "room_member_left", "room_id": room_id, "webid": caller})
            self._relay_room_moderation(room_id, "member_left", caller, _owner or "",
                                        exclude_gateways=_home)
            return "200 OK", '{"status":"ok"}'
        # Membership and room lifecycle news from the host of a room mirrored
        # here: only the owner's gateway speaks for these.
        if action in ("member_joined", "member_left", "delete_room", "owner_changed") and _room:
            # The host's key recorded at join speaks for the room whoever owns
            # it now; a mirror without one falls back to the owner's identity.
            _from_host = (self._relay_room_host_vouches(
                room_id, caller, data.get("relay_sig_did", ""))
                if self._room_host_key_known(room_id) else caller == _owner)
            if not caller or not _from_host or self._room_is_hosted_here(room_id):
                return "403 Forbidden", '{"error":"not_authorized_to_moderate"}'
            if action == "owner_changed":
                if target != _owner:
                    _host = self._room_host_gateway(room_id)
                    if not _host or self._relay_identity_is_local(target, room_id):
                        return "200 OK", '{"status":"ok"}'
                    if not self._member_gateways(room_id, target):
                        self._store.add_federated_room_member(room_id, target, _host)
                    _room["creator_webid"] = target
                    self._store.update_room_creator(room_id, target)
                    await self._send_room_event(_room, {
                        "type": "ownership_transferred", "room_id": room_id,
                        "new_owner_did": target,
                        "new_owner_name": self._store.get_display_name(target) or target[:12]})
                return "200 OK", '{"status":"ok"}'
            if action == "delete_room":
                await self._drop_mirror_room(room_id, {
                    "type": "room_deleted", "room_id": room_id,
                    "room_name": _room.get("name", "")})
                return "200 OK", '{"status":"ok"}'
            if target == _owner or self._relay_identity_is_local(target, room_id):
                # The owner's row is how this mirror reaches the host: keep it,
                # marked departed so member lists leave the owner out.
                if action == "member_left" and target == _owner:
                    self._store.set_federated_member_departed(room_id, target, True)
                    await self._send_room_event(_room, {
                        "type": "room_member_left", "room_id": room_id, "webid": target})
                elif action == "member_joined" and target == _owner and any(
                        m.get("member_did") == target and m.get("departed")
                        for m in self._store.get_federated_room_members(room_id)):
                    self._store.set_federated_member_departed(room_id, target, False)
                    _dn = str(data.get("display_name") or "").strip()[:64]
                    if _dn:
                        self._store.save_display_name(target, _dn)
                    await self._send_room_event(_room, {
                        "type": "room_member_joined", "room_id": room_id,
                        "name": _room.get("name", ""), "webid": target,
                        "display_name": _dn or self._store.get_display_name(target) or target[:12],
                        "federated": True})
                return "200 OK", '{"status":"ok"}'
            if action == "member_joined":
                _host = self._room_host_gateway(room_id)
                if not _host or self._store.is_room_banned(room_id, target):
                    return "200 OK", '{"status":"ok"}'
                from ._gateway_rooms import _MAX_ROOM_MEMBERS
                if not self._store.add_federated_room_member(
                        room_id, target, _host, max_members=_MAX_ROOM_MEMBERS):
                    return "200 OK", '{"status":"ok"}'
                _dn = str(data.get("display_name") or "").strip()[:64]
                if _dn:
                    self._store.save_display_name(target, _dn)
                await self._send_room_event(_room, {
                    "type": "room_member_joined", "room_id": room_id,
                    "name": _room.get("name", ""), "webid": target,
                    "display_name": _dn or target[:12], "federated": True})
            else:
                self._store.remove_federated_room_member(room_id, target)
                await self._send_room_event(_room, {
                    "type": "room_member_left", "room_id": room_id, "webid": target})
            return "200 OK", '{"status":"ok"}'
        # A granted admin must ALSO be a current member — a role row alone
        # survives removal, so an ex-admin whose role row persists must not keep
        # moderation authority. Mirrors the local _check_room_permission("admin").
        _is_admin = (bool(caller)
                     and self._store.get_room_role(room_id, caller) == "admin"
                     and caller in self._store.get_room_members(room_id))
        # An owner who left keeps creator_webid (the route to the host) but no
        # authority: see _room_owner.
        _acting_owner = self._room_owner(room_id)
        if not caller or (caller != _acting_owner and not _is_admin):
            return "403 Forbidden", '{"error":"not_authorized_to_moderate"}'
        if action == "ban":
            self._store.ban_room_member(room_id, target, caller, str(data.get("reason", "")))
            evt = {"type": "member_banned", "room_id": room_id, "webid": target,
                   "reason": data.get("reason", "")}
        elif action == "unban":
            self._store.unban_room_member(room_id, target)
            evt = {"type": "member_unbanned", "room_id": room_id, "webid": target}
        elif action == "mute":
            self._store.mute_room_member(room_id, target, caller, data.get("expires_at"))
            evt = {"type": "member_muted", "room_id": room_id, "webid": target,
                   "expires_at": data.get("expires_at")}
        elif action == "unmute":
            self._store.unmute_room_member(room_id, target)
            evt = {"type": "member_unmuted", "room_id": room_id, "webid": target}
        elif action == "kick":
            if target == _owner:
                return "403 Forbidden", '{"error":"not_authorized_to_moderate"}'
            evt = {"type": "member_kicked", "room_id": room_id, "webid": target}
        elif action in ("pin", "unpin"):
            # Pinning is owner-only, as on the host.
            _mid = str(data.get("message_id") or "")
            if caller != _acting_owner:
                return "403 Forbidden", '{"error":"not_authorized_to_moderate"}'
            import re as _re_pin
            if not _re_pin.fullmatch(r"[A-Za-z0-9._:-]{1,128}", _mid):
                return "400 Bad Request", '{"error":"invalid_message_id"}'
            if action == "pin":
                _rows = self._store.get_messages_by_ids([_mid])
                self._store.save_pin(room_id, _mid, caller,
                                     _rows[0].get("content", "") if _rows else "")
                evt = {"type": "message_pinned", "message_id": _mid, "thread_id": room_id}
            else:
                self._store.remove_pin(room_id, _mid)
                evt = {"type": "unpinned", "message_id": _mid, "thread_id": room_id}
        else:
            return "400 Bad Request", '{"error":"unknown_moderation_action"}'
        if action in ("ban", "kick"):
            # Our own user was removed from a room hosted elsewhere: tell them
            # and stop mirroring it once nobody here is left in it.
            if not self._room_is_hosted_here(room_id) and self._relay_identity_is_local(
                    target, room_id) and target != _owner:
                await self._evict_from_mirror(room_id, target, action == "ban")
                if room_id not in self._local_rooms:
                    return "200 OK", '{"status":"ok"}'
            elif action == "kick":
                self._store.remove_federated_room_member(room_id, target)
        room = self._local_rooms.get(room_id)
        if room:
            payload = json.dumps(evt)
            for ws in list(room.get("members", set())):
                try:
                    await ws.send(payload)
                except Exception:
                    pass
        return "200 OK", '{"status":"ok"}'

    async def _send_room_event(self, room: dict, event: dict) -> None:
        payload = json.dumps(event)
        for ws in list(room.get("members", set())):
            try:
                await ws.send(payload)
            except Exception:
                pass

    async def _evict_from_mirror(self, room_id: str, target: str, banned: bool) -> None:
        """A local user was kicked or banned from a room hosted elsewhere."""
        room = self._local_rooms.get(room_id)
        if not room:
            return
        socks = set(self._sockets_for(target))
        for ws in socks:
            room["members"].discard(ws)
        notice = {"type": "kicked_from_room", "room_id": room_id}
        if banned:
            notice["message"] = "You were banned from this room"
        for ws in socks:
            try:
                await ws.send(json.dumps(notice))
            except Exception:
                pass
        if self._store:
            self._store.remove_room_member(room_id, target)
            self._store.delete_room_role(room_id, target)
            if not self._store.get_room_members(room_id):
                await self._drop_mirror_room(room_id, {
                    "type": "kicked_from_room", "room_id": room_id})

    async def _handle_room_edit_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed message edit — apply to local store and deliver to room members."""
        room_id     = data.get("room_id", "")
        message_id  = data.get("message_id", "")
        new_content = data.get("new_content", "")
        edited_at   = data.get("edited_at", "")
        from_webid  = data.get("from_webid", "")
        if edited_at:
            from ._gateway_http import _utc_iso
            edited_at = _utc_iso(str(edited_at)[:64])
        if not all([room_id, message_id, new_content]):
            return "400 Bad Request", '{"error":"missing_edit_fields"}'
        room = self._local_rooms.get(room_id)
        if not room:
            return "404 Not Found", '{"error":"room_not_found"}'
        # Authz: only the message's author (or the room owner) may edit it — the
        # relay path used to edit ANY message by id, letting a federated member's
        # gateway rewrite other members' messages. Mirrors the local edit check.
        # The owner-authority branch (creator editing another member's message) is
        # only honored when the signer binding was ALREADY established: a fresh
        # first-use TOFU seed claiming to be the owner must not grant it (see the
        # _relay_sender_established capture in the relay dispatch).
        if self._store:
            _sender = self._store.get_message_sender(message_id)
            _owner_authority = (self._room_owner(room_id) == from_webid
                                and bool(data.get("_relay_sender_established")))
            if _sender and _sender != from_webid and not _owner_authority:
                return "403 Forbidden", '{"error":"not_message_author"}'
            self._store.update_message(message_id, new_content, edited_at,
                                       editor_webid=from_webid)
        event = json.dumps({
            "type": "message_edited",
            "message_id": message_id,
            "thread_id": room_id,
            "new_content": new_content,
            "edited_at": edited_at,
            "has_history": True,
            "from_webid": from_webid,
        })
        for ws in list(room.get("members", set())):
            try:
                await ws.send(event)
            except Exception:
                pass
        return "200 OK", '{"status":"ok"}'

    async def _handle_room_delete_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed message delete — remove from local store and deliver to room members."""
        room_id    = data.get("room_id", "")
        message_id = data.get("message_id", "")
        from_webid = data.get("from_webid", "")
        if not room_id or not message_id:
            return "400 Bad Request", '{"error":"missing_delete_fields"}'
        room = self._local_rooms.get(room_id)
        if not room:
            return "404 Not Found", '{"error":"room_not_found"}'
        # Authz: only the message's author (or the room owner) may delete it —
        # the relay path used to delete ANY message by id (no from_webid at all),
        # letting a federated member's gateway delete others' messages. The
        # owner-authority branch is only honored when the signer binding was
        # ALREADY established, mirroring the edit relay: a fresh first-use TOFU
        # seed claiming to be the owner must not grant delete-any authority.
        if self._store and from_webid:
            _sender = self._store.get_message_sender(message_id)
            _owner_authority = (self._room_owner(room_id) == from_webid
                                and bool(data.get("_relay_sender_established")))
            if _sender and _sender != from_webid and not _owner_authority:
                return "403 Forbidden", '{"error":"not_message_author"}'
        if self._store:
            self._store.delete_message(message_id)
        event = json.dumps({
            "type": "message_deleted",
            "message_id": message_id,
            "thread_id": room_id,
        })
        for ws in list(room.get("members", set())):
            try:
                await ws.send(event)
            except Exception:
                pass
        return "200 OK", '{"status":"ok"}'

    async def _handle_presence_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed presence update — update local cache and broadcast to connected clients."""
        from_webid = data.get("from_webid", "")
        status = data.get("status", "")
        status_message = str(data.get("status_message", "") or "")[:100]
        updated_at = data.get("updated_at", "")

        if not from_webid or status not in ("online", "away", "busy", "offline"):
            return "400 Bad Request", '{"error":"invalid_presence"}'

        # Anti-spoof: only accept presence for a peer we hold a relationship
        # with. Without this, any friended gateway could inject presence for ANY
        # webid (fake a stranger online, or a contact offline). Unknown, revoked, or
        # blocked senders get 200 (no reveal) but are ignored. Same authorization
        # reduction as the secondary-op relays.
        if not self._authorized_relationship(from_webid):
            return "200 OK", '{"status":"received"}'

        self._user_presence[from_webid] = {
            "status": status,
            "status_message": status_message,
            "updated_at": updated_at,
            "last_active_at": updated_at,
        }
        _presence = {
            "type": "presence",
            "webid": from_webid,
            "status": status,
            "status_message": status_message,
            "updated_at": updated_at,
        }
        # The contact's own name rides along (signed by their gateway, bound to
        # from_webid above), so a rename on their side replaces the stored name.
        _dn = data.get("display_name")
        if isinstance(_dn, str) and _dn.strip() and self._store:
            _dn = _dn.strip()[:100]
            try:
                if self._store.get_display_name(from_webid) != _dn:
                    self._store.save_display_name(from_webid, _dn)
            except Exception:
                logger.debug("saving relayed display name failed", exc_info=True)
            _presence["display_name"] = _dn
        presence_event = json.dumps(_presence)
        # Deliver to the local user(s) who actually have this peer as a contact,
        # not every session on the gateway (a multi-user leak). Fall back to
        # broadcast only when the owner is unknown — single-user-safe.
        _owner = self._store.get_relationship_owner(from_webid) if self._store else ""
        if _owner:
            await self._send_to_identity(_owner, presence_event)
        else:
            for ws in list(self.clients):
                try:
                    await ws.send(presence_event)
                except Exception:
                    pass
        return "200 OK", '{"status":"ok"}'

    async def _handle_typing_relay(self, data: dict) -> tuple[str, str]:
        """Inbound relayed typing indicator — deliver to the local DM peer."""
        from_webid = data.get("from_webid", "")
        cert_id = data.get("cert_id", "")
        if not from_webid:
            return "400 Bad Request", '{"error":"missing_from_webid"}'
        # Anti-spoof: only accept typing from a peer we hold a relationship with,
        # so a gateway can't inject "X is typing" for arbitrary webids. Unknown,
        # revoked, or blocked senders are ignored (200, no reveal). Same authorization
        # reduction as the secondary-op relays. (Delivery logic below unchanged.)
        rel = self._authorized_relationship(from_webid)
        if not rel:
            return "200 OK", '{"status":"received"}'
        # A friend's DM: the carried cert_id is the sender's; the local browser has
        # this conversation open under OUR cert_id, so deliver it under that id to
        # the local account that holds the relationship.
        _our_cert_id = rel[1]
        if _our_cert_id and self._store:
            # The relationship's owner, or (older rows saved without one) the
            # gateway's own user. An ownerless row on a gateway that enforces auth
            # names no one, so it reaches no one instead of every session.
            _owner = self._store.get_relationship_owner(from_webid)
            if not _owner and not self._auth_enforced():
                _owner = self._own_gateway_did()
            if _owner:
                await self._send_to_identity(_owner, json.dumps(
                    {"type": "typing", "from_webid": from_webid, "cert_id": _our_cert_id}))
            return "200 OK", '{"status":"ok"}'
        # Find the local user who is in this DM thread. (Was get_dm_threads() with
        # no owner → always empty, so cross-gateway typing never delivered.)
        if self._store and cert_id:
            threads = [t for t in self._store.get_all_dm_threads() if t["thread_id"] == cert_id]
            if threads:
                # Whichever party is not the typist, by exact identity (no
                # gateway-DID spill onto every session).
                local_webid = next((w for w in (threads[0].get("peer_webid"),
                                                threads[0].get("owner_webid"))
                                    if w and w != from_webid), "")
                if local_webid:
                    sockets = self._sockets_for_exact(local_webid)
                    event = json.dumps({"type": "typing", "from_webid": from_webid, "cert_id": cert_id})
                    for ws in sockets:
                        try:
                            await ws.send(event)
                        except Exception:
                            pass
        return "200 OK", '{"status":"ok"}'

    # _handle_invite_post / _handle_invite_accept_post: moved to
    # _gateway_http.py (HttpEndpointsMixin).

    # First purge shortly after start: a gateway restarted more often than once
    # a day never reached the 24 h tick, so nothing was ever purged.
    _RETENTION_FIRST_RUN_DELAY = 300

    async def _retention_purge_loop(self) -> None:
        """Purge old logs, events and expired rows soon after start, then daily."""
        await asyncio.sleep(self._RETENTION_FIRST_RUN_DELAY)
        while True:
            if self._store:
                await asyncio.get_running_loop().run_in_executor(None, self._run_retention_purge)
            await asyncio.sleep(86400)

    def _run_retention_purge(self) -> None:
        import os as _os_rp
        try:
            audit_days = int(_os_rp.environ.get("PROXION_AUDIT_RETENTION_DAYS", "90"))
            sec_days = int(_os_rp.environ.get("PROXION_SECURITY_EVENT_RETENTION_DAYS", "90"))
            dm_session_days = int(_os_rp.environ.get("PROXION_DM_SESSION_RETENTION_DAYS", "90"))
            audit_cutoff = time.time() - audit_days * 86400
            sec_cutoff = time.time() - sec_days * 86400
            audit_purged = self._store.purge_old_audit_logs(audit_cutoff)
            sec_purged = self._store.purge_old_security_events(sec_cutoff)
            sessions_purged = self._store.prune_expired_dm_sessions(
                max_age_seconds=dm_session_days * 86400
            )
            idempotency_hours = int(_os_rp.environ.get("PROXION_IDEMPOTENCY_RETENTION_HOURS", "72"))
            idempotency_pruned = self._store.prune_expired_idempotency_ops(retention_hours=idempotency_hours)
            # Rate-limit feeder tables append on unauthenticated, IP-driven paths
            # and their windows are seconds; a 1-day cutoff keeps everything the
            # COUNT() checks need while stopping unbounded growth (disk DoS).
            _rl_cutoff = time.time() - 86400
            try:
                join_pruned = self._store.prune_room_join_attempts(_rl_cutoff)
                rl_pruned = self._store.prune_rate_limit_buckets(_rl_cutoff)
                if join_pruned or rl_pruned:
                    logger.info("Retention purge: %d join attempts, %d rate-limit buckets removed",
                                join_pruned, rl_pruned)
            except Exception as _rl_exc:
                logger.warning("Rate-limit table prune failed: %s", _rl_exc)
            # Expiring rows whose prune helpers existed but were never called,
            # plus the append-only event logs (kept as long as security events).
            for _name, _call in (
                ("dpop jti", lambda: self._store.prune_dpop_jti(_rl_cutoff)),
                ("peer attestations", self._store.prune_expired_peer_attestations),
                ("stun sessions", self._store.prune_expired_stun_sessions),
                ("trust revocations", lambda: self._store.expire_trust_revocations(time.time())),
                ("event logs", lambda: self._store.prune_event_logs(sec_cutoff)),
            ):
                try:
                    _n = _call()
                    if _n:
                        logger.info("Retention purge: %s, %d rows", _name, _n)
                except Exception as _p_exc:
                    logger.warning("Retention purge of %s failed: %s", _name, _p_exc)
            if audit_purged or sec_purged:
                logger.info("Retention purge: %d audit logs, %d security events removed",
                            audit_purged, sec_purged)
            if sessions_purged:
                logger.info("Retention purge: %d expired DM sessions removed", sessions_purged)
            if idempotency_pruned:
                logger.info("Retention purge: %d expired idempotency records removed", idempotency_pruned)
            self._metrics["audit_logs_purged"] = self._metrics.get("audit_logs_purged", 0) + audit_purged
            self._metrics["security_events_purged"] = self._metrics.get("security_events_purged", 0) + sec_purged
        except Exception as exc:
            logger.warning("Retention purge failed: %s", exc)

    async def _prekey_replenishment_loop(self) -> None:
        """Check prekey pool depth and SPK age for connected users every 15 minutes."""
        _THRESHOLD = int(__import__("os").environ.get("PROXION_PREKEY_LOW_THRESHOLD", "5"))
        _SPK_MAX_AGE = float(__import__("os").environ.get("PROXION_SPK_MAX_AGE_SECONDS", "604800"))
        while True:
            await asyncio.sleep(900)  # 15 minutes
            if not self._store:
                continue
            try:
                for webid in list(self._webid_sockets.keys()):
                    if not webid:
                        continue
                    # One-time prekey low-count check, only for clients that use
                    # gateway prekeys at all (the web client never uploads any, so
                    # it was told to replenish every 15 minutes for nothing).
                    if not self._store.get_signed_prekey(webid):
                        continue
                    count = self._store.count_unused_one_time_prekeys(webid)
                    if count < _THRESHOLD:
                        for ws in self._sockets_for(webid):
                            try:
                                await ws.send(__import__("json").dumps({
                                    "type": "prekey_replenishment_needed",
                                    "current_count": count,
                                    "threshold": _THRESHOLD,
                                }))
                            except Exception:
                                pass
                    # Signed prekey rotation check (7-day default)
                    stale_spks = self._store.get_expired_signed_prekeys(webid, _SPK_MAX_AGE)
                    for spk in stale_spks:
                        for ws in self._sockets_for(webid):
                            try:
                                await ws.send(__import__("json").dumps({
                                    "type": "spk_rotation_needed",
                                    "prekey_id": spk["prekey_id"],
                                }))
                            except Exception:
                                pass
            except Exception as exc:
                logger.warning("Prekey replenishment check failed: %s", exc)

    async def _handle_catch_up(self, websocket, data: dict) -> None:
        """Return messages in a thread that the client missed (seq > since_seq).

        Response includes batch_hash = sha256(sorted "msg_id:seq" pairs) for
        integrity verification, and first_seq/last_seq bounds.
        """
        import hashlib as _hl
        import json as _j
        if not self._store:
            await websocket.send(_j.dumps({
                "type": "catch_up_batch", "messages": [], "thread_id": "",
                "first_seq": None, "last_seq": None, "batch_hash": "",
            }))
            return
        thread_id = data.get("thread_id", "")
        since_seq = int(data.get("since_seq", 0))
        limit = min(int(data.get("limit", 100)), 200)
        if not thread_id:
            await websocket.send(_j.dumps({"type": "error", "message": "thread_id required"}))
            return
        msgs = self._store.get_messages_since_seq(thread_id, since_seq, limit=limit)
        first_seq = msgs[0]["seq"] if msgs else None
        last_seq = msgs[-1]["seq"] if msgs else None
        hash_input = "|".join(
            sorted(f"{m.get('message_id', '')}:{m.get('seq', '')}" for m in msgs)
        ).encode()
        batch_hash = _hl.sha256(hash_input).hexdigest()
        self._metrics["catchup_batches_total"] += 1
        await websocket.send(_j.dumps({
            "type": "catch_up_batch",
            "thread_id": thread_id,
            "since_seq": since_seq,
            "first_seq": first_seq,
            "last_seq": last_seq,
            "batch_hash": batch_hash,
            "messages": msgs,
        }))

    async def _handle_catch_up_ack(self, websocket, data: dict) -> None:
        """Client ACKs a catch-up batch; updates the per-device watermark."""
        import json as _j
        thread_id = data.get("thread_id", "")
        last_seq = data.get("last_seq")
        owner_device_id = data.get("owner_device_id", "")
        owner_webid = self._client_webids.get(websocket, "")
        if not self._store or not thread_id or last_seq is None:
            await websocket.send(_j.dumps({"type": "catch_up_ack_ok", "ok": False}))
            return
        self._store.set_catchup_watermark(owner_webid, owner_device_id, thread_id, int(last_seq))
        await websocket.send(_j.dumps({"type": "catch_up_ack_ok", "ok": True, "last_seq": last_seq}))

    async def _presence_loop(self):
        """Periodically broadcast presence heartbeats and mark idle users as away."""
        _sweep_tick = 0
        while True:
            await asyncio.sleep(30)
            _sweep_tick += 1
            try:
                now = datetime.now(timezone.utc).timestamp()
                for webid, pres in list(self._user_presence.items()):
                    if pres.get("status") == "online":
                        last_active = pres.get("last_active_at", pres.get("updated_at", ""))
                        try:
                            last_ts = datetime.fromisoformat(last_active).timestamp()
                        except Exception:
                            continue
                        if now - last_ts > 300:
                            self._user_presence[webid]["status"] = "away"
                            await self.broadcast({
                                "type": "presence_update",
                                "webid": webid,
                                "status": "away",
                                "status_message": pres.get("status_message", ""),
                                "updated_at": datetime.now(timezone.utc).isoformat(),
                                "last_active_at": last_active,
                            })
            except Exception as exc:
                logger.debug("Presence loop error: %s", exc)

            # Every 10 ticks (~5 minutes): evict stale caches
            if _sweep_tick % 10 == 0:
                try:
                    _now = time.time()
                    # Evict expired identity_cache entries
                    stale = [k for k, v in self.identity_cache.items() if v.get("expiry", 0) < _now]
                    for k in stale:
                        del self.identity_cache[k]
                    self._metrics["identity_cache_evictions_total"] += len(stale)
                    # Prune relay_rate_limiter entries with no recent activity
                    _cutoff = time.monotonic() - 300
                    stale_ips = [ip for ip, dq in self._relay_rate_limiter.items()
                                 if not dq or dq[-1] < _cutoff]
                    for ip in stale_ips:
                        del self._relay_rate_limiter[ip]
                except Exception as exc:
                    logger.debug("Cache eviction error: %s", exc)

    async def _continuous_assurance_loop(self) -> None:
        """R16: Run scheduled assurance evaluations."""
        from .continuous_assurance import get_assurance_interval
        import asyncio as _asyncio
        interval = get_assurance_interval()
        await _asyncio.sleep(interval)
        while True:
            try:
                if self._assurance_loop_instance:
                    result = self._assurance_loop_instance.run_once()
                    state = result.get("assurance_state", "unknown")
                    if state == "red":
                        logger.warning("Continuous assurance state: RED")
                        if self._store:
                            self._store.save_security_event(
                                "assurance_state_red", "critical",
                                details=f"gates={result.get('gates', {}).get('all_pass')}",
                            )
                        try:
                            from .security_policy import get_policy as _get_pol_ca, TIER_RESTRICTIVE
                            _pol_ca = _get_pol_ca()
                            if _pol_ca.get_tier() < TIER_RESTRICTIVE:
                                _pol_ca.set_tier(TIER_RESTRICTIVE, reason="assurance_loop_critical")
                        except Exception:
                            pass
                    elif state == "amber":
                        logger.info("Continuous assurance state: AMBER")
                    else:
                        logger.debug("Continuous assurance state: green")
            except Exception as exc:
                logger.error("Continuous assurance loop error: %s", exc)
            await _asyncio.sleep(interval)

    async def _checksum_maintenance_loop(self) -> None:
        """R9: Periodic checksum verification for critical tables."""
        if not self._store:
            return
        _CRITICAL_TABLES = ["relationships", "peer_gateway_pins", "audit_logs"]
        _INTERVAL = int(os.environ.get("PROXION_CHECKSUM_INTERVAL", "300"))  # 5 min default
        # Wait one interval before first check to allow initial snapshot
        await asyncio.sleep(_INTERVAL)
        while True:
            try:
                mismatches = self._store.verify_security_checksums(_CRITICAL_TABLES)
                if mismatches:
                    self._checksum_mismatch = True
                    self._checksum_mismatch_tables = [m["table"] for m in mismatches]
                    for m in mismatches:
                        try:
                            self._store.save_security_event(
                                "checksum_mismatch_detected", "critical",
                                details=f"table={m['table']} expected={m['expected_checksum'][:16]} actual={m['actual_checksum'][:16]}",
                            )
                        except Exception:
                            pass
                    logger.error("Checksum mismatch detected in tables: %s", self._checksum_mismatch_tables)
                else:
                    # Refresh baseline snapshot after clean check
                    self._store.snapshot_security_checksums(_CRITICAL_TABLES)

                # R10: auto-escalate policy tier from rolling abuse signals
                try:
                    _signals = self._store.get_abuse_signal_rollups(hours=1)
                    from .security_policy import get_policy as _get_pol
                    _get_pol().escalate_tier_from_signals(_signals)
                except Exception:
                    pass

                # R12: replay cache cardinality pruning
                _REPLAY_TABLES = [
                    ("relay_seen_nonces", "seen_at"),
                    ("relay_seen_ids", "seen_at"),
                    ("dpop_seen_jti", "seen_at"),
                    ("invite_seen_nonces", "seen_at"),
                ]
                for _rt, _tc in _REPLAY_TABLES:
                    try:
                        _removed = self._store.prune_replay_table_by_cardinality(_rt, _tc)
                        if _removed > 0:
                            self._store.save_security_event(
                                "replay_cache_pruned", "info",
                                details=f"table={_rt} rows_removed={_removed}",
                            )
                    except Exception:
                        pass
            except Exception as exc:
                logger.debug("Checksum loop error: %s", exc)
            await asyncio.sleep(_INTERVAL)

    async def _build_security_snapshot(self) -> dict:
        """R9/R15: Build a signed security snapshot for export or HTTP endpoint."""
        snap: dict = {
            "generated_at": time.time(),
            "gateway_did": pub_key_to_did(self.agent.identity_pub_bytes),
            "checksum_mismatch": self._checksum_mismatch,
            "checksum_mismatch_tables": list(getattr(self, "_checksum_mismatch_tables", [])),
        }
        if self._store:
            snap["security_events"] = self._store.get_security_events(limit=50)
            snap["trust_disputes"] = self._store.list_peer_trust_disputes(status="open", limit=50)
            snap["abuse_signals_1h"] = self._store.get_abuse_signal_rollups(hours=1)
            snap["abuse_signals_24h"] = self._store.get_abuse_signal_rollups(hours=24)

            # R15: peer attestation summary
            try:
                snap["peer_attestation_summary"] = {
                    "active_count": len(self._store.get_open_security_events_by_severity([], limit=0)),
                }
            except Exception:
                snap["peer_attestation_summary"] = {}

            # R15: provenance verification status
            try:
                from .provenance_verify import verify_provenance
                _prov = verify_provenance()
                snap["provenance_verification"] = {
                    "ok": _prov["ok"],
                    "error_code": _prov.get("error_code", ""),
                }
            except Exception:
                snap["provenance_verification"] = {"ok": None}

            # R15: policy transition history slice
            try:
                snap["policy_transition_slice"] = self._store.get_recent_policy_tier_transitions(limit=5)
            except Exception:
                snap["policy_transition_slice"] = []

            # R15: scoped recovery budget usage (global scope, today)
            try:
                from datetime import datetime as _dt, timezone as _tz
                _day = _dt.now(_tz.utc).strftime("%Y-%m-%d")
                snap["scoped_recovery_budget"] = {
                    "day": _day,
                    "backup_global": self._store.check_scoped_budget("backup", "global", _day, 999),
                    "restore_global": self._store.check_scoped_budget("restore", "global", _day, 999),
                }
            except Exception:
                snap["scoped_recovery_budget"] = {}

            # R15: event stream continuity status
            try:
                _cursor = self._store.get_stream_cursor("siem_primary")
                snap["stream_continuity"] = {
                    "consumer_id": "siem_primary",
                    "last_sequence": _cursor["last_sequence"] if _cursor else None,
                }
            except Exception:
                snap["stream_continuity"] = {}

        snap_bytes = json.dumps(snap, default=str, sort_keys=True).encode()
        try:
            sig = self.agent.identity_key.sign(snap_bytes)
            snap["signature"] = sig.hex()
            snap["pub_key_hex"] = self.agent.identity_pub_bytes.hex()
        except Exception:
            pass
        return snap

    async def _build_security_self_test_report(self) -> dict:
        """R10: Build a signed security self-test report with non-destructive checks."""
        report: dict = {
            "generated_at": time.time(),
            "gateway_did": "",
            "checks": {},
        }
        try:
            report["gateway_did"] = pub_key_to_did(self.agent.identity_pub_bytes)
        except Exception:
            pass

        checks = report["checks"]

        # DB integrity
        checks["db_integrity"] = bool(self._store and getattr(self._store, "_integrity_ok", False))

        # Checksum mismatch flag
        checks["checksum_ok"] = not self._checksum_mismatch

        # Policy engine sanity
        try:
            from .security_policy import get_policy as _get_pol_sst
            _pol = _get_pol_sst()
            _test_decision = _pol.evaluate_ws_command("get_audit_logs", "nonexistent", "owner")
            checks["policy_engine"] = not _test_decision.allow
        except Exception:
            checks["policy_engine"] = False

        # Replay cache write/read check (in-memory)
        try:
            _test_nonce = secrets.token_hex(16)
            _replay_ok = False
            if self._store:
                self._store.record_relay_nonce(_test_nonce, time.time())
                _replay_ok = self._store.has_relay_nonce(_test_nonce)
            checks["replay_cache"] = _replay_ok
        except Exception:
            checks["replay_cache"] = False

        # Signed config status
        checks["signed_config_required"] = os.environ.get("PROXION_REQUIRE_SIGNED_CONFIG") == "1"

        # Runtime integrity
        checks["runtime_integrity_required"] = os.environ.get("PROXION_REQUIRE_RUNTIME_INTEGRITY") == "1"
        try:
            from .supply_chain import verify_runtime_integrity as _vri
            _ri = _vri(strict=False)
            checks["runtime_integrity_passed"] = _ri.get("passed", False)
        except Exception:
            checks["runtime_integrity_passed"] = False

        # Security tier
        try:
            from .security_policy import get_policy as _gp_sst
            checks["security_tier"] = _gp_sst().get_tier()
        except Exception:
            checks["security_tier"] = 0

        report["passed"] = all([
            checks.get("db_integrity", False),
            checks.get("checksum_ok", False),
            checks.get("policy_engine", False),
        ])

        # Sign report
        report_bytes = json.dumps({k: v for k, v in report.items() if k != "signature"},
                                  default=str, sort_keys=True).encode()
        try:
            sig = self.agent.identity_key.sign(report_bytes)
            report["signature"] = sig.hex()
            report["pub_key_hex"] = self.agent.identity_pub_bytes.hex()
        except Exception:
            pass

        # R11: append to security snapshot chain
        try:
            import hashlib as _hl_ssc, uuid as _uuid_ssc
            _snap_id = str(_uuid_ssc.uuid4())
            _snap_hash = _hl_ssc.sha256(report_bytes).hexdigest()
            _prev = self._store.get_latest_security_snapshot_chain_entry() if self._store else None
            _prev_hash = (_prev or {}).get("snapshot_hash", "")
            _signer_key_id = report.get("pub_key_hex", "")[:16]
            _sig_str = report.get("signature", "")
            if self._store:
                self._store.append_security_snapshot_chain_entry(
                    snapshot_id=_snap_id,
                    prev_hash=_prev_hash,
                    snapshot_hash=_snap_hash,
                    signature=_sig_str,
                    signer_key_id=_signer_key_id,
                )
            report["snapshot_id"] = _snap_id
            report["prev_hash"] = _prev_hash
            report["chain_ok"] = True
        except Exception:
            report["chain_ok"] = False

        return report

    async def _stop_tunnel_for_exit(self) -> None:
        """Stop the app-managed cloudflared tunnel, if any, as the gateway exits."""
        mgr = getattr(self, "_tunnel", None)
        if mgr is None:
            return
        self._tunnel = None
        try:
            await asyncio.wait_for(mgr.stop(), 8.0)
            logger.info("Public tunnel stopped on shutdown")
        except Exception as exc:
            logger.warning("Stopping the public tunnel on shutdown failed: %s", exc)

    async def run(self):
        """Start the gateway server and poll loop."""
        try:
            import websockets
        except ImportError:
            raise ImportError("The 'websockets' package is required for the gateway. Install with: pip install websockets")

        # R9: Signed config startup check
        try:
            from .config_verify import check_signed_config_startup
            check_signed_config_startup(store=self._store)
        except Exception as _cfg_exc:
            logger.error("Signed config startup check failed: %s", _cfg_exc)
            raise

        # R10: Runtime integrity startup check
        try:
            from .supply_chain import check_runtime_integrity_startup
            check_runtime_integrity_startup(store=self._store)
        except Exception as _ri_exc:
            logger.error("Runtime integrity startup check failed: %s", _ri_exc)
            raise

        # R14: Runtime SDK support guard
        try:
            from .sdk_support_guard import enforce_sdk_support_guard
            enforce_sdk_support_guard(store=self._store)
        except RuntimeError as _sdk_exc:
            logger.error("SDK support guard failed: %s", _sdk_exc)
            raise
        except Exception as _sdk_exc:
            logger.warning("SDK support guard error (non-fatal): %s", _sdk_exc)

        # R15: Build provenance guard (after config/integrity checks, before network bind)
        try:
            from .provenance_verify import enforce_provenance_guard
            enforce_provenance_guard()
        except RuntimeError as _prov_exc:
            logger.error("Build provenance guard failed: %s", _prov_exc)
            raise
        except Exception as _prov_exc:
            logger.warning("Build provenance guard error (non-fatal): %s", _prov_exc)

        # R16: Continuous assurance loop (optional)
        self._assurance_loop_instance = None
        try:
            from .continuous_assurance import ContinuousAssuranceLoop, is_continuous_assurance_enabled
            if is_continuous_assurance_enabled():
                self._assurance_loop_instance = ContinuousAssuranceLoop(store=self._store)
                logger.info("Continuous assurance loop enabled")
        except Exception as _ca_exc:
            logger.warning("Continuous assurance loop init error (non-fatal): %s", _ca_exc)

        # Connect to Solid Pod if credentials are configured
        await self._setup_pod_connection()

        ssl_ctx = self._make_ssl_context()
        scheme = "wss" if ssl_ctx else "ws"
        _max_ws_clients = int(os.environ.get("PROXION_MAX_CLIENTS", "200"))
        _allowed_origins = self._allowed_ws_origins()
        from .lifecycle import GatewayBindError, wait_for_free_ports
        _serve_http_ui = bool(self.config.http_port and self.config.web_dir)
        # After a desktop relaunch or update the previous gateway may still be
        # shutting down on these ports; PROXION_BIND_WAIT gives it time.
        _bind_wait = float(os.environ.get("PROXION_BIND_WAIT") or 0)
        if _bind_wait > 0:
            await wait_for_free_ports(
                self.config.host,
                [self.config.port] + ([self.config.http_port] if _serve_http_ui else []),
                _bind_wait,
            )
        try:
            _ws_server = await websockets.serve(
                self.handle_client, self.config.host, self.config.port,
                ssl=ssl_ctx, ping_interval=60, ping_timeout=20,
                max_size=WS_MAX_FRAME_BYTES,
                origins=_allowed_origins,
            )
        except OSError as exc:
            raise GatewayBindError(self.config.host, self.config.port, exc) from exc
        async with _ws_server:
            logger.info(f"Proxion gateway running on {scheme}://{self.config.host}:{self.config.port}")

            # The web UI listener binds before anything else starts, so a taken
            # port fails startup instead of ending a running gateway with exit 0.
            _http_task = None
            if _serve_http_ui:
                self._http_bound = asyncio.get_running_loop().create_future()
                _http_task = asyncio.create_task(
                    self._serve_http(self.config.web_dir, self.config.http_port)
                )
                await asyncio.wait({_http_task, self._http_bound},
                                   return_when=asyncio.FIRST_COMPLETED)
                if _http_task.done():
                    _exc = _http_task.exception() if not _http_task.cancelled() else None
                    raise _exc or GatewayBindError(self.config.host, self.config.http_port)
            self._owner_claim_code()   # logs the claim link of an unclaimed public gateway
            await self._start_stun()
            if self.on_listening is not None:
                self.on_listening()

            # 1. Start core loops (polling + flushing)
            main_tasks = [
                asyncio.create_task(self._supervised(self.poll_loop)),
                asyncio.create_task(self._supervised(self.flush_loop)),
                asyncio.create_task(self._supervised(self._presence_loop)),
                asyncio.create_task(self._supervised(self._scheduler_loop)),
                asyncio.create_task(self._supervised(self._pod_watchdog)),
                asyncio.create_task(self._supervised(self._relay_retry_loop)),
                asyncio.create_task(self._supervised(self._expire_messages_loop)),
                asyncio.create_task(self._supervised(self._retention_purge_loop)),
                asyncio.create_task(self._supervised(self._stream_part_sweep_loop)),
                asyncio.create_task(self._supervised(self._checksum_maintenance_loop)),
                asyncio.create_task(self._supervised(self._prekey_replenishment_loop)),
                asyncio.create_task(self._supervised(self._read_position_flush_loop)),
                asyncio.create_task(self._supervised(self._owner_claim_loop)),
                # Desktop <-> browser-build interop: drop-box watches, setup, push.
                asyncio.create_task(self._supervised(self._pod_bridge_loop)),
            ]

            # R16: Continuous assurance loop
            if self._assurance_loop_instance is not None:
                main_tasks.append(asyncio.create_task(self._supervised(self._continuous_assurance_loop)))

            # R78 (L2): outbound inbox poll so chat invitations push even when the
            # gateway is not publicly reachable (behind NAT). Outbound-only; needs the
            # user to have granted the gateway's WebID read on their inbox.
            main_tasks.append(asyncio.create_task(self._supervised(self.inbox_poll_loop)))

            # R38: drain our sealed mailbox from the relay node (if configured)
            if relay_fallback_url():
                main_tasks.append(asyncio.create_task(self._supervised(self._mailbox_drain_loop)))
            # R38: relay node — periodically purge expired mailbox blobs
            if relay_node_enabled():
                main_tasks.append(asyncio.create_task(self._supervised(self._mailbox_purge_loop)))

            # 1b. The web UI server, already listening (started above)
            if _http_task is not None:
                main_tasks.append(_http_task)

            # 2. Add push notifications if enabled
            if self.config.push:
                logger.info("Push mode enabled. Subscribing to resources...")
                from .notifications import watch_stash_uri
                import os as _os_push
                css_base = _os_push.getenv("CSS_ALICE_URL", "") # simplified for discovery
                
                for cert_id, (cert, client) in self.dm_clients.items():
                    try:
                        from .messaging import thread_path
                        topic = thread_path(cert.certificate_id)
                        main_tasks.append(asyncio.create_task(
                            watch_stash_uri(client, topic, self.trigger_poll, css_base)
                        ))
                        logger.info(f"Subscribed to updates for DM thread: {cert_id}")
                    except Exception as e:
                        logger.warning(f"Failed to subscribe to DM thread {cert_id}: {e}")
                
                for room_id, (membership, client) in self.room_memberships.items():
                    try:
                        topic = f"stash://rooms/{membership.room_id}/messages/"
                        main_tasks.append(asyncio.create_task(
                            watch_stash_uri(client, topic, self.trigger_poll, css_base)
                        ))
                        logger.info(f"Subscribed to updates for room: {room_id}")
                    except Exception as e:
                        logger.warning(f"Failed to subscribe to room {room_id}: {e}")

            # Register SIGTERM/SIGINT to set _stop_event (Windows-safe)
            import signal as _signal
            _loop = asyncio.get_event_loop()
            for _sig in (getattr(_signal, "SIGTERM", None), getattr(_signal, "SIGINT", None)):
                if _sig is not None:
                    try:
                        _loop.add_signal_handler(_sig, self._stop_event.set)
                    except (NotImplementedError, RuntimeError):
                        pass  # Windows: signal handlers not supported in asyncio loops

            # 3. Wait until a main task fails or shutdown is requested
            _wait_task = asyncio.create_task(
                asyncio.wait(main_tasks, return_when=asyncio.FIRST_EXCEPTION)
            )
            _stop_task = asyncio.create_task(self._stop_event.wait())
            _failure = None
            try:
                await asyncio.wait(
                    [_wait_task, _stop_task],
                    return_when=asyncio.FIRST_COMPLETED,
                )
                # A core task died (not a requested stop): exit non-zero below
                # instead of returning as if the gateway had shut down normally.
                if not self._stop_event.is_set():
                    for t in main_tasks:
                        if t.done() and not t.cancelled() and t.exception() is not None:
                            _failure = t.exception()
                            logger.error("gateway task failed, shutting down: %r", _failure)
                            break
            finally:
                await self._stop_native_media()
                if getattr(self, "_stun_transport", None) is not None:
                    self._stun_transport.close()
                    self._stun_transport = None
                _stop_task.cancel()
                _wait_task.cancel()
                # Drain: notify clients and give them 2 s
                closing_tasks = []
                if self.clients:
                    for ws in list(self.clients):
                        closing_tasks.append(asyncio.create_task(ws.close(1001, "Gateway shutting down")))
                    await asyncio.sleep(2)
                for t in main_tasks:
                    if not t.done():
                        t.cancel()
                # Await cancellation finalizers before any storage is closed.
                for task in closing_tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(_stop_task, _wait_task, *main_tasks, *closing_tasks, return_exceptions=True)
                # A cloudflared left running would keep forwarding the internet to
                # loopback, where the next gateway trusts it as the local owner.
                await self._stop_tunnel_for_exit()
                # WAL checkpoint
                if self._store:
                    try:
                        self._store.checkpoint()
                    except Exception:
                        pass
                    self._store.close()
            if _failure is not None:
                raise _failure


def _stun_port_setting() -> int:
    import os as _os
    try:
        port = int(_os.environ.get("PROXION_STUN_PORT", "0") or 0)
    except ValueError:
        return 0
    return port if 0 < port < 65536 else 0


async def run_gateway(*args, **kwargs):
    gateway = ProxionGateway(*args, **kwargs)
    await gateway.run()
