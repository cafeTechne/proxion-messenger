"""HTTP endpoint handlers (B2, R42 slice 1).

Cohesive POST-endpoint logic extracted from gateway.py's WS-centric body into a
mixin, matching the established _gateway_*.py pattern. No behavior change — the
methods are unchanged and still invoked as self._handle_*_post(...) from
_serve_http. Each method imports its own federation/crypto deps locally, so this
file needs only json/os/asyncio/logging at module scope.
"""
from .network import async_validate_url
import asyncio
import hashlib
import json
import logging
import os
import time
from collections import deque
from datetime import datetime, timezone

from .relay import _validate_relay_target as _is_safe_gateway_url
from .command_validation import seq_int
from ._gateway_mailbox import relay_node_enabled, relay_fallback_url

logger = logging.getLogger(__name__)

# Clock for the per-IP HTTP rate limiter, indirected so a test can freeze the
# fixed 60s window (a burst that outruns wall-clock under parallel load would
# otherwise roll the window and never trip the limit). Kept off asyncio's own
# monotonic clock so freezing it in a test cannot stall the event loop.
_http_rate_now = time.monotonic

# ── PXE1 sealed relay envelopes (docs/RELAY_ENVELOPE.md) ───────────────────
#
# A plain /relay body stays capped at 128 KiB; only a PXE1 outer object may be
# larger (its largest box is 132773 bytes, ~173 KiB as base64url).
RELAY_PLAIN_MAX = 128 * 1024
RELAY_PXE_MAX = 176 * 1024
# The answers to an envelope depend only on its outer object (and the gateway
# being busy), never on what is inside, so the network cannot tell an envelope
# that opened from one that did not, or an unlocked gateway from a locked one.
PXE_STORED = ("202 Accepted", '{"status":"stored"}')        # eph = 0
PXE_RECEIVED = ("200 OK", '{"status":"received"}')          # eph = 1
PXE_DUPLICATE = ("200 OK", '{"status":"duplicate"}')
PXE_BUSY = ("429 Too Many Requests", '{"error":"rate limit exceeded"}')
PXE_BAD = ("400 Bad Request", '{"error":"invalid_envelope"}')
# Inner bodies are held to the plain endpoints' limits.
PXE_INNER_LIMITS = {"/relay": RELAY_PLAIN_MAX, "/relay/receipt": 4096,
                    "/invite": 64 * 1024, "/invite/decline": 4096, "/invite/withdraw": 4096}
_PXE_SEEN_MAX = 8192


def pxe_answer(eph: int) -> tuple[str, str]:
    return PXE_RECEIVED if eph else PXE_STORED


def looks_like_pxe(body: bytes) -> bool:
    """Whether *body* is a JSON object with a ``pxe`` member (shape is checked later)."""
    try:
        data = json.loads(body)
    except Exception:
        return False
    return isinstance(data, dict) and "pxe" in data


async def _read_http_body(reader, n: int, timeout: float = 10.0) -> bytes:
    """Read exactly *n* bytes of request body (or until EOF/timeout).

    asyncio ``reader.read(n)`` returns as soon as ANY data is available, so a
    body spanning multiple TCP segments (backups, relay payloads over a real
    network — anything past one segment) gets silently truncated. Loop until we
    have *n* bytes or the peer stops sending.
    """
    if n <= 0:
        return b""
    buf = bytearray()
    while len(buf) < n:
        try:
            chunk = await asyncio.wait_for(reader.read(n - len(buf)), timeout=timeout)
        except asyncio.TimeoutError:
            break
        if not chunk:
            break
        buf += chunk
    _note_body_read(reader, len(buf))
    return bytes(buf)


def _note_body_read(reader, n: int) -> None:
    try:
        reader._px_body_read = getattr(reader, "_px_body_read", 0) + n
    except AttributeError:
        pass


# A refusal sent before the body is read must still take the body off the
# socket: closing with unread data makes Windows send a reset, which can
# destroy the response before the client reads it. Bounded so a slow or huge
# upload cannot hold the connection.
_DRAIN_MAX_BYTES = 1024 * 1024
_DRAIN_TIMEOUT = 2.0


async def _drain_unread_body(reader, content_length: int) -> None:
    left = min(content_length - getattr(reader, "_px_body_read", 0), _DRAIN_MAX_BYTES)
    if left > 0:
        try:  # the whole drain is bounded, not just each read
            await asyncio.wait_for(_read_http_body(reader, left, _DRAIN_TIMEOUT), _DRAIN_TIMEOUT)
        except asyncio.TimeoutError:
            pass


_INVITE_DOWNLOAD_URL = "https://github.com/cafeTechne/proxion-messenger"

# /relay budget for chunked file transfer. One max-size (25 MB) file is ~400
# chunks and ~35 MB of base64; allow a few per minute from one gateway.
FILE_RELAY_CHUNKS_PER_MIN = 1200
FILE_RELAY_BYTES_PER_MIN = 128 * 1024 * 1024

_REPLY_TO_ID_RE = __import__("re").compile(r"^[A-Za-z0-9._:-]{1,128}$")


# Relay fields the handlers treat as text. A peer that sends another JSON type
# for one of them gets a 400 here instead of an exception later, which dropped
# the connection without an answer.
_RELAY_TEXT_FIELDS = (
    "from_webid", "to_webid", "message_id", "content", "timestamp", "relay_nonce",
    "display_name", "from_display_name", "signature", "origin_gateway_url",
    "sender_webid", "message_scope", "content_type", "relay_sig_did", "relay_ts",
    "room_id",
)


def _query_flag(query: str, name: str) -> bool:
    """True when the query string carries ``name=1`` as its own parameter."""
    from urllib.parse import parse_qs
    try:
        return "1" in parse_qs(query or "", keep_blank_values=True).get(name, [])
    except Exception:
        return False


def _lookup_peer_ip(client_ip: str) -> str:
    """The connecting address for the WebID lookup rate limit, or "" for an
    internal replay (spool, mailbox) that has no single peer address."""
    if not client_ip or client_ip in ("unknown", "spool", "mailbox"):
        return ""
    return client_ip


def _relay_shape_ok(data) -> bool:
    """A /relay body is a JSON object whose text fields are text (or null)."""
    if not isinstance(data, dict):
        return False
    for k in _RELAY_TEXT_FIELDS:
        v = data.get(k)
        if v is not None and not isinstance(v, str):
            return False
    f = data.get("file")
    if f is not None and not (isinstance(f, dict)
                              and isinstance(f.get("data_b64", ""), str)):
        return False
    return True


def _relay_reply_to_id(data) -> str | None:
    """The reply_to_id of a relayed message when it is a well-formed message id,
    else None (a malformed pointer is dropped, the message itself still delivers)."""
    v = data.get("reply_to_id") if isinstance(data, dict) else None
    return v if isinstance(v, str) and _REPLY_TO_ID_RE.match(v) else None


def _utc_iso(ts) -> str:
    """A peer-supplied ISO timestamp as UTC ISO text. History is ordered and
    compared as text, so "+05:00" offsets sorted wrong. A naive time is taken
    as UTC; an unparseable one becomes now."""
    try:
        dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return datetime.now(timezone.utc).isoformat()
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


_PREFLIGHT_HEADER_CHARS = frozenset(
    b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_, ")


def _app_origin_preflight(origin: bytes, headers_raw: dict) -> bytes:
    """204 answer to a CORS preflight from one of the app's own origins."""
    out = (b"HTTP/1.1 204 No Content\r\n"
           b"Access-Control-Allow-Origin: " + origin + b"\r\nVary: Origin\r\n"
           b"Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
           b"Access-Control-Max-Age: 600\r\n")
    req_hdrs = headers_raw.get(b"access-control-request-headers", b"")
    if req_hdrs and len(req_hdrs) <= 512 and all(c in _PREFLIGHT_HEADER_CHARS for c in req_hdrs):
        out += b"Access-Control-Allow-Headers: " + req_hdrs + b"\r\n"
    if headers_raw.get(b"access-control-request-private-network", b"").lower() == b"true":
        out += b"Access-Control-Allow-Private-Network: true\r\n"
    return out + b"Content-Length: 0\r\n\r\n"


class _AppOriginWriter:
    """StreamWriter wrapper that adds ``Access-Control-Allow-Origin`` for the app.

    The desktop webview is served from the Tauri asset origin, so every call it
    makes to the gateway is cross-origin, while most handlers set ACAO for only a
    few endpoints (or set ``*``). Buffers the response head and inserts the
    caller's origin when the handler did not set ACAO itself. Only installed for
    origins _is_trusted_origin already accepts as the local app.
    """

    def __init__(self, writer, origin: bytes):
        self._w = writer
        self._hdr = b"Access-Control-Allow-Origin: " + origin + b"\r\nVary: Origin\r\n"
        self._buf = b""
        self._done = False

    def write(self, data) -> None:
        if self._done:
            self._w.write(data)
            return
        self._buf += bytes(data)
        if not b"HTTP/".startswith(self._buf[:5]) or b"\r\n\r\n" in self._buf:
            self._flush()

    def _flush(self) -> None:
        if self._done:
            return
        self._done = True
        buf, self._buf = self._buf, b""
        head, sep, rest = buf.partition(b"\r\n\r\n")
        if buf.startswith(b"HTTP/") and sep:
            if b"\r\naccess-control-allow-origin:" not in head.lower():
                status, crlf, others = head.partition(b"\r\n")
                head = status + b"\r\n" + (self._hdr + others if crlf else self._hdr[:-2])
            buf = head + sep + rest
        if buf:
            self._w.write(buf)

    async def drain(self) -> None:
        self._flush()
        await self._w.drain()

    def close(self) -> None:
        self._flush()
        self._w.close()

    def __getattr__(self, name):
        return getattr(self._w, name)


# Static assets compressed on the wire (text types only).
_EXT_GZIP = frozenset({".html", ".js", ".css", ".json", ".jsonld", ".svg"})
_GZIP_MIN_BYTES = 1024

# path -> (mtime_ns, size, body, etag, gzipped body or None)
_STATIC_CACHE: dict = {}


def _static_file(fpath) -> "tuple[bytes, bytes, bytes | None]":
    """Body, weak ETag and pre-gzipped body of a web asset, cached by mtime.

    Each file is read and compressed once and reused until it changes on disk,
    instead of a synchronous read (and now a compress) on every request.
    """
    import gzip
    st = fpath.stat()
    key = str(fpath)
    hit = _STATIC_CACHE.get(key)
    if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
        return hit[2], hit[3], hit[4]
    body = fpath.read_bytes()
    etag = b'W/"' + hashlib.sha256(body).hexdigest()[:20].encode() + b'"'
    gz = None
    if fpath.suffix.lower() in _EXT_GZIP and len(body) >= _GZIP_MIN_BYTES:
        gz = gzip.compress(body, 6)
        if len(gz) >= len(body):
            gz = None
    if len(_STATIC_CACHE) > 512:
        _STATIC_CACHE.clear()
    _STATIC_CACHE[key] = (st.st_mtime_ns, st.st_size, body, etag, gz)
    return body, etag, gz


class HttpEndpointsMixin:

    # /relay and /relay/receipt are public endpoints, and their rate-limit buckets
    # are keyed by source IP via setdefault. The deques self-trim old timestamps,
    # but an emptied deque keeps its dict slot forever, so the map grew by one
    # entry per distinct source IP and was never reclaimed — unbounded memory
    # driven by remote input. Prune idle buckets once the map gets large.
    _RELAY_RL_WINDOW = 60.0
    _RELAY_RL_PRUNE_AT = 1024

    def _recovery_token_ok(self, headers_raw: dict) -> bool:
        """Whether a valid provisioned recovery token is presented on the request.

        Mirrors the per-endpoint token ladder: PROXION_ADMIN_API_TOKEN (Bearer,
        timing-safe) takes precedence, else the legacy PROXION_API_TOKEN (Bearer).
        Returns False when no token is configured."""
        _auth_header = headers_raw.get(b"authorization", b"").decode("utf-8", errors="replace")
        _admin_token = os.environ.get("PROXION_ADMIN_API_TOKEN", "")
        if _admin_token:
            import hmac as _hmac_rec
            _req = _auth_header.removeprefix("Bearer ").strip() if _auth_header else ""
            return bool(_req) and _hmac_rec.compare_digest(_req, _admin_token)
        _api_token = os.environ.get("PROXION_API_TOKEN", "")
        if _api_token:
            import hmac as _hmac_rec
            _req = _auth_header.removeprefix("Bearer ").strip() if _auth_header else ""
            return bool(_req) and _hmac_rec.compare_digest(_req, _api_token)
        return False

    # /export is a plain download link, so the account it is for rides in a
    # short-lived single-use ticket minted over the caller's authenticated socket.
    # The same ticket, minted with purpose "import", names the account a POST
    # /import restores into. A ticket is only good for the purpose it was minted for.
    _EXPORT_TICKET_TTL = 120.0
    _TICKET_PURPOSES = ("export", "import")

    async def _handle_export_ticket(self, websocket, data: dict | None = None) -> None:
        webid = self._client_webids.get(websocket)
        if not webid:
            await websocket.send(json.dumps({"type": "error", "message": "Not registered"}))
            return
        import secrets as _secrets
        tickets = getattr(self, "_export_tickets", None)
        if tickets is None:
            tickets = self._export_tickets = {}
        now = time.monotonic()
        for k in [k for k, entry in tickets.items() if entry[1] <= now]:
            tickets.pop(k, None)
        purpose = (data or {}).get("purpose") or "export"
        if purpose not in self._TICKET_PURPOSES:
            await websocket.send(json.dumps({"type": "error", "message": "invalid purpose"}))
            return
        ticket = _secrets.token_urlsafe(24)
        tickets[ticket] = (webid, now + self._EXPORT_TICKET_TTL, purpose)
        correlation = {"request_id": data["request_id"]} if isinstance((data or {}).get("request_id"), str) and len(data["request_id"]) <= 128 else {}
        await websocket.send(json.dumps({"type": "export_ticket", "ticket": ticket, "purpose": purpose, **correlation}))

    def _take_export_ticket(self, ticket: str, purpose: str = "export"):
        """The account a valid ticket for *purpose* was minted for (consumed), else None."""
        tickets = getattr(self, "_export_tickets", None) or {}
        entry = tickets.pop(ticket, None) if ticket else None
        if not entry or entry[1] <= time.monotonic():
            return None
        if (entry[2] if len(entry) > 2 else "export") != purpose:
            return None
        return entry[0]

    def _recovery_endpoint_allowed(self, headers_raw: dict) -> bool:
        """Whether an identity recovery/backup endpoint (/backup, /restore, /export,
        /import) may run for this request.

        These endpoints export or replace the owner's Ed25519 identity and X25519
        store keys. Their fallback gate is loopback/trusted-origin, which is
        meaningless behind a reverse proxy (Caddy, nginx): a request carrying
        proxy headers or a non-local Host is remote, and once a public hostname
        is configured (PROXION_PUBLIC_URL / PROXION_HTTP_PUBLIC_URL) a proxy may
        hide both, so the token is required for every caller."""
        if (not self._http_request_is_proxied(headers_raw)
                and not self._public_deployment()):
            return True
        return self._recovery_token_ok(headers_raw)

    def _file_relay_bytes_ok(self, signer: str, chunk, now: float) -> bool:
        """Charge a relayed file chunk to its signing gateway's byte budget.

        Bounded by the number of gateways that pass envelope verification and
        relationship binding, so the map cannot be grown by strangers."""
        n = len(chunk) if isinstance(chunk, str) else 0
        buckets = self.__dict__.setdefault("_file_relay_bytes", {})
        b = buckets.setdefault(signer, deque())
        while b and (now - b[0][0]) >= 60:
            b.popleft()
        if sum(x[1] for x in b) + n > FILE_RELAY_BYTES_PER_MIN:
            return False
        b.append((now, n))
        return True

    def _prune_relay_rate_limiter(self, now: float) -> None:
        buckets = getattr(self, "_relay_rate_limiter", None)
        if not buckets or len(buckets) < self._RELAY_RL_PRUNE_AT:
            return
        for ip in [ip for ip, b in buckets.items()
                   if not b or (now - b[-1]) >= self._RELAY_RL_WINDOW]:
            buckets.pop(ip, None)

    # /i/<token> keys the invite-enumeration limiter by source IP in the shared
    # self._rate_counters map, one [count, monotonic] slot per IP that never got
    # reclaimed — the same unbounded-growth-from-remote-input class as the relay
    # limiter above. Prune idle invite_enum slots once the map gets large; other
    # key shapes in _rate_counters (per-socket, per-room deques) are left alone.
    _INVITE_ENUM_PRUNE_AT = 1024

    def _prune_invite_enum_counters(self, now: float) -> None:
        rc = getattr(self, "_rate_counters", None)
        if not rc or len(rc) < self._INVITE_ENUM_PRUNE_AT:
            return
        stale = [k for k, e in rc.items()
                 if isinstance(k, tuple) and len(k) == 2 and k[0] == "invite_enum"
                 and isinstance(e, list) and len(e) >= 2 and (now - e[1]) >= 60.0]
        for k in stale:
            rc.pop(k, None)
    def _render_invite_landing(self, from_addr: str) -> bytes:
        """A4.1: the /i/<token> landing page — branch app-installed vs download,
        carrying the inviter (`from_addr`) through every path. Self-contained
        (no external assets); from_addr is the gateway's own Proxion address so
        it's server-controlled, but we still HTML-escape / URL-encode it."""
        import html as _html
        import urllib.parse as _up
        addr_txt = _html.escape(from_addr) if from_addr else ""
        addr_q = _up.quote(from_addr, safe="") if from_addr else ""
        web_href = "/?from=" + addr_q if addr_q else "/"
        app_href = "proxion://invite?from=" + addr_q if addr_q else "proxion://invite"
        from_block = (
            f'<p class="from">from <code>{addr_txt}</code></p>' if addr_txt else ""
        )
        html_doc = f"""<!DOCTYPE html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>You're invited to Proxion</title>
<style>
  :root {{ color-scheme: dark; }}
  body {{ margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    background:#1a1a2e; color:#e1e1e1; font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; padding:24px; }}
  .card {{ background:#16213e; border-radius:12px; padding:32px 28px; max-width:380px; width:100%; text-align:center;
    box-shadow:0 8px 32px rgba(0,0,0,.4); }}
  h1 {{ margin:0 0 4px; font-size:1.6em; letter-spacing:.02em; }}
  .tag {{ color:#94a3b8; margin:0 0 16px; font-size:.95em; }}
  .from {{ color:#94a3b8; font-size:.82em; word-break:break-all; margin:0 0 20px; }}
  .from code {{ background:#0f172a; padding:2px 6px; border-radius:4px; }}
  .btn {{ display:block; text-decoration:none; padding:11px 16px; border-radius:6px; margin:8px 0;
    font-weight:600; font-size:.95em; }}
  .btn.primary {{ background:#e94560; color:#fff; }}
  .btn.secondary {{ background:#0f3460; color:#e1e1e1; }}
  .btn.ghost {{ background:transparent; color:#94a3b8; border:1px solid #334155; font-weight:500; }}
  .hint {{ color:#64748b; font-size:.8em; margin:16px 0 0; }}
</style></head><body>
  <div class="card">
    <h1>Proxion</h1>
    <p class="tag">You've been invited to a private, sovereign chat.</p>
    {from_block}
    <a class="btn primary" href="{app_href}">Open the desktop app</a>
    <a class="btn secondary" href="{_INVITE_DOWNLOAD_URL}" target="_blank" rel="noopener">Get Proxion for desktop</a>
    <a class="btn ghost" href="{web_href}">Open in browser</a>
    <p class="hint">Already use Proxion? Paste this page's link into Add contact in your app.
    "Open in browser" starts a new account on the inviter's gateway.</p>
  </div>
</body></html>"""
        return html_doc.encode("utf-8")

    async def _handle_invite_post(self, body: bytes, *, _sealed: bool = False) -> tuple[str, str]:
        """Handle POST /invite — receive federation invite."""
        # R9: federation quarantine mode
        if os.environ.get("PROXION_FEDERATION_QUARANTINE") == "1" and self._store:
            import uuid as _uuid_qi, hashlib as _hl_qi
            try:
                _data_qi = json.loads(body) if body else {}
            except Exception:
                _data_qi = {}
            _qi_sha256 = _hl_qi.sha256(body).hexdigest()
            if self._store.has_duplicate_quarantine_payload("invite", _qi_sha256):
                return "409 Conflict", '{"error":"duplicate_quarantine_payload"}'
            try:
                self._store.add_quarantine_item(
                    id=str(_uuid_qi.uuid4()),
                    item_type="invite",
                    source_identity=_data_qi.get("issuer", {}).get("did") if isinstance(_data_qi.get("issuer"), dict) else None,
                    payload_json=body.decode("utf-8", errors="replace"),
                    reason="federation_quarantine_mode",
                    created_at=time.time(),
                    payload_sha256=_qi_sha256,
                    source_ip="unknown",
                )
            except Exception:
                pass
            return "202 Accepted", '{"status":"quarantined"}'

        try:
            data = json.loads(body)
        except Exception:
            return "400 Bad Request", '{"error":"invalid JSON"}'

        # Check @type
        if data.get("@type") != "FederationInvite":
            return "400 Bad Request", '{"error":"wrong @type"}'
        
        # Deserialize
        from .federation import FederationInvite
        try:
            invite = FederationInvite.from_dict(data)
        except Exception as exc:
            logger.warning(f"Failed to deserialize invite: {exc}")
            return "400 Bad Request", '{"error":"invalid invite"}'
        
        # Verify signature
        from .handshake import _ed25519_verify
        if not invite.verify(_ed25519_verify):
            return "400 Bad Request", '{"error":"invalid signature"}'
        
        # Check not expired
        if invite.expires_at < time.time():
            return "400 Bad Request", '{"error":"expired"}'

        # Nonce replay check
        invite_nonce = getattr(invite, 'invitation_id', None) or data.get('invitation_id', '')
        if invite_nonce and self._store:
            if self._store.has_seen_invite_nonce(str(invite_nonce), ttl_seconds=86400):
                return "409 Conflict", '{"error":"replay_detected"}'
            self._store.record_invite_nonce(str(invite_nonce))
            self._store.prune_invite_nonces(time.time() - 86400)

        # R11: trust revocation check for invite issuer
        _inv_issuer_did = invite.issuer.get("did") if isinstance(invite.issuer, dict) else ""
        if self._store and _inv_issuer_did:
            if self._store.is_subject_revoked("peer_did", _inv_issuer_did):
                self._store.save_security_event(
                    "trust_revoked_invite_rejected", "warning",
                    details=f"peer_did={_inv_issuer_did}",
                )
                return "403 Forbidden", '{"error":"trust_revoked_peer"}'

        # R7: HTTPS enforcement for federation endpoint hints
        if not os.environ.get("PROXION_ALLOW_INSECURE_FEDERATION") == "1":
            for _hint in (invite.endpoint_hints or []):
                if isinstance(_hint, str) and _hint.startswith("http://"):
                    return "400 Bad Request", '{"error":"insecure_endpoint_hint"}'

        # R8: DID-pair invite flood control — max 10 pending invites per (from_did, to_did) per 24h
        _inv_from_did = invite.issuer.get("did") or ""
        if _inv_from_did and self._store:
            from .didkey import pub_key_to_did
            _inv_to_did = pub_key_to_did(self.agent.identity_pub_bytes)
            import time as _t_inv
            _inv_count = self._store.increment_invite_pair_counter(_inv_from_did, _inv_to_did, _t_inv.time())
            if _inv_count > 10:
                return "429 Too Many Requests", '{"error":"invite_rate_limited"}'
            self._store.prune_invite_counters(_t_inv.time())

        # Extract from_did
        from_did = invite.issuer.get("did")
        if not from_did:
            # Try to build from issuer public_key
            try:
                from .didkey import pub_key_to_did
                pub_hex = invite.issuer.get("public_key")
                if pub_hex:
                    pub_bytes = bytes.fromhex(pub_hex)
                    from_did = pub_key_to_did(pub_bytes)
            except Exception:
                from_did = None
        
        # Drop an invite whose issuer is blocked by the owner (this gateway's user).
        # Silent accept, no persist, no reveal — scoped to the owner (R90 B).
        _owner_did = self._own_gateway_did()
        if from_did and self._is_blocked_for(_owner_did, from_did):
            return "200 OK", '{"status":"received"}'
        # Without enforced auth the owner's sessions register under their own
        # client dids, and a block of someone who is not a contact yet is stored
        # under that did with no relationship row to lead back to it. Every local
        # session is the owner then, so any of their blocks applies.
        if from_did and self._store and not self._auth_enforced():
            try:
                if self._store.is_blocked_by_anyone(self._canonical_block_id(from_did)):
                    return "200 OK", '{"status":"received"}'
            except Exception:
                pass

        # Save pending invite if store is available
        if self._store:
            self._store.save_pending_invite(invite.to_dict(), from_did or "unknown")

        # Deliver the pending invite (issuer DID + display name) only to the owner,
        # not every connected client. broadcast leaked it gateway-wide.
        event = {
            "type": "friend_request_received",
            "invitation_id": invite.invitation_id,
            "from_did": from_did,
            "display_name": invite.issuer.get("display_name"),
            "endpoint_hints": invite.endpoint_hints,
        }
        await self._send_to_identity(_owner_did, json.dumps(event))

        return "200 OK", '{"status":"received"}'

    @staticmethod
    def _verify_invite_notice(body: bytes, signing_input):
        """Parse and verify a signed friend-request notice (decline or withdraw).
        Returns (invitation_id, from_did, None) when the signature by from_did's
        key holds, else (None, None, (status, response))."""
        try:
            data = json.loads(body)
        except Exception:
            return None, None, ("400 Bad Request", '{"error":"invalid JSON"}')
        if not isinstance(data, dict):
            return None, None, ("400 Bad Request", '{"error":"invalid JSON"}')
        invitation_id = str(data.get("invitation_id") or "")
        from_did = str(data.get("from_did") or "")
        ts = str(data.get("timestamp") or "")
        sig = str(data.get("signature") or "")
        if not (invitation_id and from_did.startswith("did:key:") and ts and sig):
            return None, None, ("400 Bad Request", '{"error":"missing fields"}')
        try:
            import base64 as _b64
            from datetime import datetime as _dt, timezone as _tz
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
            from .didkey import did_to_pub_key
            sent = _dt.fromisoformat(ts.replace("Z", "+00:00"))
            if sent.tzinfo is None:
                sent = sent.replace(tzinfo=_tz.utc)
            from .relay import _verify_now
            if abs((_verify_now() - sent).total_seconds()) > 86400:
                return None, None, ("400 Bad Request", '{"error":"stale"}')
            raw_sig = _b64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4))
            Ed25519PublicKey.from_public_bytes(did_to_pub_key(from_did)).verify(
                raw_sig, signing_input(invitation_id, from_did, ts))
        except Exception:
            return None, None, ("400 Bad Request", '{"error":"invalid signature"}')
        return invitation_id, from_did, None

    async def _handle_invite_withdraw_post(self, body: bytes, *, _sealed: bool = False) -> tuple[str, str]:
        """Handle POST /invite/withdraw: the requester's gateway withdrew a friend
        request it sent us. Signed by the requester's gateway key and only honored
        for a still pending request that exactly that did issued, so nobody else
        can cancel it. The request is marked withdrawn (Accept is then refused)
        and the owner's sessions drop the card."""
        from .gateway import invite_withdraw_signing_input, invite_issuer_did
        invitation_id, from_did, err = self._verify_invite_notice(
            body, invite_withdraw_signing_input)
        if err:
            return err
        if not self._store:
            return "200 OK", '{"status":"received"}'
        row = self._store.get_pending_invite_row(invitation_id)
        invite = (row or {}).get("invite") or {}
        # Theirs (they issued it, not us), and still waiting for an answer.
        if (not row or row.get("status") not in ("pending", "accepting")
                or invite_issuer_did(invite) != from_did
                or from_did == self._own_gateway_did()):
            return "200 OK", '{"status":"received"}'
        self._store.mark_invite_status(invitation_id, "withdrawn")
        await self._send_to_identity(self._own_gateway_did(), json.dumps({
            "type": "friend_request_dismissed",
            "invitation_id": invitation_id,
            "withdrawn": True,
            "acceptance_failed": row.get("status") == "accepting",
        }))
        return "200 OK", '{"status":"ok"}'

    async def _handle_invite_decline_post(self, body: bytes, *, _sealed: bool = False) -> tuple[str, str]:
        """Handle POST /invite/decline: the invitee's gateway says our request was
        ignored. Signed by the invitee's gateway key, and only honored for a still
        pending request this gateway sent to exactly that did, so nobody else can
        cancel it. The request is marked declined and the owner's UI drops it."""
        from .gateway import invite_decline_signing_input, invite_issuer_did
        invitation_id, from_did, err = self._verify_invite_notice(
            body, invite_decline_signing_input)
        if err:
            return err
        if not self._store:
            return "200 OK", '{"status":"received"}'
        row = self._store.get_pending_invite_row(invitation_id)
        invite = (row or {}).get("invite") or {}
        # Ours (we issued it), still pending, and addressed to the decliner.
        if (not row or row.get("status") != "pending"
                or invite_issuer_did(invite) != self._own_gateway_did()
                or row.get("target_did") != from_did):
            return "200 OK", '{"status":"received"}'
        self._store.mark_invite_status(invitation_id, "declined")
        sender = ""
        try:
            sender = self._store.get_pending_invite_sender(invitation_id) or ""
        except Exception:
            pass
        await self._send_to_identity(sender or self._own_gateway_did(), json.dumps({
            "type": "friend_request_dismissed",
            "invitation_id": invitation_id,
            "declined": True,
        }))
        return "200 OK", '{"status":"ok"}'

    async def _handle_invite_accept_post(self, body: bytes) -> tuple[str, str]:
        """Handle POST /invite/accept — receive acceptance from acceptor's gateway.

        Creates a symmetric RelationshipCertificate on the requester's side,
        persists it, and broadcasts contact_added to connected browsers.
        """
        try:
            data = json.loads(body)
        except Exception:
            return "400 Bad Request", '{"error":"invalid JSON"}'

        if data.get("@type") != "InviteAcceptance":
            return "400 Bad Request", '{"error":"wrong @type"}'

        invitation_id = data.get("invitation_id", "")
        acceptor_cert = data.get("certificate")
        acceptor_did = data.get("from_did", "")
        acceptor_pub_hex = data.get("from_pub_hex", "")

        if not invitation_id or not acceptor_pub_hex:
            return "400 Bad Request", '{"error":"missing fields"}'

        from .federation import (
            RelationshipCertificate, Capability,
            call_binding_capability, CALL_BINDING_CAP, _caps_have,
        )
        from .didkey import pub_key_to_did

        # Verify from_pub_hex is valid and matches from_did if provided
        try:
            expected_did = pub_key_to_did(bytes.fromhex(acceptor_pub_hex))
        except Exception:
            return "400 Bad Request", '{"error":"invalid from_pub_hex"}'
        if acceptor_did and expected_did != acceptor_did:
            return "400 Bad Request", '{"error":"from_did/from_pub_hex mismatch"}'

        # R11: trust revocation check for acceptor
        acceptor_did = expected_did
        if self._store and acceptor_did:
            if self._store.is_subject_revoked("peer_did", acceptor_did):
                self._store.save_security_event(
                    "trust_revoked_invite_accept_rejected", "warning",
                    details=f"peer_did={acceptor_did}",
                )
                return "403 Forbidden", '{"error":"trust_revoked_peer"}'

        # Verify a pending invite actually exists for this invitation_id
        if not self._store:
            return "503 Service Unavailable", '{"error":"no store"}'
        _inv_row = self._store.get_pending_invite_row(invitation_id)
        if not _inv_row:
            return "400 Bad Request", '{"error":"no matching pending invite"}'
        # Only a request this gateway sent can be accepted, and only once while it
        # is live. An accepted, expired or revoked (contact removed since) invite
        # must not re-add the peer: replaying an old acceptance after the nonce
        # window would otherwise re-friend a removed contact without consent.
        _inv = _inv_row["invite"] if isinstance(_inv_row["invite"], dict) else {}
        _inv_issuer = _inv.get("issuer") if isinstance(_inv.get("issuer"), dict) else {}
        if _inv_issuer.get("public_key") != self.agent.identity_pub_bytes.hex():
            return "400 Bad Request", '{"error":"no matching pending invite"}'
        # Withdrawn before this acceptance arrived: we will not add them, and a
        # 410 tells the acceptor's gateway not to add us either.
        if _inv_row["status"] == "withdrawn":
            return "410 Gone", '{"error":"invite_withdrawn"}'
        if _inv_row["status"] == "accepted" and self._store.matches_invite_accept_receipt(invitation_id, acceptor_cert):
            # Lost responses can be retried, but a removed/expired relationship
            # or a different certificate never recreates contact authorization.
            from .handshake import _ed25519_verify
            try:
                replay_cert = RelationshipCertificate.from_dict(acceptor_cert)
                if (replay_cert.issuer == acceptor_pub_hex and replay_cert.subject == self.agent.identity_pub_bytes.hex()
                        and replay_cert.verify(_ed25519_verify)):
                    return "200 OK", '{"status":"already_accepted"}'
            except Exception:
                pass
        if _inv_row["status"] != "pending":
            self._store.save_security_event(
                "invite_accept_not_pending", "warning",
                details=f"status={_inv_row['status']} acceptor_did={acceptor_did}",
            )
            return "409 Conflict", '{"error":"invite_not_pending"}'
        try:
            _inv_exp = float(_inv.get("expires_at") or 0)
        except (TypeError, ValueError):
            _inv_exp = 0.0
        if _inv_exp <= time.time():
            return "410 Gone", '{"error":"invite_expired"}'

        # Bind the acceptance to the DID the invite was actually issued to. Without
        # this, the pending invite is confirmed for anyone who learns the
        # invitation_id, letting a stranger accept an invite meant for someone else
        # and inject a relationship (the stored row IS the authorization). The
        # target DID was recorded by save_pending_invite; a blank/legacy target
        # ("" or "unknown") is treated as unbound and skipped.
        _recorded_target = _inv_row["target_did"]
        if _recorded_target and _recorded_target not in ("unknown",):
            if expected_did != _recorded_target:
                self._store.save_security_event(
                    "invite_accept_target_mismatch", "warning",
                    details=f"expected={_recorded_target} got={expected_did}",
                )
                return "403 Forbidden", '{"error":"acceptor is not the invited target"}'

        my_pub_hex = self.agent.identity_pub_bytes.hex()

        # The acceptance MUST carry a certificate the acceptor signed with the
        # private key behind acceptor_pub_hex; verifying it (below) is the proof the
        # accepter actually holds that key. Without it, anyone who learns the
        # invitation_id plus the invited party's PUBLIC key/DID (the address the
        # inviter typed) could accept the invite and inject their own browser E2E key
        # and delivery gateway — an E2E MITM. The legitimate acceptance always
        # includes it (gateway.py builds it), so requiring it breaks nothing.
        if not acceptor_cert:
            if self._store:
                self._store.save_security_event(
                    "invite_accept_missing_certificate", "warning",
                    details=f"acceptor_did={acceptor_did}",
                )
            return "400 Bad Request", '{"error":"missing certificate"}'

        if acceptor_cert:
            from .handshake import _ed25519_verify
            try:
                parsed_cert = RelationshipCertificate.from_dict(acceptor_cert)
            except Exception:
                return "400 Bad Request", '{"error":"invalid certificate"}'
            if parsed_cert.issuer != acceptor_pub_hex:
                return "400 Bad Request", '{"error":"certificate issuer mismatch"}'
            if parsed_cert.subject != my_pub_hex:
                return "400 Bad Request", '{"error":"certificate subject mismatch"}'
            if not parsed_cert.verify(_ed25519_verify):
                return "400 Bad Request", '{"error":"invalid certificate signature"}'

        # Nonce replay check
        if invitation_id and self._store:
            if self._store.has_seen_invite_nonce(str(invitation_id), ttl_seconds=86400):
                return "409 Conflict", '{"error":"replay_detected"}'

        # Build requester's symmetric cert (Alice is issuer, Bob is subject)
        # R86: advertise our own call binding, and mark the subject (Bob) too when his
        # returned cert advertised it, so this stored cert tells us Bob is call-capable.
        _rel_caps = [Capability(with_="stash://dm/", can="crud/write"), call_binding_capability()]
        if acceptor_cert and _caps_have(parsed_cert.capabilities, CALL_BINDING_CAP):
            _rel_caps.append(call_binding_capability(peer=True))
        cert = RelationshipCertificate(
            issuer=my_pub_hex,
            subject=acceptor_pub_hex,
            capabilities=_rel_caps,
        )
        cert.sign(self.agent.identity_key)

        if self._store:
            _owner = self._store.get_pending_invite_sender(invitation_id) if invitation_id else ""
            self._store.save_invite_accept_receipt(invitation_id, acceptor_cert, cert.to_dict(), acceptor_did, _owner)
            self._store.prune_invite_nonces(time.time() - 86400)
            # Our own live request was accepted. Removing a contact cancels the
            # requests pending to them, so this one was sent after the removal:
            # the owner chose to add this person again, so lift the revocation.
            self._lift_revocation_on_readd(acceptor_did)
            self._save_peer_name_if_unknown(acceptor_did, data.get("from_display_name"))
            # Pin their ML-DSA-87 key from the acceptance (its binding is signed
            # by the acceptor's identity), not from a later discovery.
            self._pin_peer_pq_sig(acceptor_did, data.get("from_pq_sig_pub"),
                                  data.get("from_pq_sig_bind"), "invite")
            asyncio.create_task(self._sync_cert_to_pod(cert.to_dict()))
            if invitation_id:
                self._store.mark_invite_status(invitation_id, "accepted")
            await self._settle_other_invites_for_peer(expected_did, invitation_id)

        # Register acceptor's gateway URL so relay routing works immediately
        acceptor_gw_http = data.get("from_gateway_http_url", "")
        # SSRF-validate before pinning (this is first-seen-wins), matching the other
        # peer-gateway record sites (/relay, discover). A hostile URL here would
        # redirect the victim's later DMs to an attacker-chosen endpoint.
        if acceptor_gw_http and acceptor_did and (await async_validate_url(_is_safe_gateway_url, acceptor_gw_http)):
            self._record_peer_gateway(acceptor_did, acceptor_gw_http)
            # Fetch their inbound keys now, so the first messages go sealed.
            self._pxe_discover_now(acceptor_did, self._resolve_peer_gateway(acceptor_did) or acceptor_gw_http)

        pod_client = self._pod_client()
        if pod_client:
            self.dm_clients[cert.certificate_id] = (cert, pod_client)

        # Scope contact_added to the INVITER (the local user whose invite was
        # accepted) rather than broadcasting the new cert + peer E2E key to every
        # session on the gateway. The pending invite's issuer.did is that user.
        _contact_event = {
            "type": "contact_added",
            "certificate": cert.to_dict(),
            "peer_did": acceptor_did,
            "invitation_id": invitation_id,
            # Acceptor's browser E2E key (from the acceptance) so our client caches the
            # right key for the first outgoing DM, overriding the gateway key cached at
            # discover time. (The sealed-relay layer still uses the gateway store key.)
            "x25519_pub": data.get("from_e2e_key") or None,
        }
        _inviter_did = ""
        if invitation_id and self._store:
            _pend = self._store.get_pending_invite(invitation_id)
            if _pend:
                _inviter_did = (_pend.get("issuer") or {}).get("did") or ""
        # Only narrow when the inviter is confidently matched to live sockets;
        # otherwise fall back to broadcast so the "new contact" event is never
        # silently dropped (e.g. inviter offline, or an identity/delegation
        # mismatch we can't resolve here). Broadcast is single-user-safe.
        _targets = self._sockets_for(_inviter_did) if _inviter_did else []
        if _targets:
            _payload = json.dumps(_contact_event)
            for _ws in _targets:
                try:
                    await _ws.send(_payload)
                except Exception:
                    pass
        else:
            await self.broadcast(_contact_event)
        # Persist the acceptor's browser E2E key (separate from the gateway store key)
        # so it survives a contacts-list refresh and isn't clobbered by the store key.
        _acc_e2e = data.get("from_e2e_key")
        if _acc_e2e and acceptor_did and self._store:
            self._store.save_e2e_key(acceptor_did, _acc_e2e)

        return "200 OK", '{"status":"ok"}'

    async def _handle_devices_post(self, body: bytes) -> tuple[str, str]:
        """POST /devices — a RELATED peer gateway fetches this user's device E2E
        roster for cross-gateway multi-device DM fanout.

        Gated so strangers cannot enumerate devices: the request is signed with
        the requester's did:key Ed25519 over f"{requester}|{target}|{ts}|{nonce}"
        AND the requester must already hold a (non-revoked) relationship with
        this gateway's user. Returns [{device_id, pub_b64u}] — public keys only.
        Replay of a fresh request is harmless (read-only, same response), so
        freshness is a timestamp window rather than a nonce ledger.
        """
        try:
            data = json.loads(body)
        except Exception:
            return "400 Bad Request", '{"error":"invalid JSON"}'
        requester = data.get("requester_did", "")
        target = data.get("target_did", "")
        ts = data.get("ts", "")
        nonce = data.get("nonce", "")
        sig_b64 = data.get("signature", "")
        if not all([requester, target, ts, nonce, sig_b64]):
            return "400 Bad Request", '{"error":"missing fields"}'
        # Freshness: +-5 min.
        try:
            _t = datetime.fromisoformat(ts)
            if _t.tzinfo is None:
                return "400 Bad Request", '{"error":"invalid_ts"}'
            if abs((datetime.now(timezone.utc) - _t).total_seconds()) > 300:
                return "400 Bad Request", '{"error":"stale_request"}'
        except (ValueError, TypeError):
            return "400 Bad Request", '{"error":"invalid_ts"}'
        # Only answer for OUR user (no directory service).
        from .didkey import pub_key_to_did, did_to_pub_key
        own_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if target != own_did:
            return "404 Not Found", '{"error":"unknown_target"}'
        # Signature by the requester's did:key.
        try:
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
            pub = Ed25519PublicKey.from_public_bytes(did_to_pub_key(requester))
            import base64 as _b64
            raw_sig = _b64.urlsafe_b64decode(sig_b64 + "=" * (-len(sig_b64) % 4))
            pub.verify(raw_sig, f"{requester}|{target}|{ts}|{nonce}".encode())
        except Exception:
            return "401 Unauthorized", '{"error":"invalid signature"}'
        # Relationship gate: only contacts may fetch the roster.
        if not self._store or requester in getattr(self, "_revoked_dids", set()):
            return "403 Forbidden", '{"error":"not_related"}'
        if not self._store.get_relationship_by_did(requester):
            return "403 Forbidden", '{"error":"not_related"}'
        # Roster: only the account that owns the relationship with the requester may
        # expose its device keys. When the owner cannot be resolved (legacy rows saved
        # without an owner) never return the union of every account's device keys,
        # which would let one contact enumerate other accounts on a multi-account
        # gateway. A gateway holding device keys for exactly one account, where no
        # OTHER account owns contacts, has no other account to leak, so that
        # account is the owner. (One account with keys among several accounts with
        # contacts says nothing about whose contact the requester is.)
        owner = self._store.get_relationship_owner(requester)
        if not owner:
            _accounts = self._store.list_device_key_accounts()
            if len(_accounts) == 1:
                _others = set(self._store.list_relationship_owners()) - {_accounts[0]}
                owner = "" if _others else _accounts[0]
        devices = self._store.list_device_e2e_keys(owner) if owner else []
        # A contact knows this account by the gateway's DID, so each device's
        # cert chain starts with the gateway certifying the owner account.
        if any("xwing_pub" in d for d in devices) and str(owner).startswith("did:key:"):
            try:
                from .device_cert import issue_device_cert
                gw_cert = issue_device_cert(self.agent.identity_key, owner, ttl_days=30)
                for d in devices:
                    if "xwing_pub" in d:
                        d["device_certs"] = [gw_cert, *d.get("device_certs", [])]
            except Exception:
                logger.debug("device roster cert skipped", exc_info=True)
        return "200 OK", json.dumps({"devices": devices[:16]})

    # ── PXE1 envelopes: the receive path (docs/RELAY_ENVELOPE.md) ──────────
    #
    # The unlocked gateway and the locked face (locked_front.py) share
    # _handle_pxe_post: the outer shape check and the memory of boxes already
    # taken. They differ in _pxe_accept: the unlocked gateway opens the box and
    # dispatches the inner object; the locked face spools the box unopened and
    # the drain calls _pxe_open_and_dispatch after unlock.

    def _pxe_seen_memory(self) -> tuple:
        mem = self.__dict__.get("_pxe_seen_boxes")
        if mem is None:
            mem = (set(), deque())
            self.__dict__["_pxe_seen_boxes"] = mem
        return mem

    def _pxe_seen(self, digest: bytes) -> bool:
        return digest in self._pxe_seen_memory()[0]

    def _pxe_remember(self, digest: bytes) -> None:
        seen, order = self._pxe_seen_memory()
        if digest in seen:
            return
        seen.add(digest)
        order.append(digest)
        while len(order) > _PXE_SEEN_MAX:
            seen.discard(order.popleft())

    async def _handle_pxe_post(self, outer: dict, client_ip: str = "unknown") -> tuple[str, str]:
        """A PXE1 outer object posted to /relay. The answer depends only on the
        outer object: 400 for a malformed one, "duplicate" for a box taken
        before, 429 when busy, else 202 (eph 0) or 200 (eph 1)."""
        from . import relay_envelope as _re
        try:
            epoch, eph, adm, box = _re.parse_outer(outer)
        except _re.EnvelopeError:
            return PXE_BAD
        # Admission (docs/RELAY_ENVELOPE.md): every key is tried, the match (or
        # its absence) picks the quota, and the tag goes no further: what is
        # stored or dispatched below has no "adm".
        keys, quota = self._adm_parts()
        key = keys.match(epoch, box, adm)
        digest = hashlib.sha384(box).digest()
        if self._pxe_seen(digest):
            return PXE_DUPLICATE
        # Durable envelopes count against the quota in both phases, so a sender
        # cannot tell a locked gateway from an unlocked one by counting.
        charged = not eph
        if charged and not quota.reserve(key, len(box)):
            return PXE_BUSY
        try:
            answer = await self._pxe_accept({"pxe": 1, "epoch": epoch, "eph": eph, "box": outer["box"]},
                                            eph, client_ip)
        except BaseException:
            if charged:
                quota.release(key, len(box))
            raise
        if answer[0].startswith("2"):
            self._pxe_remember(digest)
        elif charged:
            quota.release(key, len(box))
        return answer

    def _adm_parts(self) -> tuple:
        """``(AdmissionKeys, AdmissionQuota)`` of this phase."""
        keys = self.__dict__.get("_adm_keys")
        quota = self.__dict__.get("_adm_quota")
        if keys is None or quota is None:
            from .admission import AdmissionKeys, AdmissionQuota
            keys = self.__dict__.setdefault("_adm_keys", AdmissionKeys())
            quota = self.__dict__.setdefault("_adm_quota", AdmissionQuota())
        return keys, quota

    # ── the receive-side downgrade rule (docs/RELAY_ENVELOPE.md) ───────────

    def _pxe_note_sealed_sender(self, did: str) -> None:
        """*did* (authenticated) sent us a relay inside an envelope that opened."""
        known = self.__dict__.setdefault("_pxe_inbound_seen", set())
        if not did or did in known or not getattr(self, "_store", None):
            return
        try:
            if self._store.note_peer_pxe_inbound(did):
                if len(known) >= 4096:
                    known.clear()
                known.add(did)
        except Exception:
            logger.debug("could not record a sealed sender", exc_info=True)

    def _pxe_downgrade(self, did: str, route: str, content_type: str) -> bool:
        """True (and a security event) when a plaintext relay or sealed_dm comes
        from *did*, a peer recorded PXE-capable that has sent us PXE1: it never
        sends anything else, so this one is a replay or a downgrade."""
        store = getattr(self, "_store", None)
        if store is None or not did:
            return False
        try:
            if not store.peer_pxe_downgrade_guarded(did):
                return False
        except Exception:
            return False
        last = self.__dict__.setdefault("_pxe_downgrade_logged", {})
        now = time.monotonic()
        if now - last.get(did, -1e9) >= 600:
            if len(last) >= 4096:
                last.clear()
            last[did] = now
            logger.warning("dropped a relay sent outside the sealed envelope by %s", did)
            try:
                store.save_security_event(
                    "pxe_downgrade_dropped", "warning",
                    details=f"peer_did={did} route={route} content_type={content_type or 'dm'}")
            except Exception:
                pass
        return True

    @staticmethod
    def _pxe_downgrade_answer(outer_content_type) -> tuple[str, str]:
        """What any accepted relay of this kind gets when nobody can take it now
        (the locked gateway's answer too)."""
        if outer_content_type in (None, "", "sealed_dm"):
            return "202 Accepted", '{"status":"stored"}'
        return "200 OK", '{"status":"received"}'

    async def _pxe_accept(self, outer: dict, eph: int, client_ip: str) -> tuple[str, str]:
        """Unlocked: open the box and dispatch what is inside (any inner answer
        but busy becomes the eph answer)."""
        status = await self._pxe_open_and_dispatch(outer, client_ip)
        if not eph and (status.startswith("5") or status.startswith("429")):
            return PXE_BUSY
        return pxe_answer(eph)

    async def _pxe_open_and_dispatch(self, outer: dict, client_ip: str) -> str:
        """Open *outer* with the inbound key of its epoch and run the inner
        object through the handler of its route. Returns the inner HTTP status;
        a box that does not open is counted and answered as stored."""
        from . import relay_envelope as _re
        ks = getattr(self, "_inbound_keys", None)
        try:
            if ks is None:
                raise _re.EnvelopeError()
            route, inner = _re.open_envelope(outer, self._own_gateway_did(), ks.key_for(outer.get("epoch")))
        except _re.EnvelopeError:
            self._pxe_unopened = getattr(self, "_pxe_unopened", 0) + 1
            logger.info("a sealed relay envelope did not open (%d since start)", self._pxe_unopened)
            return PXE_STORED[0]
        try:
            status, _resp = await self._pxe_dispatch_inner(route, inner, client_ip)
        except Exception:
            logger.debug("a sealed relay envelope failed in its handler", exc_info=True)
            status = "400 Bad Request"
        return status

    async def _pxe_dispatch_inner(self, route: str, inner: dict, client_ip: str) -> tuple[str, str]:
        """Dispatch an opened envelope's inner object as if posted to *route*."""
        try:
            raw = json.dumps(inner, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        except (TypeError, ValueError):
            return "400 Bad Request", '{"error":"invalid JSON"}'
        if len(raw) > PXE_INNER_LIMITS.get(route, 0):
            return "413 Content Too Large", '{"error":"payload_too_large"}'
        if route == "/relay":
            return await self._handle_relay_post(raw, client_ip=client_ip, _sealed=True, _data=inner)
        if route == "/relay/receipt":
            return await self._handle_relay_receipt_post(raw, _sealed=True)
        if route == "/invite":
            return await self._handle_invite_post(raw, _sealed=True)
        if route == "/invite/decline":
            return await self._handle_invite_decline_post(raw, _sealed=True)
        if route == "/invite/withdraw":
            return await self._handle_invite_withdraw_post(raw, _sealed=True)
        return "400 Bad Request", '{"error":"invalid JSON"}'

    async def _handle_relay_receipt_post(self, body: bytes, *, _sealed: bool = False) -> tuple[str, str]:
        """Handle POST /relay/receipt: a peer's signed read receipt (R10.1.2).

        ``_sealed``: the body came out of a PXE1 envelope (a plain one from a
        sender that only seals to us is dropped, see :meth:`_pxe_downgrade`)."""
        try:
            rdata = json.loads(body)
            from_did = rdata.get("from_did", "")
            to_did = rdata.get("to_did", "")
            message_id = rdata.get("message_id", "")
            thread_id = rdata.get("thread_id", "")
            timestamp = rdata.get("timestamp", "")
            signature = rdata.get("signature", "")
            if not all([from_did, to_did, message_id, timestamp, signature]):
                return "400 Bad Request", '{"error":"missing fields"}'
            # Reject receipts from revoked senders
            if from_did in self._revoked_dids:
                return "403 Forbidden", '{"error":"sender revoked"}'
            # Receipts come from did:key contacts only; another form would be
            # resolved by a blocking network fetch inside verify_relay_message.
            if not isinstance(from_did, str) or not from_did.startswith("did:key:"):
                return "400 Bad Request", '{"error":"invalid signature"}'
            # Verify Ed25519 signature over (from_did, to_did, message_id, "", timestamp)
            from .relay import verify_relay_message
            if not verify_relay_message(from_did, to_did, message_id, "", timestamp, signature):
                return "400 Bad Request", '{"error":"invalid signature"}'
            if _sealed:
                self._pxe_note_sealed_sender(from_did)
            elif self._pxe_downgrade(from_did, "/relay/receipt", "read_receipt"):
                return "200 OK", '{"status":"ok"}'  # as an accepted receipt
            # Only deliver receipts from a peer we hold a relationship with,
            # who isn't blocked by the recipient — a stranger or blocked sender
            # gets a 200 with no delivery (no reveal), mirroring the presence/
            # typing relay gates.
            if (not self._authorized_relationship(from_did)
                    or self._is_blocked_for(to_did, from_did)):
                return "200 OK", '{"status":"ok"}'
            receipt_event = json.dumps({
                "type": "read_receipt",
                "from_did": from_did,
                "to_did": to_did,
                "message_id": message_id,
                "thread_id": thread_id,
                "timestamp": timestamp,
            })
            # to_did is this gateway's did (federated relationships are
            # gateway to gateway); the reader's contact lives under the
            # local account that holds the relationship.
            _rcpt_owner = ""
            if self._store:
                try:
                    _rcpt_owner = self._store.get_relationship_owner(from_did) or ""
                except Exception:
                    _rcpt_owner = ""
            await self._send_to_identity(_rcpt_owner or to_did, receipt_event)
            return "200 OK", '{"status":"ok"}'
        except Exception:
            return "400 Bad Request", '{"error":"bad request"}'

    async def _handle_relay_post(self, body: bytes, client_ip: str = "unknown", *,
                                 _sealed: bool = False, _data=None) -> tuple[str, str]:
        """Handle POST /relay — verify signature, deliver to connected client.

        ``_sealed=True``: *_data* is the inner object of a PXE1 envelope that
        opened (see :meth:`_pxe_dispatch_inner`). Quarantine and the per-IP rate
        limit were applied to the envelope, so they are not applied again.
        """
        if _sealed:
            data = _data
            if not isinstance(data, dict) or "pxe" in data or data.get("content_type") == "sealed_dm":
                return "400 Bad Request", '{"error":"invalid JSON"}'  # no envelope in an envelope
        else:
            try:
                data = json.loads(body)
            except Exception:
                return "400 Bad Request", '{"error":"invalid JSON"}'
        if not _relay_shape_ok(data):
            return "400 Bad Request", '{"error":"invalid_relay_fields"}'
        # The content type as posted (a sealed_dm is replaced by what it holds).
        _outer_ct = data.get("content_type") if isinstance(data, dict) else None

        # R9: federation quarantine mode
        if not _sealed and os.environ.get("PROXION_FEDERATION_QUARANTINE") == "1" and self._store:
            import uuid as _uuid_q, hashlib as _hl_q
            _q_sha256 = _hl_q.sha256(body).hexdigest()
            if self._store.has_duplicate_quarantine_payload("relay", _q_sha256):
                return "409 Conflict", '{"error":"duplicate_quarantine_payload"}'
            try:
                self._store.add_quarantine_item(
                    id=str(_uuid_q.uuid4()),
                    item_type="relay",
                    source_identity=data.get("from_webid"),
                    payload_json=body.decode("utf-8", errors="replace"),
                    reason="federation_quarantine_mode",
                    created_at=time.time(),
                    payload_sha256=_q_sha256,
                    source_ip=client_ip,
                )
            except Exception:
                pass
            return "202 Accepted", '{"status":"quarantined"}'

        # R11: trust revocation check for relay sender
        _relay_from = (data.get("from_webid") or "") if isinstance(data, dict) else ""
        _relay_gw = (data.get("origin_gateway_url") or "") if isinstance(data, dict) else ""
        if self._store and _relay_from:
            if self._store.is_subject_revoked("peer_did", _relay_from):
                if self._store:
                    self._store.save_security_event(
                        "trust_revoked_relay_rejected", "warning",
                        details=f"peer_did={_relay_from}",
                    )
                return "403 Forbidden", '{"error":"trust_revoked_peer"}'
        if self._store and _relay_gw:
            if self._store.is_subject_revoked("gateway_url", _relay_gw):
                if self._store:
                    self._store.save_security_event(
                        "trust_revoked_relay_rejected", "warning",
                        details=f"gateway_url={_relay_gw}",
                    )
                return "403 Forbidden", '{"error":"trust_revoked_gateway"}'
        # Blocked sender: silently ACCEPT (200) but do not deliver anything —
        # DMs, room messages, reactions, voice signals. Returning 200 (not 403)
        # avoids revealing to the sender that they've been blocked. Previously the
        # relay receive path never checked the blocklist, so a blocked user's
        # messages still reached the recipient (block only worked on send + pod).
        # Coarse pre-dispatch gate (owner not yet known here; the per-owner check happens
        # in each content handler). Owner-less keeps the legacy global behavior (R90 B).
        if _relay_from and self._is_blocked_for("", _relay_from):
            logger.info("Dropped relay content from blocked sender %s", _relay_from[:24])
            return "200 OK", '{"status":"received"}'

        if not _sealed:
            now = time.time()
            self._prune_relay_rate_limiter(now)
            bucket = self._relay_rate_limiter.setdefault(client_ip, deque())
            while bucket and (now - bucket[0]) >= 60:
                bucket.popleft()
            if len(bucket) >= 60:
                return "429 Too Many Requests", '{"error":"rate limit exceeded"}'
            bucket.append(now)

            # A PXE1 sealed relay envelope: everything else is inside the box.
            if isinstance(data, dict) and "pxe" in data:
                return await self._handle_pxe_post(data, client_ip)
        # The downgrade rule (docs/RELAY_ENVELOPE.md "Pinning and downgrade")
        # is applied once the sender is authenticated, below: a forged sender
        # gets the usual refusal and logs nothing.

        # Reject unknown top-level keys
        _ALLOWED_RELAY_KEYS = frozenset({
            "from_webid", "from_display_name", "to_webid", "message_id", "content", "timestamp",
            "signature", "relay_nonce", "display_name", "origin_gateway_url",
            "sender_webid", "message_scope",
            # the message a DM or room message replies to (charset-checked below)
            "reply_to_id",
            # E2E keys
            "e2e", "nonce", "msg_num", "key_header", "ratchet_pub", "pn", "x25519_pub",
            # post-quantum ratchet fields (command_validation.PQ_DM_KEYS)
            "kem", "pq_pub", "pq_ct", "pq_ref",
            # E2E-sealed DM edit, reaction and file header version
            "e2e_v",
            # chain-integrity fields
            "seq_num", "prev_hash",
            # voice signaling
            "content_type", "signal_type", "signal_data", "session_id",
            # sealed relay
            "sealed_payload",
            # file relay (≤96 KB base64; enforced below)
            "file",
            # room federation (R29)
            "room_id", "room_name", "status", "status_message", "updated_at", "from_display_name", "cert_id", "thread_id", "source", "local",
            # voice channel federation (R33)
            "channel_id", "peer_gateway_url", "peer_webid", "target_webid", "action",
            # chunked file transfer (R39)
            "file_id", "filename", "mime_type", "size_bytes", "total_chunks", "seq", "data", "reason",
            # room moderation federation (R-C1)
            "webid", "expires_at",
            # reaction relay (room_reaction had emoji un-whitelisted -> 400 in
            # production; masked because tests call the handler directly) + dm_reaction
            "emoji",
            # dm_edit relay; room_edit also carries when the edit was made
            "new_content", "edited_at",
            # dm_disappear_timer relay
            "ms",
            # room emoji federation deltas (R59G) — same class of bug as the
            # room_reaction "emoji" note above, caught by the R60D E2E test
            # BEFORE production this time: handler-level unit tests bypass this
            # allowlist entirely.
            "name", "mime", "data_b64",
            # room rename/topic (room_update)
            "topic",
            # ephemeral relay envelope signature (R55): full-payload Ed25519 sig by
            # the relaying gateway, verified against relay_sig_did over relay_ts.
            "relay_sig_did", "relay_ts",
        })
        if data.get("content_type") == "native_media_query":
            _ALLOWED_RELAY_KEYS = _ALLOWED_RELAY_KEYS | {"media_digest", "payload", "header_digest", "operation", "request_id", "expected_pub", "native_direct_v"}
        if data.get("content_type") == "native_direct_control":
            _ALLOWED_RELAY_KEYS = _ALLOWED_RELAY_KEYS | {"native_direct_v", "message_id", "to_device_id", "from_device_id", "frame"}
        if data.get("content_type") == "room_direct_control":
            _ALLOWED_RELAY_KEYS = _ALLOWED_RELAY_KEYS | {"to_device_id", "from_device_id", "control", "proof"}
        if data.get("content_type") == "pxe_admission":
            _ALLOWED_RELAY_KEYS = _ALLOWED_RELAY_KEYS | {"admission_key"}
        if data.get("content_type") == "native_ref":
            _ALLOWED_RELAY_KEYS = _ALLOWED_RELAY_KEYS | {"native_ref_v", "native_action_v", "file_id", "author", "parent_header_digest", "operation", "expected_pub", "request_id", "payload", "to_device_id"}
        if data.get("content_type") == "native_edit":
            _ALLOWED_RELAY_KEYS = _ALLOWED_RELAY_KEYS | {"native_edit_v", "file_id", "native_sequence", "parent_header_digest", "recipient_pub", "payload", "media_digest", "header_digest", "operation", "request_id", "expected_pub"}
        if _sealed:
            # The signed claim of the sender's gateway URL rides only inside a seal.
            _ALLOWED_RELAY_KEYS = _ALLOWED_RELAY_KEYS | {"origin_gateway_url_ts", "origin_gateway_url_sig"}
        _unknown = set(data.keys()) - _ALLOWED_RELAY_KEYS
        if _unknown:
            return "400 Bad Request", '{"error":"unknown_relay_fields"}'

        # File relay: enforce per-field size limit (96 KB base64 ≈ 72 KB binary)
        if "file" in data:
            _file_field = data["file"]
            _b64_len = len(_file_field.get("data_b64", "")) if isinstance(_file_field, dict) else 0
            if _b64_len > 131072:  # 128 KiB base64
                return "413 Content Too Large", '{"error":"file_too_large_for_relay"}'

        # ── R55: signed-envelope enforcement for ephemeral content_type relays ──
        # Runs BEFORE any content_type dispatch. Require a valid full-payload
        # envelope signature (binds op-specific fields like emoji/action/ms/
        # new_content, not just the fixed set) and bind from_webid to the signing
        # gateway so a peer gateway can't forge another's from_webid. Unknown/
        # invalid/forged → 200 no-reveal (don't act).
        #   Self-signed (from_webid IS the signing gateway → from_webid == signer):
        #     DM secondary ops + voice_signal.
        #   Member-signed (from_webid is a MEMBER did → TOFU continuity binding):
        #     room ops + file transfer + voice channel join/leave.
        #   Channel-bound (no from_webid; bind the SIGNER to a channel participant):
        #     voice_channel_peer_joined/peer_present — the signing gateway must
        #     participate in the channel, else it could inject a fake peer.
        _SELF_SIGNED_TYPES = (
            "dm_reaction", "dm_edit", "dm_delete", "dm_pin", "dm_disappear_timer",
            "voice_signal", "contact_removed", "native_media_query", "native_edit", "native_ref", "native_direct_control",
            "pxe_admission")
        _MEMBER_SIGNED_TYPES = (
            "room_message", "room_reaction", "room_edit", "room_delete", "room_moderation",
            "room_emoji", "room_update", "room_direct_control",
            "voice_channel_join", "voice_channel_leave",
            # presence/typing carry a CONTACT's from_webid (≠ the signing gateway),
            # so bind from_webid→signer like the other member ephemerals; the seed is
            # authorized by an existing relationship (see _relay_seed_authorized).
            "presence", "typing")
        _CHANNEL_SIGNED_TYPES = (
            "voice_channel_peer_joined", "voice_channel_peer_present")
        _ct = data.get("content_type")
        if _ct in _SELF_SIGNED_TYPES or _ct in _MEMBER_SIGNED_TYPES or _ct in _CHANNEL_SIGNED_TYPES:
            from .relay import verify_relay_envelope
            _from = data.get("from_webid", "")
            _signer = data.get("relay_sig_did", "")
            # Verify the full-payload envelope signature BEFORE any binding logic so
            # an unauthenticated POST can never reach the TOFU seed: a forged
            # relaygw:<victim> binding permanently drops the victim's real federated
            # traffic. Unknown/invalid/forged → 200 no-reveal (don't act, don't seed).
            if not verify_relay_envelope(data):
                return "200 OK", '{"status":"received"}'
            if _ct in _SELF_SIGNED_TYPES:
                _bound = (_signer == _from)
            elif _ct in _MEMBER_SIGNED_TYPES:
                # Privileged room-admin relays (moderation/emoji) must not be
                # authorized by a first-use TOFU binding — that lets an attacker
                # grab the owner's never-inbound-relayed identity. Require the
                # signer binding to already be established by prior normal traffic.
                _privileged = _ct in ("room_moderation", "room_emoji", "room_update")
                # room_edit/room_delete keep TOFU for the author branch (a member
                # editing their OWN message on first contact), but their
                # owner-authority branch (rewrite/delete ANY message as the room
                # creator) must not be honored off a first-use seed. Capture whether
                # the signer binding was ALREADY established, BEFORE the seed below
                # can create it, and hand it to the handler.
                _scope = data.get("room_id", "") or data.get("channel_id", "")
                # A room's host may forward a member on a third gateway (hub fan-out).
                _vouch = _ct.startswith("room_")
                if _ct in ("room_edit", "room_delete"):
                    data["_relay_sender_established"] = self._relay_sender_gateway_ok(
                        _from, _signer, require_established=True, may_seed=False,
                        room_id=_scope, room_host_vouch=_vouch)
                # Seed a NEW binding only when from_webid is authorized for the
                # relay target it names (a member of the local room, or a DM peer
                # for file transfers). A stranger's validly-signed POST must not
                # create a relaygw:<stranger> row. First-contact federation from a
                # registered (federated) member still seeds and delivers.
                _may_seed = self._relay_seed_authorized(data, _ct, _from)
                _bound = self._relay_sender_gateway_ok(
                    _from, _signer, require_established=_privileged, may_seed=_may_seed,
                    room_id=_scope, room_host_vouch=_vouch)
            else:  # _CHANNEL_SIGNED_TYPES — bind the signer to a channel participant
                _bound = self._voice_channel_gateway_ok(data.get("channel_id", ""), _signer)
            if not _bound:
                return "200 OK", '{"status":"received"}'
            if _sealed:
                self._pxe_note_sealed_sender(_signer)
            elif self._pxe_downgrade(_signer, "/relay", _ct):
                return self._pxe_downgrade_answer(_outer_ct)
            # Replay guard: the signed nonce is REQUIRED — it is bound into the
            # envelope signature, so an omitted-nonce envelope carries no replay
            # protection and must be rejected rather than delivered. Dedup on it
            # (partitioned by signer).
            _env_nonce = data.get("relay_nonce", "")
            if not _env_nonce:
                return "200 OK", '{"status":"received"}'
            import hashlib as _h_env
            _ek = _h_env.sha256(f"{_signer}:{_env_nonce}".encode()).hexdigest()
            if self._store and self._store.seen_relay_nonce(_ek, ttl_seconds=600):
                return "200 OK", '{"status":"duplicate"}'
            if _ek in self._seen_relay_nonces:
                return "200 OK", '{"status":"duplicate"}'
            if self._store:
                self._store.record_relay_nonce(_ek)
            self._seen_relay_nonces.append(_ek)
            # A queued room message is re-signed (fresh nonce) on every retry, so
            # the nonce alone cannot catch a retry of one that already landed.
            if _ct == "room_message" and data.get("message_id") and data.get("room_id"):
                from .relay import RELAY_ID_DEDUP_TTL_SECONDS as _RM_TTL
                _rk = f"room:{data['room_id']}:{_from}:{data['message_id']}"
                if self._store and self._store.has_seen_relay_id(_rk, ttl_seconds=_RM_TTL):
                    return "200 OK", '{"status":"duplicate"}'
                if _rk in self._seen_relay_ids:
                    return "200 OK", '{"status":"duplicate"}'
                if self._store:
                    self._store.record_relay_id(_rk)
                self._seen_relay_ids.append(_rk)
            # A verified relay from this gateway means it is up: send it whatever
            # we queued for it while it was down.
            self._note_peer_contact(_signer, data.get("origin_gateway_url", ""))
            # The envelope signature covers origin_gateway_url, so it proves where
            # the signer is now: follow a pinned peer that moved gateways.
            _env_origin = data.get("origin_gateway_url") or ""
            if (_env_origin and isinstance(_env_origin, str) and self._store
                    and (await async_validate_url(_is_safe_gateway_url, _env_origin))):
                _env_pin = self._store.get_peer_gateway_pin(_signer)
                if _env_pin and _env_pin.get("pinned_gateway_url") != _env_origin:
                    self._record_peer_gateway(_signer, _env_origin, proven=True)

        # ── An admission key from a contact: only ever inside an envelope ──
        if data.get("content_type") == "pxe_admission":
            if not _sealed:
                return "200 OK", '{"status":"received"}'
            return await self._handle_pxe_admission_relay(data)

        # ── Voice signal relay — ephemeral, delivered immediately, not queued ──
        if data.get("content_type") == "voice_signal":
            return await self._handle_voice_signal_relay(data)

        # ── Room message relay — deliver to local members ──
        if data.get("content_type") == "room_message":
            return self._forward_room_relay(data, await self._handle_room_relay(data))

        # ── Room reaction relay — deliver to local members ──
        if data.get("content_type") == "room_reaction":
            return self._forward_room_relay(data, await self._handle_room_reaction_relay(data))

        # ── DM reaction relay — deliver reaction_added/removed to a local peer ──
        if data.get("content_type") == "dm_reaction":
            return await self._handle_dm_reaction_relay(data)

        # ── DM edit relay — deliver message_edited to a local peer ──
        if data.get("content_type") == "dm_edit":
            return await self._handle_dm_edit_relay(data)

        # ── DM delete relay — deliver message_deleted to a local peer ──
        if data.get("content_type") == "dm_delete":
            return await self._handle_dm_delete_relay(data)

        # ── DM pin relay — deliver message_pinned/unpinned to a local peer ──
        if data.get("content_type") == "dm_pin":
            return await self._handle_dm_pin_relay(data)

        # ── DM disappear-timer relay — mutual disappearing messages ──
        if data.get("content_type") == "dm_disappear_timer":
            return await self._handle_dm_disappear_relay(data)

        # ── Room edit relay — update store and deliver to local members ──
        if data.get("content_type") == "room_edit":
            return self._forward_room_relay(data, await self._handle_room_edit_relay(data))

        # ── Room delete relay — remove from store and deliver to local members ──
        if data.get("content_type") == "room_delete":
            return self._forward_room_relay(data, await self._handle_room_delete_relay(data))

        # ── Room moderation relay — ban/mute propagation (R-C1) ──
        if data.get("content_type") == "room_moderation":
            return await self._handle_room_moderation_relay(data)
        if data.get("content_type") == "room_emoji":
            return await self._handle_room_emoji_relay(data)
        if data.get("content_type") == "room_update":
            return await self._handle_room_update_relay(data)

        # ── Voice channel relay (cross-gateway group voice) ──
        if data.get("content_type") == "voice_channel_join":
            return await self._handle_voice_channel_join_relay(data)
        if data.get("content_type") == "voice_channel_leave":
            return await self._handle_voice_channel_leave_relay(data)
        if data.get("content_type") == "voice_channel_peer_joined":
            return await self._handle_voice_channel_peer_joined_relay(data)
        if data.get("content_type") == "voice_channel_peer_present":
            return await self._handle_voice_channel_peer_present_relay(data)

        if data.get("content_type") == "native_ref":
            return await self._handle_native_ref_relay(data)
        if data.get("content_type") == "native_edit":
            return await self._handle_native_edit_relay(data)
        if data.get("content_type") == "native_media_query":
            return await self._handle_native_media_query_relay(data)
        if data.get("content_type") == "native_direct_control":
            return await self._handle_native_direct_relay(data)
        if data.get("content_type") == "room_direct_control":
            return await self._handle_room_direct_relay(data)

        # ── Contact removed us: end the relationship on this side too ──
        if data.get("content_type") == "contact_removed":
            return await self._handle_contact_removed_relay(data)

        # ── Presence relay — update cache and broadcast ──
        if data.get("content_type") == "presence":
            return await self._handle_presence_relay(data)

        # ── Typing relay — deliver to local DM peer ──
        if data.get("content_type") == "typing":
            return await self._handle_typing_relay(data)

        # ── Multi-device DM fanout relay — per-device E2E envelope from a peer
        # gateway. Verified + deduped here (it bypasses the plain-DM path), then
        # emitted as the same dm_fanout event local fanout uses; each device
        # picks the envelope addressed to it.
        if data.get("content_type") == "dm_fanout":
            return await self._handle_dm_fanout_relay(
                data, sealed=_sealed, downgrade_answer=None if _sealed else self._pxe_downgrade_answer(_outer_ct),
                peer_ip=_lookup_peer_ip(client_ip))

        # ── Sealed DM relay — decrypt before processing ──
        if data.get("content_type") == "sealed_dm":
            sealed = data.get("sealed_payload", "")
            if not sealed or not self._own_x25519_priv:
                return "400 Bad Request", '{"error":"sealed_relay_not_supported"}'
            try:
                from .sealed_relay import unseal_relay_payload as _unseal
                data = _unseal(sealed, self._own_x25519_priv, pq_seed=getattr(self, "_own_pq_seal_seed", None))
            except Exception:
                # Answer as a locked gateway does (it cannot try to open it), so
                # a probe with junk ciphertext cannot tell the two apart. Only a
                # count is kept; the sender sees no delivery receipt.
                self._sealed_unopened = getattr(self, "_sealed_unopened", 0) + 1
                logger.info("a sealed relay did not open (%d since start)", self._sealed_unopened)
                return "202 Accepted", '{"status":"stored"}'
            # Re-dispatch sealed content types: a sealed dm_fanout envelope must
            # route to the fanout handler, not fall through to the plain-DM path.
            if isinstance(data, dict) and data.get("content_type") == "dm_fanout":
                return await self._handle_dm_fanout_relay(
                    data, downgrade_answer=self._pxe_downgrade_answer("sealed_dm"),
                    peer_ip=_lookup_peer_ip(client_ip))
            if not _relay_shape_ok(data):
                return "400 Bad Request", '{"error":"invalid_relay_fields"}'

        # Post-quantum ratchet fields: exact lengths, checked after unsealing. A
        # peer gateway that sends them also accepts them (see _peer_pq_fields).
        from .command_validation import pq_fields as _pq_fields
        _pq = _pq_fields(data)
        if _pq is None:
            return "400 Bad Request", '{"error":"invalid_e2e_fields"}'
        if _pq and isinstance(data.get("from_webid"), str):
            self._note_peer_pq_fields(data["from_webid"])

        from_webid  = data.get("from_webid", "")
        to_webid    = data.get("to_webid", "")
        message_id  = data.get("message_id", "")
        content     = data.get("content", "")
        timestamp   = data.get("timestamp", "")
        relay_nonce = data.get("relay_nonce", "")
        display_name = data.get("display_name", "")
        signature   = data.get("signature", "")
        origin_gateway = data.get("origin_gateway_url", "")

        # Strict payload bounds
        if message_id and len(message_id) > 128:
            return "400 Bad Request", '{"error":"message_id_too_long"}'
        if content and len(content.encode("utf-8", errors="replace")) > 16384:
            return "400 Bad Request", '{"error":"content_too_large"}'
        if display_name and len(display_name) > 64:
            display_name = display_name[:64]

        # Identity consistency: sender_webid must match from_webid (no delegation)
        _sender_webid = data.get("sender_webid", "")
        if _sender_webid and _sender_webid != from_webid:
            return "401 Unauthorized", '{"error":"sender_identity_mismatch"}'

        # Field character and format policy
        import re as _re
        _MSG_ID_RE = _re.compile(r"^[A-Za-z0-9:_-]{1,128}$")
        _NONCE_RE = _re.compile(r"^[A-Fa-f0-9]{8,64}$")
        if message_id and not _MSG_ID_RE.match(message_id):
            return "400 Bad Request", '{"error":"invalid_relay_fields"}'
        if relay_nonce and not _NONCE_RE.match(relay_nonce):
            return "400 Bad Request", '{"error":"invalid_relay_fields"}'
        # A reply pointer is display-only and not covered by the relay signature:
        # keep it only when it looks like a message id, else deliver without it.
        reply_to_id = _relay_reply_to_id(data)
        if timestamp:
            try:
                _ts_parsed = datetime.fromisoformat(timestamp)
                if _ts_parsed.tzinfo is None:
                    return "400 Bad Request", '{"error":"invalid_relay_fields"}'
            except (ValueError, TypeError):
                return "400 Bad Request", '{"error":"invalid_relay_fields"}'

        if not all([from_webid, to_webid, message_id, content, timestamp, signature]):
            return "400 Bad Request", '{"error":"missing fields"}'

        # Only a did:key sender is accepted below; refuse any other before
        # verify_relay_message would resolve it with a blocking network fetch.
        if not isinstance(from_webid, str) or not from_webid.startswith("did:key:"):
            return "401 Unauthorized", '{"error":"from_webid mismatch"}'
        # Verify Ed25519 signature (include message_scope if present in payload)
        _message_scope = data.get("message_scope", "")
        from .relay import verify_relay_message
        if not verify_relay_message(
            from_webid, to_webid, message_id, content, timestamp, signature,
            relay_nonce, message_scope=_message_scope,
            relay_ts=str(data.get("relay_ts") or ""),
        ):
            return "400 Bad Request", '{"error":"invalid signature"}'
        try:
            from .didkey import did_to_pub_key, pub_key_to_did
            expected = pub_key_to_did(did_to_pub_key(from_webid))
            if expected != from_webid:
                return "401 Unauthorized", '{"error":"from_webid mismatch"}'
        except Exception:
            return "401 Unauthorized", '{"error":"from_webid mismatch"}'
        if _sealed:
            self._pxe_note_sealed_sender(from_webid)
        elif self._pxe_downgrade(from_webid, "/relay", _outer_ct or ""):
            return self._pxe_downgrade_answer(_outer_ct)

        # R9.1.1 — deduplicate: drop if recently seen. Checked only after the
        # signature verifies, so a forged POST cannot burn a real message id.
        # Remembered for the whole retry life of a queued relay: a retry is
        # re-signed with a fresh nonce, so the message id is what catches it.
        from .relay import RELAY_ID_DEDUP_TTL_SECONDS as _ID_TTL
        # Use SQLite when available; in-memory deque as fallback.
        _relay_dedup_key = f"{from_webid}:{message_id}" if from_webid else message_id
        if message_id:
            if self._store and self._store.has_seen_relay_id(_relay_dedup_key, ttl_seconds=_ID_TTL):
                return "200 OK", '{"status":"duplicate"}'
            if _relay_dedup_key in self._seen_relay_ids:
                return "200 OK", '{"status":"duplicate"}'
            if self._store:
                self._store.record_relay_id(_relay_dedup_key)
                self._store.prune_seen_relay_ids(time.time() - _ID_TTL)
            self._seen_relay_ids.append(_relay_dedup_key)

        # R10.4.1 — relay_nonce dedup (replay attack prevention).
        # Partition by sender: hash(from_webid + ":" + nonce) so one sender's
        # high-volume traffic cannot evict nonces belonging to other senders.
        if relay_nonce:
            import hashlib as _hashlib
            _nonce_key = _hashlib.sha256(
                f"{from_webid}:{relay_nonce}".encode()
            ).hexdigest()
            # Check SQLite first (durable across restarts), then in-memory fallback
            if self._store and self._store.seen_relay_nonce(_nonce_key, ttl_seconds=600):
                return "200 OK", '{"status":"duplicate"}'
            if _nonce_key in self._seen_relay_nonces:
                return "200 OK", '{"status":"duplicate"}'
            if self._store:
                self._store.record_relay_nonce(_nonce_key)
                # Prune entries older than 10 minutes
                self._store.prune_relay_nonces(time.time() - 600)
            self._seen_relay_nonces.append(_nonce_key)

        # A verified relay from this gateway means it is up.
        self._note_peer_contact(from_webid, origin_gateway)
        # Signature checked against the sender's text; store and show UTC.
        timestamp = _utc_iso(timestamp)

        # R12.1.1 — reject relay from revoked senders
        if from_webid in self._revoked_dids:
            return "403 Forbidden", '{"error":"sender revoked"}'

        # Blocked sender: silently accept but don't deliver (no block-reveal),
        # matching the dm_fanout relay path. Scoped to the recipient owner (R90 B).
        # Placed after signature verification so the sender is who they claim, and
        # ahead of both the live-socket and offline-queue paths so neither delivers.
        # A sealed_dm that unsealed to a plain DM falls through to here too, so this
        # one check covers the sealed path as well.
        if self._is_blocked_for(to_webid, from_webid):
            return "200 OK", '{"status":"received"}'

        # Record the sender's gateway URL — validate first to prevent SSRF pinning
        if origin_gateway and from_webid:
            if (await async_validate_url(_is_safe_gateway_url, origin_gateway)):
                from .relay import verify_gateway_url_claim
                self._record_peer_gateway(
                    from_webid, origin_gateway,
                    proven=verify_gateway_url_claim(from_webid, origin_gateway, data))
            else:
                logger.debug("relay: rejected unsafe origin_gateway_url from %s: %s",
                             from_webid, origin_gateway)

        # Resolve thread_id: prefer cert_id so the browser routes to the right thread
        cert_id = None
        if self._store:
            cert_dict = self._store.get_relationship_by_did(from_webid)
            if cert_dict:
                cert_id = cert_dict.get("certificate_id")
            # Cache sender's BROWSER X25519 pub for E2E bootstrap — into the
            # e2e_key store. The peer GATEWAY's seal key lives in gateway_seal_keys
            # (read by _resolve_peer_x25519_pub for sealed relay); mixing the two
            # made replies seal to the wrong key or browsers encrypt to a gateway
            # key. Discovery already stored the peer's gateway seal key; keep it.
            if "x25519_pub" in data:
                self._store.save_e2e_key(from_webid, data["x25519_pub"])

        _E2E_KEYS = ("e2e", "e2e_v", "nonce", "msg_num", "key_header", "ratchet_pub", "pn", "x25519_pub", "file",
                     "kem", "pq_pub", "pq_ct", "pq_ref")
        if isinstance(data.get("file"), dict):
            # Peer-supplied media size: keep it only when both values are sane.
            from ._gateway_files import sanitize_file_dims
            data = {**data, "file": sanitize_file_dims(data["file"])}
        # Deliver to all connected sockets of the target identity. _sockets_for now
        # centrally handles the one-gateway-per-user fallback (a relay addressed to
        # this gateway's own identity reaches the local browser, which registered
        # under its own client DID).
        target_sockets = self._sockets_for(to_webid)
        if target_sockets:
            event = {
                "type": "message",
                "source": "relay",
                "from_webid": from_webid,
                "from_display_name": display_name or from_webid[:12],
                "content": content,
                "timestamp": timestamp,
                "message_id": message_id,
                "thread_id": cert_id or from_webid,
                "cert_id": cert_id,
                "local": True,
            }
            if reply_to_id:
                event["reply_to_id"] = reply_to_id
            for _k in _E2E_KEYS:
                if _k in data:
                    event[_k] = data[_k]
            payload = json.dumps(event)
            delivered_any = False
            for ws in target_sockets:
                try:
                    await ws.send(payload)
                    delivered_any = True
                except Exception:
                    pass
            if delivered_any:
                if self._store:
                    # Message-ID collision guard
                    _existing = self._store.get_message_identity_binding(message_id)
                    if _existing and (
                        _existing["from_webid"] != from_webid or
                        _existing["thread_id"] != (cert_id or from_webid)
                    ):
                        self._store.save_security_event(
                            "message_id_conflict", "warning",
                            details=f"msg_id={message_id} existing_from={_existing['from_webid']} new_from={from_webid}",
                        )
                        try:
                            self._store.append_relay_delivery_event(message_id, from_webid, "rejected")
                        except Exception:
                            pass
                        return "409 Conflict", '{"error":"message_id_conflict"}'
                    self._store.save_message(
                        message_id, cert_id or from_webid, "relay",
                        from_webid, display_name or None, content, timestamp,
                        reply_to_id=reply_to_id,
                        seq_num=seq_int(data.get("seq_num") or 0),
                        prev_hash=str(data.get("prev_hash") or ""),
                        e2e=bool(data.get("e2e")),
                    )
                    try:
                        self._store.append_relay_delivery_event(message_id, from_webid, "delivered")
                    except Exception:
                        pass
                return "200 OK", '{"status":"delivered"}'

        # No live socket for the recipient — fall back to offline delivery. Log it
        # (H4): a relay returning 202 while the recipient's browser silently never
        # received the DM (registered under a different DID than to_webid) was the
        # exact blindness behind the cross-gateway delivery bug.
        logger.debug("relay: no live socket for to_webid=%s — offline fallback (push/mailbox)", to_webid)

        # WebPush for offline DM relay target
        _vpk_dm  = getattr(self, "_vapid_private_pem", None)
        _vsub_dm = getattr(self, "_vapid_subject", None)
        if self._store and _vpk_dm and _vsub_dm and to_webid:
            # Off the loop, and the relay reply does not wait for it.
            self._spawn_push_fanout(
                self._store.get_push_subscriptions(to_webid),
                {"type": "message", "thread_id": cert_id or from_webid},
                _vpk_dm, _vsub_dm,
            )

        # Target not connected — queue + store for when they reconnect.
        # Two-level budget: max 500 unique recipients AND max 5000 total messages
        # globally. Both limits bound worst-case memory even when messages are large.
        # A refused relay must not count as seen, or the sender's retry is
        # dropped as a duplicate and the message is never delivered.
        _total_queued = sum(len(q) for q in self._relay_queue.values())
        if ((to_webid not in self._relay_queue and len(self._relay_queue) >= 500)
                or _total_queued >= 5000):
            try:
                self._seen_relay_ids.remove(_relay_dedup_key)
            except ValueError:
                pass
            if self._store:
                self._store.forget_relay_id(_relay_dedup_key)
            return "507 Insufficient Storage", '{"error":"relay queue full"}'
        queue = self._relay_queue.setdefault(to_webid, [])
        if len(queue) >= 100:
            queue.pop(0)
        queue_entry = {
            "from_webid": from_webid,
            "to_webid": to_webid,
            "message_id": message_id,
            "content": content,
            "timestamp": timestamp,
            "display_name": display_name,
            "cert_id": cert_id,
        }
        if reply_to_id:
            queue_entry["reply_to_id"] = reply_to_id
        for _k in _E2E_KEYS:
            if _k in data:
                queue_entry[_k] = data[_k]
        queue.append(queue_entry)
        if self._store:
            # Same thread as a live delivery and the queued drain: the sender.
            self._store.save_message(
                message_id, cert_id or from_webid, "relay",
                from_webid, display_name or None, content, timestamp,
                reply_to_id=reply_to_id,
                seq_num=seq_int(data.get("seq_num") or 0),
                prev_hash=str(data.get("prev_hash") or ""),
                e2e=bool(data.get("e2e")),
            )
            try:
                self._store.append_relay_delivery_event(message_id, from_webid, "accepted")
            except Exception:
                pass
        return "202 Accepted", '{"status":"stored"}'

    # _handle_invite_post / _handle_invite_accept_post: moved to
    # _gateway_http.py (HttpEndpointsMixin).

    def _make_http_handler(self, web_dir: str, http_port: int):
        """The connection handler of the web UI and HTTP endpoints.

        Split out of :meth:`_serve_http` so the locked gateway
        (``locked_front``) answers with the same code as the unlocked one.
        """
        from pathlib import Path
        web_path = Path(web_dir) if web_dir is not None else None

        ws_url = self._ws_public_url()
        _api_token = os.environ.get("PROXION_API_TOKEN", "")
        _meta_parts = [f'<meta name="x-gateway-url" content="{ws_url}">']
        if self.config.css_default_url:
            _meta_parts.append(f'<meta name="x-css-default-url" content="{self.config.css_default_url}">')
        inject = "".join(_meta_parts).encode()
        # The x-api-token meta is the legacy PROXION_API_TOKEN, and that token is what
        # the recovery gate accepts to run /backup, /restore, /export and /import.
        # Embedding it in index.html for every GET / would hand it to any LAN visitor. It is injected per-request instead, only for
        # a genuine local client (see the index-serving branch below).
        _token_meta = (f'<meta name="x-api-token" content="{_api_token}">'.encode()
                       if _api_token else b"")

        _SEC_HDR = (
            b"X-Content-Type-Options: nosniff\r\n"
            b"Referrer-Policy: no-referrer\r\n"
            b"Content-Security-Policy: default-src 'self'; script-src 'self'; connect-src 'self' ws: wss:; "
            b"style-src 'self' 'unsafe-inline'; "
            b"img-src 'self' data: blob:; media-src 'self' data: blob:; "
            b"object-src 'none'; frame-ancestors 'none'; base-uri 'self'\r\n"
            b"Cross-Origin-Opener-Policy: same-origin\r\n"
            b"Cross-Origin-Resource-Policy: same-origin\r\n"
            b"Permissions-Policy: microphone=(self), camera=(self), geolocation=()\r\n"
        )
        _NO_STORE_HDR = b"Cache-Control: no-store\r\n"

        # Per-IP rate counters for high-risk HTTP endpoints
        # Structure: {(ip, group): [count, window_start]}
        _http_ip_rate: dict = {}
        _HTTP_RATE_LIMITS = {
            "relay":   60,   # /relay: 60/min
            # /relay file_chunk: a 25 MB file is ~400 chunks, so chunks get their
            # own count; _handle_relay_post also caps bytes per signing gateway.
            "relay_file": FILE_RELAY_CHUNKS_PER_MIN,
            "invite":  20,   # /invite, /invite/accept: 20/min
            "room_join": 20,  # /room-join (cross-gateway room join): 20/min
            "backup":   5,   # /backup, /restore, /import: 5/min
            "turn":    30,   # /turn-credentials: 30/min
            "profile": 60,   # /profile/<did>: 60/min
            "webhook": 60,   # /webhook/<token>: 60/min
        }
        # (ip, group) buckets accumulate one slot per distinct source IP and were
        # never reclaimed — unbounded memory driven by remote input. Prune idle
        # buckets once the map gets large (mirrors _prune_relay_rate_limiter).
        _HTTP_RATE_PRUNE_AT = 2048

        async def handle(reader, writer):
            # Static GETs keep the connection open for the next request (the
            # shell is ~100 files); every other response closes it as before.
            conn = {"keep": False, "served": 0}
            while True:
                conn["keep"] = False
                await _handle_one(reader, writer, conn)
                if not conn["keep"]:
                    return
                conn["served"] += 1

        async def _handle_one(reader, writer, conn):
            content_length = 0
            try:
                reader._px_body_read = 0
                req = await asyncio.wait_for(reader.readline(), timeout=5.0)
                if not req:
                    return  # peer closed (an idle keep-alive connection ends here)
                # Collect all request headers
                headers_raw = {}
                content_length = 0
                _hdr_count = 0
                _hdr_bytes = 0
                while True:
                    line = await asyncio.wait_for(reader.readline(), timeout=5.0)
                    if line.strip() == b"":
                        break
                    _hdr_count += 1
                    _hdr_bytes += len(line)
                    if _hdr_count > 100 or _hdr_bytes > 32768:
                        writer.write(b"HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    if b":" in line:
                        k, _, v = line.partition(b":")
                        headers_raw[k.strip().lower()] = v.strip()
                        if k.strip().lower() == b"content-length":
                            try:
                                content_length = int(v.strip())
                            except ValueError:
                                pass

                origin_header = headers_raw.get(b"origin", b"")
                parts = req.decode(errors="replace").split()
                method = parts[0] if parts else "GET"
                _raw_target = parts[1] if len(parts) > 1 else "/"
                path = _raw_target.split("?")[0]
                _query_string = _raw_target.split("?", 1)[1] if "?" in _raw_target else ""
                _peer_info = writer.get_extra_info("peername")
                peer_ip = _peer_info[0] if isinstance(_peer_info, tuple) and _peer_info else ""
                # The address used for "is this the local owner" decisions. A reverse
                # proxy connects from loopback, so a loopback peer that carries proxy
                # headers or a non-local Host is a remote caller, not the owner.
                _trust_peer = peer_ip
                if peer_ip in ("127.0.0.1", "::1") and self._http_request_is_proxied(headers_raw):
                    _trust_peer = "proxied"

                # The app's own origins (chiefly the desktop webview, served from the
                # Tauri asset origin) call every endpoint cross-origin: answer their
                # CORS preflights and let them read every response.
                if origin_header and self._is_trusted_origin(origin_header, http_port, _trust_peer):
                    if method == "OPTIONS":
                        writer.write(_app_origin_preflight(origin_header, headers_raw))
                        await writer.drain()
                        return
                    writer = _AppOriginWriter(writer, origin_header)

                def _gated_acao() -> bytes:
                    """ACAO header for sensitive, same-origin-only endpoints.

                    Same-origin requests do not use CORS, so no header is needed for the
                    gateway-served web app. Cross-origin reads are only allowed for trusted
                    origins (localhost/127.0.0.1 on the gateway port and the Tauri shell),
                    which get the origin echoed back; any other website gets no ACAO and the
                    browser blocks it from reading the response. Returns b"" when untrusted.
                    """
                    if self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        return b"Access-Control-Allow-Origin: " + (origin_header or b"null") + b"\r\n"
                    return b""

                def _check_http_rate(ip: str, group: str) -> bool:
                    """Returns True if rate limit exceeded."""
                    if not ip:
                        return False
                    limit = _HTTP_RATE_LIMITS.get(group, 60)
                    now_t = _http_rate_now()
                    if len(_http_ip_rate) >= _HTTP_RATE_PRUNE_AT:
                        for _sk in [k for k, e in _http_ip_rate.items()
                                    if now_t - e[1] > 60]:
                            _http_ip_rate.pop(_sk, None)
                    key = (ip, group)
                    entry = _http_ip_rate.get(key)
                    if entry is None or now_t - entry[1] > 60:
                        _http_ip_rate[key] = [1, now_t]
                        return False
                    entry[0] += 1
                    if entry[0] > limit:
                        return True
                    return False

                _429_BODY = b'{"error":"rate_limit_exceeded","retry_after":60}'
                async def _write_429(writer, body_read=False):
                    # Discard the unread request body first. Closing a socket with
                    # unread data makes Windows send a reset that can destroy the 429
                    # before the client reads it.
                    if not body_read and method == "POST" and content_length > 0:
                        await _read_http_body(reader, min(content_length, 65536), 2.0)
                    writer.write(
                        b"HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\n"
                        b"Retry-After: 60\r\n"
                        b"Content-Length: " + str(len(_429_BODY)).encode() + b"\r\n\r\n" + _429_BODY
                    )

                async def _write_json(writer, code, obj):
                    """Write a JSON HTTP response with an explicit status code.

                    Restores a helper referenced ~15x in cold error/recovery
                    response paths but never defined (latent NameError landmine,
                    predating the B2 extraction). Matches the _write_429 framing.
                    """
                    import http as _http
                    try:
                        _reason = _http.HTTPStatus(code).phrase
                    except ValueError:
                        _reason = ""
                    _wj_body = json.dumps(obj).encode()
                    writer.write(
                        f"HTTP/1.1 {code} {_reason}\r\nContent-Type: application/json\r\n".encode()
                        + b"Content-Length: " + str(len(_wj_body)).encode() + b"\r\n\r\n" + _wj_body
                    )

                # Per-endpoint POST body size limits.
                _ENDPOINT_SIZE_LIMITS = {
                    "/relay":         RELAY_PXE_MAX,     # 176 KiB; 128 KiB unless PXE1 (below)
                    "/invite":        128 * 1024,        # 128 KiB
                    "/invite/accept": 128 * 1024,        # 128 KiB
                    "/invite/decline": 4 * 1024,         # 4 KiB (signed decline)
                    "/invite/withdraw": 4 * 1024,        # 4 KiB (signed withdrawal)
                    "/devices":       8 * 1024,          # 8 KiB (signed roster request)
                    "/room-join":     8 * 1024,          # 8 KiB (signed room join)
                    "/restore":       5 * 1024 * 1024,   # 5 MiB
                    "/import":        20 * 1024 * 1024,  # 20 MiB
                }
                _POST_MAX = 2 * 1024 * 1024  # 2 MB default for unlisted endpoints
                _IMPORT_MAX = _ENDPOINT_SIZE_LIMITS["/import"]  # cap the /import body read (was undefined)
                if method == "POST" and content_length > 0:
                    _limit = _ENDPOINT_SIZE_LIMITS.get(path, _POST_MAX)
                    if content_length > _limit:
                        _413_body = b'{"error":"payload_too_large"}'
                        writer.write(
                            b"HTTP/1.1 413 Content Too Large\r\nContent-Type: application/json\r\n"
                            b"Content-Length: " + str(len(_413_body)).encode() + b"\r\n\r\n" + _413_body
                        )
                        await writer.drain()
                        return

                # Content-Type enforcement for JSON POST endpoints
                _JSON_POST_PATHS = {"/relay", "/invite", "/invite/accept", "/invite/decline", "/invite/withdraw", "/devices", "/room-join", "/restore", "/import"}
                if method == "POST" and path in _JSON_POST_PATHS:
                    _ct = headers_raw.get(b"content-type", b"").decode("utf-8", errors="replace").lower()
                    _ct_base = _ct.split(";")[0].strip()
                    if _ct_base not in ("application/json", "application/ld+json"):
                        _415_body = b'{"error":"unsupported_media_type"}'
                        writer.write(
                            b"HTTP/1.1 415 Unsupported Media Type\r\nContent-Type: application/json\r\n"
                            b"Content-Length: " + str(len(_415_body)).encode() + b"\r\n\r\n" + _415_body
                        )
                        await writer.drain()
                        return

                # R8: DB integrity guard — block mutating POST endpoints when DB is corrupt
                _MUTATING_POST_PATHS = {"/relay", "/invite", "/invite/accept", "/invite/decline", "/invite/withdraw", "/room-join", "/restore", "/import"}
                if method == "POST" and path in _MUTATING_POST_PATHS:
                    _store_ok = not self._store or getattr(self._store, "_integrity_ok", True)
                    if not _store_ok:
                        await _write_json(writer, 503, {"error": "db_integrity_failed"})
                        await writer.drain()
                        return
                    # R14: drift protection blocks high-risk mutations
                    try:
                        from .security_policy import get_policy as _get_pol_http
                        if _get_pol_http().is_drift_protection_active():
                            await _write_json(writer, 503, {"error": "spec_drift_protection_active"})
                            await writer.drain()
                            return
                    except Exception:
                        pass

                # ── POST /relay — cross-gateway message delivery ──
                if method == "POST" and path == "/relay":
                    # content_length is already capped at the /relay limit above.
                    # Reading only 64 KiB truncated every file chunk (~88 KB of
                    # base64), so chunked files never arrived cross-gateway.
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(
                            reader, min(content_length, _ENDPOINT_SIZE_LIMITS["/relay"]), 10.0)
                    if len(body) > RELAY_PLAIN_MAX and not looks_like_pxe(body):
                        # Only a sealed relay envelope may use the larger limit.
                        _413_body = b'{"error":"payload_too_large"}'
                        writer.write(
                            b"HTTP/1.1 413 Content Too Large\r\nContent-Type: application/json\r\n"
                            b"Content-Length: " + str(len(_413_body)).encode() + b"\r\n\r\n" + _413_body
                        )
                        await writer.drain()
                        return
                    if _check_http_rate(peer_ip, "relay"):
                        await _write_429(writer, body_read=True)
                        await writer.drain()
                        return
                    peer = writer.get_extra_info("peername")
                    client_ip = peer[0] if isinstance(peer, tuple) and peer else "unknown"
                    status, response = await self._handle_relay_post(body, client_ip=client_ip)
                    resp_bytes = response.encode()
                    writer.write(
                        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n".encode()
                        + _SEC_HDR + _NO_STORE_HDR
                        + f"Content-Length: {len(resp_bytes)}\r\nAccess-Control-Allow-Origin: *\r\n\r\n".encode()
                        + resp_bytes
                    )
                    await writer.drain()
                    return

                # ── POST /room-join — a member's own gateway joins them to a room here ──
                if method == "POST" and path == "/room-join":
                    if _check_http_rate(peer_ip, "room_join"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 8192), 10.0)
                    status, response = await self._handle_room_join_post(body, client_ip=peer_ip or "")
                    resp_bytes = response.encode()
                    writer.write(
                        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n".encode()
                        + _SEC_HDR + _NO_STORE_HDR
                        + f"Content-Length: {len(resp_bytes)}\r\n\r\n".encode()
                        + resp_bytes
                    )
                    await writer.drain()
                    return

                # ── POST /devices — related peer gateway fetches the device roster ──
                if method == "POST" and path == "/devices":
                    if _check_http_rate(peer_ip, "devices"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 8192), 10.0)
                    status, response = await self._handle_devices_post(body)
                    resp_bytes = response.encode()
                    writer.write(
                        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n".encode()
                        + _SEC_HDR + _NO_STORE_HDR
                        + f"Content-Length: {len(resp_bytes)}\r\n\r\n".encode()
                        + resp_bytes
                    )
                    await writer.drain()
                    return

                # ── OPTIONS /relay — CORS preflight ──
                if method == "OPTIONS" and path == "/relay":
                    writer.write(
                        b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\n"
                        b"Access-Control-Allow-Methods: POST, OPTIONS\r\n"
                        b"Access-Control-Allow-Headers: Content-Type\r\n\r\n"
                    )
                    await writer.drain()
                    return

                # ── GET /.well-known/proxion — discovery endpoint (R8.1) ──
                if method == "GET" and path == "/.well-known/proxion":
                    discovery_data = self._build_discovery_data()
                    resp_bytes = json.dumps(discovery_data).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        b"Access-Control-Allow-Origin: *\r\n"
                        b"Content-Length: " + str(len(resp_bytes)).encode() + b"\r\n\r\n" + resp_bytes
                    )
                    await writer.drain()
                    return

                # ── GET /turn-credentials — coturn HMAC credentials ──
                if method == "GET" and path == "/turn-credentials":
                    if _check_http_rate(peer_ip, "turn"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    # When auth is enforced (public/tunnel bind) an anonymous remote
                    # caller must not be able to mint TURN relay credentials. Require a
                    # trusted origin OR an authenticated WS actor from this address (the
                    # browser placing the call has already registered over the socket).
                    # Loopback single-user dev (auth off) keeps the open behavior.
                    if self._auth_enforced() and not self._http_actor_ok(origin_header, http_port, peer_ip, trust_ip=_trust_peer):
                        _turn_creds = None
                    else:
                        from .didkey import pub_key_to_did as _p2d_turn
                        _turn_gw_did = _p2d_turn(self.agent.identity_pub_bytes)
                        _turn_creds = self._make_turn_creds(_turn_gw_did)
                    # stun_urls: this gateway's own STUN responder, if any (public info).
                    _turn_body = json.dumps({**(_turn_creds if _turn_creds else {"urls": []}),
                                             "stun_urls": self._stun_urls()}).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        + _gated_acao()
                        + b"Cache-Control: no-store\r\n"
                        b"Content-Length: " + str(len(_turn_body)).encode() + b"\r\n\r\n" + _turn_body
                    )
                    await writer.drain()
                    return

                # ── GET /health — R11.4.1: liveness check ──
                if method == "GET" and path == "/health":
                    # Anyone gets a minimal liveness signal; the operational detail
                    # (client counts, pod/relay/tunnel state) is withheld from an
                    # untrusted remote caller when auth is enforced, mirroring the
                    # /setup/pod GET minimal shape. Loopback dev keeps full detail.
                    if self._auth_enforced() and not self._http_actor_ok(origin_header, http_port, peer_ip, trust_ip=_trust_peer):
                        health_body = json.dumps({"status": "ok"}).encode()
                    else:
                        health_body = json.dumps({
                            "status": "ok",
                            "connected_clients": len(self.clients),
                            "pod_available": self._pod_available,
                            "uptime_s": int(time.time() - self._start_time),
                            "turn_configured": bool(self.config.turn_url and self.config.turn_secret),
                            "relay_capable": bool(self.config.public_url),
                            "public_url_set": bool(self.config.public_url),
                        }).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        + _SEC_HDR + _NO_STORE_HDR
                        + _gated_acao()
                        + b"Content-Length: " + str(len(health_body)).encode() + b"\r\n\r\n" + health_body
                    )
                    await writer.drain()
                    return

                # ── GET /connectivity — NAT/reachability status for setup guide ──
                if method == "GET" and path == "/connectivity":
                    # Reachability/NAT detail (local IP+port, tunnel/relay/pod state)
                    # is setup-guide info for the local operator, not for an untrusted
                    # remote caller. Withhold it when auth is enforced and the caller
                    # is neither a trusted origin nor an authenticated WS actor.
                    if self._auth_enforced() and not self._http_actor_ok(origin_header, http_port, peer_ip, trust_ip=_trust_peer):
                        conn_body = json.dumps({"relay_capable": bool(self.config.public_url)}).encode()
                    else:
                        conn_body = json.dumps({
                            "public_url_set": bool(self.config.public_url),
                            "upnp_mapped":    self.config.upnp_mapped,
                            "relay_capable":  bool(self.config.public_url),
                            "local_ip":       getattr(self, "_local_ip", "127.0.0.1"),
                            "local_port":     self.config.http_port or 8080,
                            "turn_configured": bool(self.config.turn_url and self.config.turn_secret),
                            "pod_available":  self._pod_available,
                            "relay_fallback_active": bool(relay_fallback_url()),
                            "relay_node": relay_node_enabled(),
                        }).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        + _SEC_HDR + _NO_STORE_HDR
                        + _gated_acao()
                        + b"Content-Length: " + str(len(conn_body)).encode() + b"\r\n\r\n" + conn_body
                    )
                    await writer.drain()
                    return

                # ── Mailbox endpoints (relay-node sealed store-and-forward; R38) ──
                if path.startswith("/mailbox/") and method in ("POST", "GET"):
                    if _check_http_rate(peer_ip, "mailbox"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    from urllib.parse import unquote as _mb_unq, parse_qs as _mb_qs
                    _mb_did = _mb_unq(path[len("/mailbox/"):])
                    if method == "POST":
                        _mb_body = b""
                        if content_length > 0:
                            _mb_body = await _read_http_body(reader, min(content_length, 262144 + 4096), 10.0)
                        _mb_status, _mb_resp = await self._handle_mailbox_store(_mb_did, _mb_body)
                    else:
                        _q = _mb_qs(_query_string)
                        _mb_status, _mb_resp = await self._handle_mailbox_drain(
                            _mb_did, _q.get("sig", [""])[0], _q.get("ts", [""])[0],
                            _q.get("nonce", [""])[0], peer_ip=peer_ip or "")
                    _mb_bytes = _mb_resp.encode()
                    writer.write(
                        f"HTTP/1.1 {_mb_status}\r\n".encode()
                        + b"Content-Type: application/json\r\n" + _SEC_HDR + _NO_STORE_HDR
                        + b"Content-Length: " + str(len(_mb_bytes)).encode() + b"\r\n\r\n" + _mb_bytes
                    )
                    await writer.drain()
                    return

                # ── GET /room-history/{room_id} — fetch room message history ──
                if method == "GET" and path.startswith("/room-history/"):
                    if _check_http_rate(peer_ip, "room_history"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    from urllib.parse import unquote as _rh_unquote, parse_qs as _rh_parse_qs
                    _rh_room_id = _rh_unquote(path[len("/room-history/"):])
                    _rh_qs = _rh_parse_qs(_query_string)
                    _rh_code = _rh_qs.get("code", [""])[0]
                    try:
                        _rh_limit = min(int(_rh_qs.get("limit", ["50"])[0]), 200)
                    except ValueError:
                        _rh_limit = 50
                    _rh_before = _rh_qs.get("before", [""])[0] or None

                    _rh_room = self._local_rooms.get(_rh_room_id)
                    if not _rh_room:
                        writer.write(b"HTTP/1.1 404 Not Found\r\n" + _SEC_HDR +
                                     b"Content-Length: 9\r\n\r\nNot found")
                        await writer.drain()
                        return
                    import hmac as _rh_hmac
                    _rh_stored_code = _rh_room.get("code", "")
                    if not (_rh_stored_code and _rh_code and
                            _rh_hmac.compare_digest(_rh_code.encode(), _rh_stored_code.encode())):
                        writer.write(b"HTTP/1.1 403 Forbidden\r\n" + _SEC_HDR +
                                     b"Content-Length: 9\r\n\r\nForbidden")
                        await writer.drain()
                        return
                    _rh_messages = []
                    if self._store:
                        _rh_messages = self._store.get_messages(
                            _rh_room_id, before_timestamp=_rh_before, limit=_rh_limit
                        )
                    _rh_body = json.dumps({
                        "room_id": _rh_room_id, "messages": _rh_messages,
                    }).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        + _SEC_HDR + _NO_STORE_HDR
                        + b"Access-Control-Allow-Origin: *\r\n"
                        b"Content-Length: " + str(len(_rh_body)).encode() + b"\r\n\r\n" + _rh_body
                    )
                    await writer.drain()
                    return

                # ── GET /profile/{did} — contact profile lookup ──
                if method == "GET" and path.startswith("/profile/"):
                    if _check_http_rate(peer_ip, "profile"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    _prof_did = path[len("/profile/"):]
                    if not _prof_did:
                        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    from .didkey import pub_key_to_did as _p2d, did_to_pub_key as _d2p
                    from .pop import fingerprint as _fp
                    try:
                        _d2p(_prof_did)  # validate DID format
                    except Exception:
                        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    _own_did = _p2d(self.agent.identity_pub_bytes)
                    # The social-graph fields (display name, x25519 pubkey, gateway
                    # URL, presence, fingerprint) are contact data, gated for /devices
                    # behind a signed request + non-revoked relationship. A GET carries
                    # no caller identity, so when auth is enforced an untrusted remote
                    # caller (not a trusted origin, no authenticated WS actor) gets only
                    # the bare shape. Loopback dev and the local/authenticated actor
                    # keep the full profile.
                    if self._auth_enforced() and not self._http_actor_ok(origin_header, http_port, peer_ip, trust_ip=_trust_peer):
                        _bare = json.dumps({"did": _prof_did, "status": "offline"}).encode()
                        writer.write(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                            + _SEC_HDR + _NO_STORE_HDR
                            + _gated_acao()
                            + b"Content-Length: " + str(len(_bare)).encode() + b"\r\n\r\n" + _bare
                        )
                        await writer.drain()
                        return
                    _profile: dict = {"did": _prof_did}
                    if self._store:
                        _dn = self._store.get_display_name(_prof_did)
                        if _dn:
                            _profile["display_name"] = _dn
                        _x25 = self._store.get_peer_browser_e2e_key(_prof_did)
                        if _x25:
                            _profile["x25519_pub"] = _x25
                        _rel = self._store.get_relationship_by_did(_prof_did)
                        if _rel:
                            _profile["gateway_url"] = _rel.get("pod_url") or ""
                    if _prof_did in self._user_presence:
                        _pr = self._user_presence[_prof_did]
                        _profile["status"] = _pr.get("status", "offline")
                        _profile["status_message"] = _pr.get("status_message", "")
                        _profile["last_active_at"] = _pr.get("last_active_at", "")
                    else:
                        _profile["status"] = "offline"
                    _peer_gw = self._peer_gateway_urls.get(_prof_did)
                    if _peer_gw:
                        _profile["gateway_url"] = _peer_gw
                    try:
                        _pk = _d2p(_prof_did)
                        from cryptography.hazmat.primitives import serialization as _ser
                        _raw = _pk.public_bytes(_ser.Encoding.Raw, _ser.PublicFormat.Raw)
                        _profile["fingerprint"] = _fp(_raw)
                    except Exception:
                        pass
                    if not _profile.get("display_name") and _prof_did == _own_did:
                        _dn_own = os.environ.get("PROXION_DISPLAY_NAME", "")
                        if _dn_own:
                            _profile["display_name"] = _dn_own
                    _prof_bytes = json.dumps(_profile).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        + _SEC_HDR + _NO_STORE_HDR
                        + _gated_acao()
                        + b"Content-Length: " + str(len(_prof_bytes)).encode() + b"\r\n\r\n" + _prof_bytes
                    )
                    await writer.drain()
                    return

                # ── POST /invite — federation invite endpoint ──
                if method == "POST" and path == "/invite":
                    if _check_http_rate(peer_ip, "invite"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 65536), 10.0)
                    status, response = await self._handle_invite_post(body)
                    resp_bytes = response.encode()
                    writer.write(
                        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
                        f"Content-Length: {len(resp_bytes)}\r\nAccess-Control-Allow-Origin: *\r\n\r\n".encode()
                        + resp_bytes
                    )
                    await writer.drain()
                    return

                # ── OPTIONS /invite — CORS preflight ──
                if method == "OPTIONS" and path == "/invite":
                    writer.write(
                        b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\n"
                        b"Access-Control-Allow-Methods: POST, OPTIONS\r\n"
                        b"Access-Control-Allow-Headers: Content-Type\r\n\r\n"
                    )
                    await writer.drain()
                    return

                # ── GET /invite — deep-link (R8.2.1) ──
                if method == "GET" and path == "/invite":
                    from_addr = ""
                    if "?" in parts[1] if len(parts) > 1 else "":
                        qs = parts[1].split("?", 1)[1] if len(parts) > 1 else ""
                        for kv in qs.split("&"):
                            if kv.startswith("from="):
                                import urllib.parse
                                from_addr = urllib.parse.unquote_plus(kv[5:])
                    # URL-encode to prevent XSS via injected JS in the from parameter
                    from_addr_safe = urllib.parse.quote(from_addr, safe="") if from_addr else ""
                    html = (
                        b"<!DOCTYPE html><html><head><title>Proxion Invite</title>"
                        b"<meta http-equiv='refresh' content='0;url=/"
                        + (b"?from=" + from_addr_safe.encode() if from_addr_safe else b"")
                        + b"'></head><body>"
                        b"<script>window.location.href='/"
                        + (b"?from=" + from_addr_safe.encode() if from_addr_safe else b"")
                        + b"';</script></body></html>"
                    )
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n"
                        b"Access-Control-Allow-Origin: *\r\n"
                        b"Content-Length: " + str(len(html)).encode() + b"\r\n\r\n" + html
                    )
                    await writer.drain()
                    return

                # ── GET /i/<token> — R17.2.2: short invite link redirect ──
                if method == "GET" and path.startswith("/i/"):
                    # Rate limit token enumeration: 20 attempts per minute per IP
                    import time as _time
                    _client_ip = writer.get_extra_info("peername", ("unknown", 0))[0]
                    _enum_key = ("invite_enum", _client_ip)
                    _now_enum = _time.monotonic()
                    self._prune_invite_enum_counters(_now_enum)
                    _enum_entry = self._rate_counters.get(_enum_key)
                    if _enum_entry is None:
                        self._rate_counters[_enum_key] = [1, _now_enum]
                    elif _now_enum - _enum_entry[1] >= 60.0:
                        self._rate_counters[_enum_key] = [1, _now_enum]
                    elif _enum_entry[0] >= 20:
                        writer.write(b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    else:
                        _enum_entry[0] += 1
                    token = path[3:]
                    if token == self._short_invite_token and b"application/json" in headers_raw.get(b"accept", b""):
                        # A gateway resolving a pasted short link for Add contact:
                        # hand back the address the landing page would carry.
                        _inv_body = json.dumps({"from": self._proxion_address()}).encode()
                        writer.write(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                            b"Content-Length: " + str(len(_inv_body)).encode() + b"\r\n\r\n" + _inv_body
                        )
                    elif token == self._short_invite_token:
                        # A4.1: serve the invite landing page (branch app/web/download)
                        # instead of bouncing straight into the web app, carrying the
                        # inviter's address through every path.
                        landing = self._render_invite_landing(self._proxion_address())
                        writer.write(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n"
                            b"Access-Control-Allow-Origin: *\r\n"
                            b"Content-Length: " + str(len(landing)).encode() + b"\r\n\r\n" + landing
                        )
                    else:
                        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                    await writer.drain()
                    return

                # ── POST /relay/receipt — relay read receipt (R10.1.2) ──
                if method == "POST" and path == "/relay/receipt":
                    # Rate limit: 60 receipt POSTs per minute per IP
                    _rr_now = time.time()
                    self._prune_relay_rate_limiter(_rr_now)
                    _rr_bucket = self._relay_rate_limiter.setdefault(peer_ip, deque())
                    while _rr_bucket and (_rr_now - _rr_bucket[0]) >= 60:
                        _rr_bucket.popleft()
                    if len(_rr_bucket) >= 60:
                        err = b'{"error":"rate limit exceeded"}'
                        writer.write(b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: " +
                                     str(len(err)).encode() + b"\r\n\r\n" + err)
                        await writer.drain()
                        return
                    _rr_bucket.append(_rr_now)
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 4096), 5.0)
                    status, response = await self._handle_relay_receipt_post(body)
                    resp_bytes = response.encode()
                    if status.startswith("200"):
                        writer.write(
                            f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n".encode()
                            + b"Access-Control-Allow-Origin: *\r\n"
                            + b"Content-Length: " + str(len(resp_bytes)).encode() + b"\r\n\r\n" + resp_bytes
                        )
                    else:
                        writer.write(f"HTTP/1.1 {status}\r\nContent-Length: ".encode()
                                     + str(len(resp_bytes)).encode() + b"\r\n\r\n" + resp_bytes)
                    await writer.drain()
                    return

                # ── OPTIONS /relay/receipt — CORS preflight ──
                if method == "OPTIONS" and path == "/relay/receipt":
                    writer.write(
                        b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\n"
                        b"Access-Control-Allow-Methods: POST, OPTIONS\r\n"
                        b"Access-Control-Allow-Headers: Content-Type\r\n\r\n"
                    )
                    await writer.drain()
                    return

                # ── POST /invite/accept — federation acceptance callback ──
                if method == "POST" and path == "/invite/accept":
                    if _check_http_rate(peer_ip, "invite"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    # R8: source-IP invite-accept flood control — max 50 accepts per IP per hour
                    if self._store:
                        import time as _t_iac
                        _iac_count = self._store.increment_invite_source_counter(peer_ip, _t_iac.time())
                        if _iac_count > 50:
                            await _write_json(writer, 429, {"error": "invite_rate_limited"})
                            await writer.drain()
                            return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 65536), 10.0)
                    status, response = await self._handle_invite_accept_post(body)
                    resp_bytes = response.encode()
                    writer.write(
                        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
                        f"Content-Length: {len(resp_bytes)}\r\nAccess-Control-Allow-Origin: *\r\n\r\n".encode()
                        + resp_bytes
                    )
                    await writer.drain()
                    return

                # ── POST /invite/decline: the peer ignored our friend request ──
                if method == "POST" and path == "/invite/decline":
                    if _check_http_rate(peer_ip, "invite"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 4096), 10.0)
                    status, response = await self._handle_invite_decline_post(body)
                    resp_bytes = response.encode()
                    writer.write(
                        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
                        f"Content-Length: {len(resp_bytes)}\r\nAccess-Control-Allow-Origin: *\r\n\r\n".encode()
                        + resp_bytes
                    )
                    await writer.drain()
                    return

                # ── POST /invite/withdraw: the requester cancelled their friend request ──
                if method == "POST" and path == "/invite/withdraw":
                    if _check_http_rate(peer_ip, "invite"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 4096), 10.0)
                    status, response = await self._handle_invite_withdraw_post(body)
                    resp_bytes = response.encode()
                    writer.write(
                        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
                        f"Content-Length: {len(resp_bytes)}\r\nAccess-Control-Allow-Origin: *\r\n\r\n".encode()
                        + resp_bytes
                    )
                    await writer.drain()
                    return

                # ── GET /export — data export (R14.1) ──
                if method == "GET" and path == "/export":
                    _peer = writer.get_extra_info("peername")
                    if _peer and _trust_peer not in ("127.0.0.1", "::1"):
                        _err = b'{"error":"forbidden"}'
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: " +
                                     str(len(_err)).encode() + b"\r\n\r\n" + _err)
                        await writer.drain()
                        return
                    # A live tunnel forwards from 127.0.0.1, so the loopback peer
                    # check above no longer proves a local caller — require a token
                    # for the full data export while the tunnel is up.
                    if not self._recovery_endpoint_allowed(headers_raw):
                        await _write_json(writer, 403, {"error": "recovery_forbidden_remote"})
                        await writer.drain()
                        return
                    if not self._store:
                        err = b'{"error":"no store"}'
                        writer.write(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: " +
                                     str(len(err)).encode() + b"\r\n\r\n" + err)
                        await writer.drain()
                        return
                    try:
                        # R8: default to minimized export; require full=1 query param for full payload
                        _qs_exp = parts[1].split("?", 1)[1] if (len(parts) > 1 and "?" in parts[1]) else ""
                        _full_export = "full=1" in _qs_exp
                        # Scope to the account that asked (ticket from its socket).
                        # Without one, a gateway holding several accounts' data
                        # exports in full only for the operator's token.
                        from urllib.parse import parse_qs as _pqs_exp
                        _ticket = (_pqs_exp(_qs_exp).get("ticket") or [""])[0]
                        _export_owner = None
                        if _ticket:
                            _export_owner = self._take_export_ticket(_ticket)
                            if not _export_owner:
                                await _write_json(writer, 403, {"error": "export_ticket_invalid"})
                                await writer.drain()
                                return
                        elif (len(self._store.local_account_owners() - {self._own_gateway_did()}) > 1
                              and not self._recovery_token_ok(headers_raw)):
                            await _write_json(writer, 403, {"error": "export_needs_account"})
                            await writer.drain()
                            return
                        # A ticket export is the account's own backup, fetched
                        # over its authenticated socket: always the full data, so
                        # a restore does not come back with truncated messages.
                        if _export_owner:
                            _full_export = True
                        export_data = self._store.export_all(
                            minimize=not _full_export, owner_webid=_export_owner)
                        resp_bytes = json.dumps(export_data).encode()
                        # R14.1.3: chunked transfer encoding — avoids holding Content-Length
                        CHUNK = 65536
                        writer.write(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                            b"Content-Disposition: attachment; filename=proxion-export.json\r\n"
                            b"Transfer-Encoding: chunked\r\n\r\n"
                        )
                        for i in range(0, len(resp_bytes), CHUNK):
                            chunk = resp_bytes[i:i + CHUNK]
                            writer.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                            await writer.drain()
                        writer.write(b"0\r\n\r\n")
                    except Exception as exc:
                        err = json.dumps({"error": str(exc)}).encode()
                        writer.write(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: " +
                                     str(len(err)).encode() + b"\r\n\r\n" + err)
                    await writer.drain()
                    return

                # ── GET /setup/pod — R16.2.3: current pod connection status ──
                if method == "GET" and path == "/setup/pod":
                    _connected = bool(self._pod_available and self._pod_url)
                    if self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        _setup_status = {
                            "connected": _connected,
                            "pod_url": self._pod_url or None,
                            "css_url": getattr(self.config, "css_url", None),
                        }
                    else:
                        # Untrusted callers learn only whether a pod is connected,
                        # not its URL (the POST is already trusted-origin gated).
                        _setup_status = {"connected": _connected}
                    status_data = json.dumps(_setup_status).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        + _gated_acao()
                        + b"Content-Length: "
                        + str(len(status_data)).encode() + b"\r\n\r\n" + status_data
                    )
                    await writer.drain()
                    return

                # ── POST /setup/pod — R16.2.1: wizard pod credential intake ──
                if method == "POST" and path == "/setup/pod":
                    if not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        fb = b'{"error":"forbidden origin"}'
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n"
                                     b"Access-Control-Allow-Origin: *\r\nContent-Length: "
                                     + str(len(fb)).encode() + b"\r\n\r\n" + fb)
                        await writer.drain()
                        return
                    # Repointing the pod backend rewrites where the owner's identity
                    # and data live, so it belongs with the recovery endpoints: a live
                    # tunnel makes loopback/Origin trust meaningless (cloudflared
                    # collapses peer_ip to loopback), so require the provisioned token
                    # then. Genuine local desktop (no tunnel) is unaffected.
                    if not self._recovery_endpoint_allowed(headers_raw):
                        await _write_json(writer, 403, {"error": "recovery_forbidden_remote"})
                        await writer.drain()
                        return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 8192), 10.0)
                    try:
                        req = json.loads(body) if body else {}
                    except Exception:
                        req = {}
                    css_url = req.get("css_url", "").strip().rstrip("/")
                    email = req.get("email", "").strip()
                    password = req.get("password", "")
                    if not (css_url and email and password):
                        err = b'{"status":"error","message":"css_url, email, and password are required"}'
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\n"
                                     b"Access-Control-Allow-Origin: *\r\nContent-Length: "
                                     + str(len(err)).encode() + b"\r\n\r\n" + err)
                        await writer.drain()
                        return
                    try:
                        await asyncio.get_event_loop().run_in_executor(
                            None, self._connect_css_sync, css_url, email, password
                        )
                        self._pod_available = True
                        self.config.css_url = css_url
                        self.config.css_email = email
                        self.config.css_password = password
                        await self.broadcast({"type": "pod_status", "available": True,
                                              "pod_url": self._pod_url or ""})
                        ok = json.dumps({"status": "ok", "pod_url": self._pod_url or ""}).encode()
                        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                     b"Access-Control-Allow-Origin: *\r\nContent-Length: "
                                     + str(len(ok)).encode() + b"\r\n\r\n" + ok)
                    except Exception as exc:
                        msg = str(exc)
                        logger.warning("/setup/pod failed for %s: %s", css_url, msg)
                        if "401" in msg or "Unauthorized" in msg or "invalid credentials" in msg.lower():
                            human = "Incorrect email or password."
                        elif "connect" in msg.lower() or "refused" in msg.lower():
                            human = f"Could not reach {css_url}. Check the URL and try again."
                        else:
                            human = "Couldn't connect to that pod. Check the address and try again."
                        err = json.dumps({"status": "error", "message": human}).encode()
                        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                     b"Access-Control-Allow-Origin: *\r\nContent-Length: "
                                     + str(len(err)).encode() + b"\r\n\r\n" + err)
                    await writer.drain()
                    return

                # ── OPTIONS /setup/pod — CORS preflight ──
                if method == "OPTIONS" and path == "/setup/pod":
                    if not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                    else:
                        acao = (origin_header or b"null")
                        writer.write(
                            b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: " + acao + b"\r\n"
                            b"Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                            b"Access-Control-Allow-Headers: Content-Type\r\n\r\n"
                        )
                    await writer.drain()
                    return

                # ── GET /backup — R12.1.2: identity backup download ──
                if method == "GET" and path == "/backup":
                    if _check_http_rate(peer_ip, "backup"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    # A live tunnel makes loopback peer_ip and the Origin header
                    # attacker-controlled, so refuse the identity export to an
                    # anonymous remote caller unless a provisioned token is present.
                    if not self._recovery_endpoint_allowed(headers_raw):
                        await _write_json(writer, 403, {"error": "recovery_forbidden_remote"})
                        await writer.drain()
                        return
                    # Admin token check (Round 6)
                    _admin_token = os.environ.get("PROXION_ADMIN_API_TOKEN", "")
                    if _admin_token:
                        _auth_header = headers_raw.get(b"authorization", b"").decode("utf-8", errors="replace")
                        _req_token = _auth_header.removeprefix("Bearer ").strip() if _auth_header else ""
                        import hmac as _hmac_admin
                        if not _req_token or not _hmac_admin.compare_digest(_req_token, _admin_token):
                            err = b'{"error":"admin_token_required"}'
                            writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n"
                                         b"Content-Length: " + str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    # Legacy PROXION_API_TOKEN check (fallback)
                    _api_token_env = os.environ.get("PROXION_API_TOKEN", "")
                    _auth_header = headers_raw.get(b"authorization", b"").decode("utf-8", errors="replace")
                    if _api_token_env and not _admin_token:
                        import hmac as _hmac_legacy
                        _req_token = _auth_header.removeprefix("Bearer ").strip() if _auth_header else ""
                        if not _req_token or not _hmac_legacy.compare_digest(_req_token, _api_token_env):
                            err = b'{"error":"unauthorized"}'
                            writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n"
                                         b"Content-Length: " + str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    elif not _admin_token and not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        # A valid admin token (checked above) authenticates the
                        # caller; only an untokened caller falls back to Origin.
                        fb = b'{"error":"forbidden origin"}'
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n"
                                     b"Content-Length: " + str(len(fb)).encode() + b"\r\n\r\n" + fb)
                        await writer.drain()
                        return
                    # R11: per-day operation budget (max 20 backup exports/day)
                    if self._store and not self._store.check_operation_budget("backup_export", 20):
                        await _write_json(writer, 429, {"error": "recovery_budget_exceeded"})
                        await writer.drain()
                        return
                    if self._store:
                        self._store.increment_operation_budget("backup_export")
                    # R10: check backup mode
                    import urllib.parse as _urlparse_bk
                    _qs_bk = parts[1].split("?", 1)[1] if (len(parts) > 1 and "?" in parts[1]) else ""
                    _qs_params_bk: dict = {}
                    for _kv_bk in _qs_bk.split("&"):
                        if "=" in _kv_bk:
                            _k_bk, _v_bk = _kv_bk.split("=", 1)
                            _qs_params_bk[_k_bk] = _urlparse_bk.unquote_plus(_v_bk)
                    _backup_mode = _qs_params_bk.get("mode", "passphrase")
                    _recipient_pubkey = _qs_params_bk.get("recipient_pubkey", "").strip()
                    _format_bk = _qs_params_bk.get("format", "v1")
                    if _format_bk not in ("v1", "v2"):
                        await _write_json(writer, 400, {"error": "invalid_backup_format",
                                                         "detail": "format must be v1 or v2"})
                        await writer.drain()
                        return
                    if _format_bk == "v2":
                        # Key backup v2 (docs/KEY_BACKUP.md): opened with a passphrase or
                        # a recovery code, never written without one.
                        _secret_kind_bk = _qs_params_bk.get("secret", "passphrase")
                        _secret_bk = headers_raw.get(b"x-proxion-passphrase", b"").decode("utf-8", errors="replace")
                        if not _secret_bk:
                            _secret_bk = _qs_params_bk.get("passphrase", "")
                        if _backup_mode != "passphrase" or _recipient_pubkey or _secret_kind_bk not in ("passphrase", "code"):
                            await _write_json(writer, 400, {"error": "invalid_backup_mode",
                                                             "detail": "format v2 takes a passphrase or a recovery code"})
                            await writer.drain()
                            return
                        if not _secret_bk:
                            await _write_json(writer, 400, {"error": "passphrase required"})
                            await writer.drain()
                            return
                        from . import key_backup_v2 as _kb2
                        if _secret_kind_bk == "code" and _kb2.normalise_code(_secret_bk) is None:
                            await _write_json(writer, 400, {"error": "invalid_recovery_code"})
                            await writer.drain()
                            return
                        try:
                            backup_bytes = (await asyncio.to_thread(
                                _kb2.export_agent, self.agent, _secret_bk, _secret_kind_bk)).encode("utf-8")
                        except ValueError:
                            await _write_json(writer, 400, {"error": "invalid_passphrase"})
                            await writer.drain()
                            return
                        writer.write(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                            + _NO_STORE_HDR
                            + b"Content-Disposition: attachment; filename=\"proxion-key-backup.json\"\r\n"
                            b"Content-Length: " + str(len(backup_bytes)).encode() + b"\r\n\r\n" + backup_bytes
                        )
                        await writer.drain()
                        return
                    if _backup_mode not in ("passphrase", "recipient_key"):
                        await _write_json(writer, 400, {"error": "invalid_backup_mode",
                                                         "detail": "mode must be passphrase or recipient_key"})
                        await writer.drain()
                        return
                    if _backup_mode == "passphrase" and _recipient_pubkey:
                        await _write_json(writer, 400, {"error": "invalid_backup_mode",
                                                         "detail": "passphrase and recipient_key modes are mutually exclusive"})
                        await writer.drain()
                        return
                    if _backup_mode == "recipient_key":
                        if not _recipient_pubkey:
                            await _write_json(writer, 400, {"error": "invalid_backup_mode",
                                                             "detail": "recipient_pubkey required for recipient_key mode"})
                            await writer.drain()
                            return
                        try:
                            if len(bytes.fromhex(_recipient_pubkey)) != 32:
                                raise ValueError("must be 32 bytes")
                        except Exception:
                            await _write_json(writer, 400, {"error": "invalid_backup_mode",
                                                             "detail": "recipient_pubkey must be 32-byte X25519 key hex"})
                            await writer.drain()
                            return
                        try:
                            backup_bytes = self.agent.export_backup(recipient_pubkey_hex=_recipient_pubkey)
                            writer.write(
                                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                + _NO_STORE_HDR
                                + b"Content-Disposition: attachment; filename=\"proxion-backup.json\"\r\n"
                                b"Content-Length: " + str(len(backup_bytes)).encode() + b"\r\n\r\n" + backup_bytes
                            )
                        except Exception as exc:
                            err = json.dumps({"error": str(exc)}).encode()
                            writer.write(b"HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\n"
                                         + _NO_STORE_HDR
                                         + b"Content-Length: " + str(len(err)).encode() + b"\r\n\r\n" + err)
                        await writer.drain()
                        return
                    # Passphrase mode
                    _pp = headers_raw.get(b"x-proxion-passphrase", b"").decode("utf-8", errors="replace")
                    if not _pp:
                        _pp = _qs_params_bk.get("passphrase", "")
                    if not _pp:
                        err = b'{"error":"passphrase required"}'
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\n"
                                     b"Content-Length: " + str(len(err)).encode() + b"\r\n\r\n" + err)
                        await writer.drain()
                        return
                    try:
                        backup_bytes = self.agent.export_backup(passphrase=_pp.encode("utf-8"))
                        writer.write(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                            + _NO_STORE_HDR
                            + b"Content-Disposition: attachment; filename=\"proxion-backup.json\"\r\n"
                            b"Content-Length: " + str(len(backup_bytes)).encode() + b"\r\n\r\n" + backup_bytes
                        )
                    except Exception as exc:
                        err = json.dumps({"error": str(exc)}).encode()
                        writer.write(b"HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\n"
                                     + _NO_STORE_HDR
                                     + b"Content-Length: " + str(len(err)).encode() + b"\r\n\r\n" + err)
                    await writer.drain()
                    return

                # ── POST /restore — R12.1.4: identity restore ──
                if method == "POST" and path == "/restore":
                    if os.environ.get("PROXION_SAFE_MODE") == "1":
                        await _write_json(writer, 503, {"error": "safe_mode_enabled"})
                        return
                    if _check_http_rate(peer_ip, "backup"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    # R11: per-day operation budget (max 3 restore ops/day)
                    if self._store and not self._store.check_operation_budget("restore", 3):
                        await _write_json(writer, 429, {"error": "recovery_budget_exceeded"})
                        await writer.drain()
                        return
                    # A live tunnel makes loopback peer_ip and the Origin header
                    # attacker-controlled, so refuse the identity replace to an
                    # anonymous remote caller unless a provisioned token is present.
                    if not self._recovery_endpoint_allowed(headers_raw):
                        await _write_json(writer, 403, {"error": "recovery_forbidden_remote"})
                        await writer.drain()
                        return
                    # Admin token check (Round 6)
                    _admin_token = os.environ.get("PROXION_ADMIN_API_TOKEN", "")
                    if _admin_token:
                        _auth_header = headers_raw.get(b"authorization", b"").decode("utf-8", errors="replace")
                        _req_token = _auth_header.removeprefix("Bearer ").strip() if _auth_header else ""
                        import hmac as _hmac_admin
                        if not _req_token or not _hmac_admin.compare_digest(_req_token, _admin_token):
                            err = b'{"error":"admin_token_required"}'
                            writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n"
                                         b"Content-Length: " + str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    # Legacy PROXION_API_TOKEN check (fallback)
                    _api_token_env = os.environ.get("PROXION_API_TOKEN", "")
                    _auth_header = headers_raw.get(b"authorization", b"").decode("utf-8", errors="replace")
                    if _api_token_env and not _admin_token:
                        import hmac as _hmac_legacy
                        _req_token = _auth_header.removeprefix("Bearer ").strip() if _auth_header else ""
                        if not _req_token or not _hmac_legacy.compare_digest(_req_token, _api_token_env):
                            err = b'{"error":"unauthorized"}'
                            writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n"
                                         b"Content-Length: " + str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    elif not _admin_token and not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        # A valid admin token (checked above) authenticates the
                        # caller; only an untokened caller falls back to Origin.
                        fb = b'{"error":"forbidden origin"}'
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n"
                                     b"Content-Length: " + str(len(fb)).encode() + b"\r\n\r\n" + fb)
                        await writer.drain()
                        return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 4 * 1024 * 1024), 30.0)
                    # R7: Restore manifest verification
                    _manifest_hdr_r = headers_raw.get(b"x-proxion-import-manifest", b"").decode("utf-8", errors="replace")
                    _require_manifest_r = os.environ.get("PROXION_REQUIRE_IMPORT_MANIFEST") == "1"
                    _manifest_sha256_r = None
                    if _manifest_hdr_r:
                        try:
                            _manifest_r = json.loads(_manifest_hdr_r)
                            _manifest_sha256_r = _manifest_r.get("sha256")
                            if _manifest_sha256_r:
                                import hashlib as _hl_rst
                                _actual_sha256_r = _hl_rst.sha256(body).hexdigest()
                                if _actual_sha256_r != _manifest_sha256_r:
                                    err = b'{"error":"import_manifest_hash_mismatch"}'
                                    writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: " +
                                                 str(len(err)).encode() + b"\r\n\r\n" + err)
                                    await writer.drain()
                                    return
                        except Exception:
                            err = b'{"error":"invalid_import_manifest"}'
                            writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: " +
                                         str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    elif _require_manifest_r:
                        err = b'{"error":"import_manifest_required"}'
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: " +
                                     str(len(err)).encode() + b"\r\n\r\n" + err)
                        await writer.drain()
                        return
                    # R8: Two-person recovery control
                    if os.environ.get("PROXION_REQUIRE_RECOVERY_APPROVAL") == "1" and self._store:
                        _recovery_op_id_r = headers_raw.get(b"x-proxion-recovery-op-id", b"").decode("utf-8", errors="replace").strip()
                        if not _recovery_op_id_r:
                            await _write_json(writer, 403, {"error": "recovery_approval_required"})
                            await writer.drain()
                            return
                        _r_op = self._store.get_recovery_operation(_recovery_op_id_r)
                        if not _r_op or not _r_op.get("confirmed") or _r_op.get("used") or _r_op.get("expires_at", 0) < time.time():
                            await _write_json(writer, 403, {"error": "invalid_or_expired_recovery_op"})
                            await writer.drain()
                            return
                        if _r_op.get("op_type") != "restore":
                            await _write_json(writer, 403, {"error": "recovery_op_type_mismatch"})
                            await writer.drain()
                            return
                        # R9: fingerprint binding check
                        _stored_fp_r = _r_op.get("requester_fingerprint")
                        if _stored_fp_r:
                            _req_fp_r = hashlib.sha256(
                                f"{peer_ip}|restore".encode()
                            ).hexdigest()
                            if _req_fp_r != _stored_fp_r:
                                await _write_json(writer, 403, {"error": "recovery_fingerprint_mismatch"})
                                await writer.drain()
                                return
                        self._store.consume_recovery_operation(_recovery_op_id_r)

                    # A kit is either passphrase-encrypted (the default) or sealed to an
                    # escrow X25519 key (/backup?mode=recipient_key). Read the mode from
                    # the kit so each asks for the secret it actually needs.
                    # A v2 key backup (docs/KEY_BACKUP.md) is opened with the passphrase
                    # or recovery code sent the same way as a v1 passphrase.
                    from . import key_backup_v2 as _kb2_r
                    _is_v2_r = _kb2_r.is_v2_envelope(body)
                    try:
                        _kit_mode_r = "passphrase" if _is_v2_r else json.loads(body.decode("utf-8")).get("backup_mode", "passphrase")
                    except Exception:
                        _kit_mode_r = "passphrase"  # import_backup reports the parse error
                    _pp_r = ""
                    _rk_priv_r = None
                    if _kit_mode_r == "recipient_key":
                        _rk_hex_r = headers_raw.get(b"x-proxion-recipient-privkey", b"").decode(
                            "utf-8", errors="replace").strip()
                        try:
                            from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey as _XPK_r
                            _rk_raw_r = bytes.fromhex(_rk_hex_r)
                            if len(_rk_raw_r) != 32:
                                raise ValueError("must be 32 bytes")
                            _rk_priv_r = _XPK_r.from_private_bytes(_rk_raw_r)
                        except Exception:
                            await _write_json(writer, 400, {
                                "error": "recipient key required",
                                "detail": "send the escrow X25519 private key as 32-byte hex in X-Proxion-Recipient-Privkey",
                            })
                            await writer.drain()
                            return
                    else:
                        # Extract passphrase: prefer X-Proxion-Passphrase header, fall back to query string
                        _pp_r = headers_raw.get(b"x-proxion-passphrase", b"").decode("utf-8", errors="replace")
                        if not _pp_r:
                            import urllib.parse as _urlparse_r
                            _qs_r = parts[1].split("?", 1)[1] if (len(parts) > 1 and "?" in parts[1]) else ""
                            for _kv_r in _qs_r.split("&"):
                                if _kv_r.startswith("passphrase="):
                                    _pp_r = _urlparse_r.unquote_plus(_kv_r[len("passphrase="):])
                        if not _pp_r:
                            err = b'{"error":"passphrase required"}'
                            writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\n"
                                         b"Content-Length: " + str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    _dry_run_r = _query_flag(_query_string, "dry_run")
                    # Opening a kit (scrypt for v1 PEMs and v2) runs in a worker
                    # thread so it does not stall other clients. Replies carry a
                    # fixed code; the cause is logged here only.
                    try:
                        from .persist import AgentState as _AS
                        if _is_v2_r:
                            new_agent = await asyncio.to_thread(_kb2_r.import_agent, body, _pp_r)
                        elif _rk_priv_r is not None:
                            new_agent = await asyncio.to_thread(
                                _AS.import_backup, body, recipient_privkey=_rk_priv_r)
                        else:
                            new_agent = await asyncio.to_thread(
                                _AS.import_backup, body, _pp_r.encode("utf-8"))
                    except Exception as exc:
                        logger.warning("restore: kit did not open (%s: %s)", type(exc).__name__, exc)
                        await _write_json(writer, 400, {"error": "backup_unopenable"})
                        await writer.drain()
                        return
                    try:
                        if _dry_run_r:
                            # Dry-run mode: validate but don't persist
                            dry_resp = json.dumps({"dry_run": True, "valid": True}).encode()
                            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                         + _NO_STORE_HDR
                                         + b"Content-Length: " + str(len(dry_resp)).encode() + b"\r\n\r\n" + dry_resp)
                        else:
                            # Persist first, as the raw identity.key/store.key the launcher
                            # (run_gateway.py, the Tauri sidecar) loads, and move the
                            # LocalStore secrets to the new identity's wrap key. Only then
                            # switch the live identity, so a failure leaves the gateway on
                            # its old identity rather than half-restored.
                            if self.config.db_path:
                                from pathlib import Path as _P
                                from .keyfiles import persist_restored_keys
                                persist_restored_keys(_P(self.config.db_path).parent, new_agent, self._store,
                                                      vault_dek=self.config.vault_dek)
                            elif self._store is not None and not self.config.vault_dek:
                                self._store.rewrap_secrets(new_agent.db_wrap_key())
                            self.agent = new_agent
                            self._identity_replaced()
                            await self.broadcast({"type": "identity_restored"})
                            if self._store:
                                self._store.increment_operation_budget("restore")
                            ok = b'{"status":"ok"}'
                            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                         + _NO_STORE_HDR
                                         + b"Content-Length: " + str(len(ok)).encode() + b"\r\n\r\n" + ok)
                    except Exception:
                        logger.exception("restore: the opened kit could not be applied")
                        await _write_json(writer, 500, {"error": "restore_failed"})
                    await writer.drain()
                    return

                # ── POST /import — data import (R14.2) ──
                if method == "POST" and path == "/import":
                    if os.environ.get("PROXION_SAFE_MODE") == "1":
                        await _write_json(writer, 503, {"error": "safe_mode_enabled"})
                        return
                    if _check_http_rate(peer_ip, "backup"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    # R11: per-day operation budget (max 10 import ops/day)
                    if self._store and not self._store.check_operation_budget("import", 10):
                        await _write_json(writer, 429, {"error": "recovery_budget_exceeded"})
                        await writer.drain()
                        return
                    # A live tunnel makes loopback peer_ip and the Origin header
                    # attacker-controlled, so refuse the data import to an anonymous
                    # remote caller unless a provisioned token is present.
                    if not self._recovery_endpoint_allowed(headers_raw):
                        await _write_json(writer, 403, {"error": "recovery_forbidden_remote"})
                        await writer.drain()
                        return
                    # Admin token check (Round 6)
                    _admin_token = os.environ.get("PROXION_ADMIN_API_TOKEN", "")
                    if _admin_token:
                        _auth_header = headers_raw.get(b"authorization", b"").decode("utf-8", errors="replace")
                        _req_token = _auth_header.removeprefix("Bearer ").strip() if _auth_header else ""
                        import hmac as _hmac_admin
                        if not _req_token or not _hmac_admin.compare_digest(_req_token, _admin_token):
                            err = b'{"error":"admin_token_required"}'
                            writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n"
                                         b"Access-Control-Allow-Origin: *\r\nContent-Length: "
                                         + str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    # Legacy PROXION_API_TOKEN check (fallback)
                    _api_token_env = os.environ.get("PROXION_API_TOKEN", "")
                    _auth_header = headers_raw.get(b"authorization", b"").decode("utf-8", errors="replace")
                    if _api_token_env and not _admin_token:
                        import hmac as _hmac_legacy
                        _req_token = _auth_header.removeprefix("Bearer ").strip() if _auth_header else ""
                        if not _req_token or not _hmac_legacy.compare_digest(_req_token, _api_token_env):
                            err = b'{"error":"unauthorized"}'
                            writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n"
                                         b"Access-Control-Allow-Origin: *\r\nContent-Length: "
                                         + str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    elif not _admin_token and not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        # Drain body before responding so Windows doesn't send a TCP RST
                        # (unread body on close causes ConnectionAbortedError on the client).
                        if content_length > 0:
                            try:
                                await _read_http_body(reader, min(content_length, _IMPORT_MAX), 5.0)
                            except Exception:
                                pass
                        fb = b'{"error":"forbidden origin"}'
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n"
                                     b"Access-Control-Allow-Origin: *\r\nContent-Length: "
                                     + str(len(fb)).encode() + b"\r\n\r\n" + fb)
                        await writer.drain()
                        return
                    if not self._store:
                        err = b'{"error":"no store"}'
                        writer.write(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: " +
                                     str(len(err)).encode() + b"\r\n\r\n" + err)
                        await writer.drain()
                        return
                    body = b""
                    if content_length > 0:
                        body = await _read_http_body(reader, min(content_length, 10 * 1024 * 1024), 30.0)
                    # R8: Two-person recovery control for /import
                    if os.environ.get("PROXION_REQUIRE_RECOVERY_APPROVAL") == "1":
                        _recovery_op_id_i = headers_raw.get(b"x-proxion-recovery-op-id", b"").decode("utf-8", errors="replace").strip()
                        if not _recovery_op_id_i:
                            await _write_json(writer, 403, {"error": "recovery_approval_required"})
                            await writer.drain()
                            return
                        _i_op = self._store.get_recovery_operation(_recovery_op_id_i)
                        if not _i_op or not _i_op.get("confirmed") or _i_op.get("used") or _i_op.get("expires_at", 0) < time.time():
                            await _write_json(writer, 403, {"error": "invalid_or_expired_recovery_op"})
                            await writer.drain()
                            return
                        if _i_op.get("op_type") != "import":
                            await _write_json(writer, 403, {"error": "recovery_op_type_mismatch"})
                            await writer.drain()
                            return
                        # R9: fingerprint binding check for /import
                        _stored_fp_i = _i_op.get("requester_fingerprint")
                        if _stored_fp_i:
                            _req_fp_i = hashlib.sha256(
                                f"{peer_ip}|import".encode()
                            ).hexdigest()
                            if _req_fp_i != _stored_fp_i:
                                await _write_json(writer, 403, {"error": "recovery_fingerprint_mismatch"})
                                await writer.drain()
                                return
                        self._store.consume_recovery_operation(_recovery_op_id_i)

                    # R7: Import manifest verification
                    _manifest_hdr = headers_raw.get(b"x-proxion-import-manifest", b"").decode("utf-8", errors="replace")
                    _require_manifest = os.environ.get("PROXION_REQUIRE_IMPORT_MANIFEST") == "1"
                    _manifest_sha256 = None
                    _manifest_exported_at = None
                    if _manifest_hdr:
                        try:
                            _manifest = json.loads(_manifest_hdr)
                            _manifest_sha256 = _manifest.get("sha256")
                            _manifest_exported_at = _manifest.get("exported_at")
                            if _manifest_sha256:
                                import hashlib as _hl_imp
                                _actual_sha256 = _hl_imp.sha256(body).hexdigest()
                                if _actual_sha256 != _manifest_sha256:
                                    err = b'{"error":"import_manifest_hash_mismatch"}'
                                    writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: " +
                                                 str(len(err)).encode() + b"\r\n\r\n" + err)
                                    await writer.drain()
                                    return
                        except Exception:
                            err = b'{"error":"invalid_import_manifest"}'
                            writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: " +
                                         str(len(err)).encode() + b"\r\n\r\n" + err)
                            await writer.drain()
                            return
                    elif _require_manifest:
                        err = b'{"error":"import_manifest_required"}'
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: " +
                                     str(len(err)).encode() + b"\r\n\r\n" + err)
                        await writer.drain()
                        return
                    # Check for dry_run query parameter (Round 6)
                    _dry_run_i = _query_flag(_query_string, "dry_run")
                    # The account restoring its own export (ticket minted on its
                    # socket). Without one the gateway operator imports and rows
                    # with no local owner go to the gateway identity.
                    from urllib.parse import parse_qs as _pqs_imp
                    _qs_imp = parts[1].split("?", 1)[1] if (len(parts) > 1 and "?" in parts[1]) else ""
                    _imp_ticket = (_pqs_imp(_qs_imp).get("ticket") or [""])[0]
                    _ticket_owner = None
                    if _imp_ticket:
                        _ticket_owner = self._take_export_ticket(_imp_ticket, "import")
                        if not _ticket_owner:
                            await _write_json(writer, 403, {"error": "import_ticket_invalid"})
                            await writer.drain()
                            return
                    try:
                        import_data = json.loads(body)
                        if _dry_run_i:
                            # Dry-run: count valid messages without persisting
                            messages = import_data.get("messages", [])
                            relationships = import_data.get("relationships", [])
                            _msgs_valid = 0
                            for msg in messages:
                                if all(k in msg for k in ["message_id", "thread_id", "thread_type", "from_webid", "content", "timestamp"]):
                                    _msgs_valid += 1
                            _rels_valid = len(relationships)  # simplified validation
                            dry_resp = json.dumps({
                                "dry_run": True,
                                "messages_valid": _msgs_valid,
                                "relationships_valid": _rels_valid,
                                "rejected_rows": len(messages) - _msgs_valid + len([r for r in relationships if not isinstance(r, dict)])
                            }).encode()
                            writer.write(
                                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                b"Access-Control-Allow-Origin: *\r\n"
                                b"Content-Length: " + str(len(dry_resp)).encode() + b"\r\n\r\n" + dry_resp
                            )
                        else:
                            from .didkey import pub_key_to_did as _p2d_imp
                            _import_owner = _ticket_owner or _p2d_imp(self.agent.identity_pub_bytes)
                            # Contacts are certificates of the identity in the
                            # recovery kit. When none of them names this gateway's
                            # identity, the kit was not restored yet: importing now
                            # would silently drop every contact.
                            if self._store.import_needs_other_identity(
                                    import_data, self.agent.identity_pub_bytes.hex()):
                                await _write_json(writer, 409, {"error": "restore_kit_first"})
                                await writer.drain()
                                return
                            counts = self._store.import_data(
                                import_data,
                                owner_pub_hex=self.agent.identity_pub_bytes.hex(),
                                owner_webid=_import_owner,
                                operator=not _ticket_owner,
                            )
                            # Imported revocations and rooms take effect now, not on restart.
                            self._revoked_dids |= self._store.get_revoked_dids()
                            self._hydrate_from_store(only_new=True)
                            await self.broadcast({"type": "import_complete", "counts": counts})
                            resp_bytes = json.dumps({"status": "ok", "counts": counts}).encode()
                            writer.write(
                                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                b"Access-Control-Allow-Origin: *\r\n"
                                b"Content-Length: " + str(len(resp_bytes)).encode() + b"\r\n\r\n" + resp_bytes
                            )
                    except Exception as exc:
                        # A stable code, not the exception text: "Expecting value:
                        # line 1 column 1" means nothing to the user.
                        logger.warning("Import rejected: %s", exc)
                        err = json.dumps({"error": "invalid_import_file"}).encode()
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: " +
                                     str(len(err)).encode() + b"\r\n\r\n" + err)
                    await writer.drain()
                    return

                # ── GET /vapid-public-key — VAPID public key for WebPush registration ──
                if method == "GET" and path == "/vapid-public-key":
                    _vpub = getattr(self, "_vapid_public_b64", "")
                    if not _vpub:
                        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                    else:
                        import json as _jvap
                        _vbody = _jvap.dumps({"publicKey": _vpub}).encode()
                        writer.write(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                            + b"Access-Control-Allow-Origin: *\r\n"
                            + b"Content-Length: " + str(len(_vbody)).encode() + b"\r\n\r\n"
                            + _vbody
                        )
                    await writer.drain()
                    return

                # ── POST /solid-webhook/{token} — CSS inbox notification → Web Push (R77) ──
                # CSS's WebhookChannel2023 POSTs here when a user's inbox changes. We
                # treat the body as an opaque nudge, verify the token, and relay a
                # content-free push. Always 204 so we never leak token validity.
                if method == "POST" and path.startswith("/solid-webhook/"):
                    # Per-IP rate limit (F13): the token is sound (HMAC +
                    # compare_digest) but the endpoint is otherwise open, so cap
                    # the fire-and-forget dispatch. Reuses the "webhook" group.
                    if _check_http_rate(peer_ip, "webhook"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    _wh_token = path[len("/solid-webhook/"):]
                    try:
                        if content_length > 0:
                            await _read_http_body(reader, min(content_length, 65536), 10.0)
                    except Exception:
                        pass
                    if _wh_token:
                        try:
                            import asyncio as _a_wh
                            _a_wh.get_event_loop().run_in_executor(
                                None, self._deliver_inbox_webhook, _wh_token)
                        except Exception:
                            pass
                    writer.write(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n")
                    await writer.drain()
                    return

                # ── POST /api/pod-disconnect — sign-out fallback usable without WebSocket ──
                if method == "POST" and path == "/api/pod-disconnect":
                    if not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    # Deleting pod credentials is an owner op; loopback/Origin is not an
                    # authenticator over the tunnel. The authenticated owner uses the WS
                    # disconnect_pod path; this HTTP fallback stays local-only when a
                    # tunnel is live.
                    if not self._recovery_endpoint_allowed(headers_raw):
                        await _write_json(writer, 403, {"error": "recovery_forbidden_remote"})
                        await writer.drain()
                        return
                    self._pod_url = None
                    self._pod_webid = None
                    self.dm_clients.clear()
                    if self.config.db_path:
                        from pathlib import Path as _Path_pd
                        _cp = _Path_pd(self.config.db_path).parent / "pod_creds.json"
                        _cp.unlink(missing_ok=True)
                    logger.info("pod disconnected via HTTP /api/pod-disconnect")
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        b"Access-Control-Allow-Origin: *\r\nContent-Length: 4\r\n\r\nnull"
                    )
                    await writer.drain()
                    return

                # ── GET /message-edits — edit history (R13.11) ──
                if method == "GET" and path == "/message-edits":
                    if _check_http_rate(peer_ip, "message_edits"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    if not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    # Edit history holds earlier message text from any thread on this
                    # gateway. Loopback is not an actor over the tunnel or a reverse
                    # proxy, so require the provisioned token there (like /contacts).
                    if not self._recovery_endpoint_allowed(headers_raw):
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    import urllib.parse as _up_me
                    _qs_me = parts[1].split("?", 1)[1] if (len(parts) > 1 and "?" in parts[1]) else ""
                    _mid = ""
                    for _kv in _qs_me.split("&"):
                        if _kv.startswith("message_id="):
                            _mid = _up_me.unquote_plus(_kv[len("message_id="):])
                    if self._store and _mid:
                        _edits = self._store.get_edits(_mid)
                    else:
                        _edits = []
                    _eb = json.dumps(_edits).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        b"Content-Length: " + str(len(_eb)).encode() + b"\r\n\r\n" + _eb
                    )
                    await writer.drain()
                    return

                # ── GET /contacts — contact list (R13.14) ──
                if method == "GET" and (path == "/contacts" or path.startswith("/contacts?")):
                    if _check_http_rate(peer_ip, "contacts"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    if not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    # The full contact roster (WebIDs, display names, avatars) is
                    # sensitive; loopback/Origin is meaningless over the tunnel, so also
                    # require the provisioned token then (like the recovery endpoints).
                    if not self._recovery_endpoint_allowed(headers_raw):
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    if self._store:
                        _contacts = self._store.get_all_contacts(100)
                    else:
                        _contacts = []
                    _cb = json.dumps(_contacts).encode()
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        b"Content-Length: " + str(len(_cb)).encode() + b"\r\n\r\n" + _cb
                    )
                    await writer.drain()
                    return

                # ── POST /contacts — manual contact add (R13.14) ──
                if method == "POST" and path == "/contacts":
                    _api_token_env_c = os.environ.get("PROXION_API_TOKEN", "")
                    _auth_header_c = headers_raw.get(b"authorization", b"").decode("utf-8", errors="replace")
                    if _api_token_env_c:
                        import hmac as _hmac_legacy
                        _req_token_c = _auth_header_c.removeprefix("Bearer ").strip() if _auth_header_c else ""
                        if not _req_token_c or not _hmac_legacy.compare_digest(_req_token_c, _api_token_env_c):
                            writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
                            await writer.drain()
                            return
                    elif not self._is_trusted_origin(origin_header, http_port, _trust_peer):
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    _body_c = b""
                    if content_length > 0:
                        _body_c = await _read_http_body(reader, min(content_length, 4096), 10.0)
                    try:
                        _cd = json.loads(_body_c)
                        if self._store and _cd.get("webid") and _cd.get("display_name"):
                            self._store.upsert_contact(
                                _cd["webid"], _cd["display_name"],
                                avatar_url=_cd.get("avatar_url"), source="manual"
                            )
                        _cr = b'{"status":"ok"}'
                        writer.write(b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\n"
                                     b"Content-Length: " + str(len(_cr)).encode() + b"\r\n\r\n" + _cr)
                    except Exception as _exc_c:
                        _err_c = json.dumps({"error": str(_exc_c)}).encode()
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Length: "
                                     + str(len(_err_c)).encode() + b"\r\n\r\n" + _err_c)
                    await writer.drain()
                    return

                # ── POST /webhook/{token} — incoming webhook delivery ──
                if path.startswith("/webhook/"):
                    token = path[len("/webhook/"):]
                    if method != "POST":
                        writer.write(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    if _check_http_rate(peer_ip, "webhook"):
                        await _write_429(writer)
                        await writer.drain()
                        return
                    wh = self._store.get_webhook_by_token_with_rotation(token) if self._store else None
                    if not wh or wh.get("direction") != "incoming" or not wh.get("active"):
                        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    # Secret-token check (if configured)
                    wh_secret = wh.get("secret_token") or ""
                    if wh_secret:
                        import hmac as _hmac
                        req_secret = headers_raw.get(b"x-proxion-secret", b"").decode("utf-8", errors="replace")
                        if not _hmac.compare_digest(req_secret.encode(), wh_secret.encode()):
                            writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                            await writer.drain()
                            return
                    # IP allowlist check (if configured)
                    wh_allowed_ips = wh.get("allowed_ips") or ""
                    if wh_allowed_ips and peer_ip:
                        import ipaddress as _ipaddress
                        try:
                            peer_addr = _ipaddress.ip_address(peer_ip)
                            allowed = any(
                                peer_addr in _ipaddress.ip_network(cidr.strip(), strict=False)
                                for cidr in wh_allowed_ips.split(",")
                                if cidr.strip()
                            )
                        except ValueError:
                            allowed = False
                        if not allowed:
                            writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                            await writer.drain()
                            return
                    body_bytes = b""
                    if content_length > 0:
                        body_bytes = await _read_http_body(reader, min(content_length, 65536), 10.0)
                    try:
                        body_json = json.loads(body_bytes)
                    except Exception:
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    wh_content = str(body_json.get("text", body_json.get("content", ""))).strip()[:4000]
                    if not wh_content:
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                        await writer.drain()
                        return
                    import uuid as _uuid_wh_http
                    wh_msg_id = str(_uuid_wh_http.uuid4())
                    wh_event = {
                        "type": "message",
                        "source": "local_room",
                        "thread_id": wh["thread_id"],
                        "message_id": wh_msg_id,
                        "from_webid": f"webhook:{wh['id']}",
                        "from_display_name": wh["bot_name"],
                        "content": wh_content,
                        "is_bot": True,
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                        "local": True,
                    }
                    room = self._local_rooms.get(wh["thread_id"], {})
                    for ws in list(room.get("members", set())):
                        try:
                            await ws.send(json.dumps(wh_event))
                        except Exception:
                            pass
                    if self._store:
                        self._store.save_message(
                            wh_msg_id, wh["thread_id"], "local_room",
                            wh_event["from_webid"], wh["bot_name"], wh_content,
                            wh_event["timestamp"],
                        )
                    ok_bytes = b'{"ok":true}'
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        b"Content-Length: " + str(len(ok_bytes)).encode() + b"\r\n\r\n" + ok_bytes
                    )
                    await writer.drain()
                    return

                # ── Static file serving ──
                _EXT_CT = {
                    '.html': b'text/html; charset=utf-8',
                    '.js':   b'application/javascript; charset=utf-8',
                    '.mjs':  b'application/javascript; charset=utf-8',
                    '.css':  b'text/css',
                    '.json': b'application/manifest+json',
                    # clientid.jsonld is in the service worker's shell list.
                    '.jsonld': b'application/ld+json',
                    '.svg':  b'image/svg+xml',
                    '.png':  b'image/png',
                    '.ico':  b'image/x-icon',
                    '.wasm': b'application/wasm',
                }
                # The web client signs in to the user's Solid pod from the browser
                # (OIDC discovery + token fetches, then pod reads/writes), so the
                # pages it is served as must be allowed to connect to https origins.
                _STATIC_SEC_HDR = _SEC_HDR.replace(
                    b"connect-src 'self' ws: wss:;", b"connect-src 'self' ws: wss: https:;", 1)
                fname = "index.html" if path in ("/", "/index.html") else path.lstrip("/")
                # Only the two wasm Workers (App Lock's Argon2, the post-quantum
                # operations) may compile WebAssembly; a dedicated Worker takes its
                # CSP from its own script response, the page does not.
                if fname in ("argon2-worker.js", "pq-worker.js"):
                    _STATIC_SEC_HDR = _STATIC_SEC_HDR.replace(
                        b"script-src 'self';", b"script-src 'self' 'wasm-unsafe-eval';", 1)
                if web_path is None:
                    body = b"Not found"
                    writer.write(b"HTTP/1.1 404 Not Found\r\n" + _SEC_HDR +
                                 b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
                    await writer.drain()
                    return
                fpath = (web_path / fname).resolve()
                try:
                    fpath.relative_to(web_path.resolve())
                except ValueError:
                    body = b"Forbidden"
                    writer.write(b"HTTP/1.1 403 Forbidden\r\n" + _SEC_HDR +
                                 b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
                    await writer.drain()
                    return
                ct = _EXT_CT.get(fpath.suffix.lower())
                if ct is None or not fpath.exists():
                    body = b"Not found"
                    writer.write(b"HTTP/1.1 404 Not Found\r\n" + _SEC_HDR +
                                 b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
                    await writer.drain()
                    return
                body, etag, gz = _static_file(fpath)
                is_index = (fname == "index.html")
                if is_index:
                    _index_inject = inject
                    # Only hand the x-api-token meta to a genuine local client: a
                    # trusted (loopback/desktop) origin on a non-public deployment,
                    # which keeps in-app recovery working locally while withholding
                    # the token from any LAN visitor when bound to 0.0.0.0.
                    if (_token_meta and not self._public_deployment()
                            and self._is_trusted_origin(origin_header, http_port, _trust_peer)):
                        _index_inject = inject + _token_meta
                    body = body.replace(b"</head>", _index_inject + b"</head>", 1)
                # index.html carries per-request injections (and sometimes the
                # API token), so it is never stored. Everything else may be
                # stored but is revalidated on every use (no-cache + ETag), so
                # a service-worker update still sees the new files at once.
                _keep = (method == "GET" and content_length == 0
                         and req.rstrip().endswith(b"HTTP/1.1")
                         and headers_raw.get(b"connection", b"").lower() != b"close"
                         and conn["served"] < 100)
                _conn_hdr = (b"Connection: keep-alive\r\nKeep-Alive: timeout=5, max=100\r\n"
                             if _keep else b"Connection: close\r\n")
                _gzip_ok = b"gzip" in headers_raw.get(b"accept-encoding", b"").lower()
                if is_index:
                    cc = b"no-store"
                    _extra = b""
                    if _gzip_ok and len(body) >= _GZIP_MIN_BYTES:
                        import gzip as _gz
                        body = _gz.compress(body, 6)
                        _extra = b"Content-Encoding: gzip\r\nVary: Accept-Encoding\r\n"
                else:
                    cc = b"no-cache"
                    _extra = b"ETag: " + etag + b"\r\n"
                    if gz is not None:
                        _extra += b"Vary: Accept-Encoding\r\n"
                    _inm = headers_raw.get(b"if-none-match", b"")
                    if _inm and etag in [t.strip() for t in _inm.split(b",")]:
                        writer.write(
                            b"HTTP/1.1 304 Not Modified\r\n" + _STATIC_SEC_HDR + _extra
                            + _conn_hdr + b"Cache-Control: no-cache\r\n\r\n")
                        await writer.drain()
                        conn["keep"] = _keep
                        return
                    if gz is not None and _gzip_ok:
                        body = gz
                        _extra += b"Content-Encoding: gzip\r\n"
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: " + ct + b"\r\n"
                    + _STATIC_SEC_HDR + _extra + _conn_hdr
                    + b"Content-Length: " + str(len(body)).encode()
                    + b"\r\nCache-Control: " + cc + b"\r\n\r\n" + body
                )
                await writer.drain()
                conn["keep"] = _keep
            except Exception as exc:
                logger.debug(f"HTTP handler error: {exc}")
                conn["keep"] = False
            finally:
                if not conn["keep"]:
                    try:
                        await _drain_unread_body(reader, content_length)
                    except Exception:
                        pass
                    try:
                        writer.close()
                    except Exception:
                        pass

        return handle

    async def _serve_http(self, web_dir: str, http_port: int):
        """Serve the web UI as static HTTP(S), injecting the WS gateway URL.
        Also handles POST /relay for cross-gateway message delivery.
        """
        handle = self._make_http_handler(web_dir, http_port)
        ssl_ctx_http = None
        if self.config.ssl_certfile and self.config.ssl_keyfile:
            from .network import make_server_tls_context
            ssl_ctx_http = make_server_tls_context(self.config.ssl_certfile, self.config.ssl_keyfile)
        try:
            server = await asyncio.start_server(
                handle, self.config.host, http_port, ssl=ssl_ctx_http
            )
        except OSError as exc:
            from .lifecycle import GatewayBindError
            raise GatewayBindError(self.config.host, http_port, exc) from exc
        actual_port = server.sockets[0].getsockname()[1] if server.sockets else http_port
        if http_port == 0 and getattr(self.config, "http_port", None) == 0:
            self.config.http_port = actual_port
        _bound = getattr(self, "_http_bound", None)
        if _bound is not None and not _bound.done():
            _bound.set_result(actual_port)
        scheme = "https" if ssl_ctx_http else "http"
        host_display = self.config.host if self.config.host != "0.0.0.0" else "localhost"
        logger.info(f"Web UI available at {scheme}://{host_display}:{actual_port}")
        async with server:
            await server.serve_forever()

    # _handle_relay_post: moved to _gateway_http.py (HttpEndpointsMixin).
