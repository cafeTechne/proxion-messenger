"""WebID key verification with 24-hour TTL cache.

Verifies that a Solid WebID's profile card authorizes a given Ed25519 public key.
Used by the relay layer to authenticate messages from non-did:key senders.

Lookup strategy (in order):
  1. Proxion discovery file: ``{pod_url}profile/proxion-discovery.json``
     contains ``identity_pub_hex`` written by :func:`publish_proxion_discovery`.
  2. WebID profile card (Turtle or JSON-LD): scans for hex-encoded key material
     in ``publicKey`` / ``verificationMethod`` predicates via substring match.

Results are cached for *_TTL_SECONDS* (default 86400 = 24 h) to avoid repeated
HTTP fetches during a relay burst.
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import OrderedDict, deque
from typing import Optional
from urllib.parse import urlparse, urljoin

from .network import safe_get

logger = logging.getLogger(__name__)

_TTL_SECONDS = 86400  # 24 hours
# A failed lookup is remembered for a shorter time, so an outage at the
# sender's pod does not lock it out for a day.
_NEGATIVE_TTL_SECONDS = 300
# Senders pick the WebID, so the cache is bounded: the oldest entry goes first.
_CACHE_MAX = 1024

# Cache: webid → (pub_hex or None, fetched_at), oldest first
_cache: "OrderedDict[str, tuple[Optional[str], float]]" = OrderedDict()

# Rate-limit: per-peer-IP sliding window of new resolution timestamps
_rate_windows: "OrderedDict[str, deque]" = OrderedDict()
_RATE_LIMIT_WINDOW = 60.0   # seconds
_RATE_LIMIT_MAX = 10        # max new WebID resolutions per IP per window
_RATE_WINDOWS_MAX = 4096    # peer IPs tracked at once

# Lookups running in worker threads at once (async path). Past this a new
# lookup is refused rather than queued, so a flood of slow WebIDs cannot
# hold up the threads that the rest of the gateway shares.
_MAX_CONCURRENT_LOOKUPS = 4
_inflight: dict[str, "asyncio.Future"] = {}


def _check_webid_rate_limit(peer_ip: str, now: float) -> bool:
    """Return True if the resolution is within rate limits, False if exceeded."""
    if not peer_ip:
        return True  # internal / unknown caller — always allow
    window = _rate_windows.get(peer_ip)
    if window is None:
        window = _rate_windows[peer_ip] = deque()
        while len(_rate_windows) > _RATE_WINDOWS_MAX:
            _rate_windows.popitem(last=False)
    while window and now - window[0] >= _RATE_LIMIT_WINDOW:
        window.popleft()
    if len(window) >= _RATE_LIMIT_MAX:
        return False
    window.append(now)
    return True


# Worker threads write the cache while the event loop reads it.
_cache_lock = threading.Lock()


def _cache_lookup(webid: str, now: float) -> tuple[bool, Optional[str]]:
    """Return (hit, pub_hex) for a fresh cache entry; drops a stale one."""
    with _cache_lock:
        entry = _cache.get(webid)
        if entry is None:
            return False, None
        pub_hex, fetched_at = entry
        ttl = _TTL_SECONDS if pub_hex else _NEGATIVE_TTL_SECONDS
        if fetched_at and now - fetched_at < ttl:
            return True, pub_hex
        _cache.pop(webid, None)
        return False, None


def _cache_store(webid: str, pub_hex: Optional[str], now: float) -> None:
    with _cache_lock:
        _cache[webid] = (pub_hex, now)
        _cache.move_to_end(webid)
        while len(_cache) > _CACHE_MAX:
            _cache.popitem(last=False)


def _pod_url_from_webid(webid: str) -> Optional[str]:
    """Best-effort derivation of pod root URL from a WebID.

    For CSS-style WebIDs like ``http://localhost:3000/alice/profile/card#me``
    this returns ``http://localhost:3000/alice/``.  Falls back to the scheme+host
    for unknown layouts.
    """
    try:
        parsed = urlparse(webid)
        path = parsed.path.split("#")[0]
        # Strip /profile/card or /profile/card.ttl
        if "/profile/" in path:
            pod_path = path[: path.index("/profile/") + 1]
        else:
            pod_path = "/"
        return f"{parsed.scheme}://{parsed.netloc}{pod_path}"
    except Exception:
        return None


def _fetch_proxion_discovery(pod_url: str, timeout: float = 5.0) -> Optional[str]:
    """Try to GET {pod_url}profile/proxion-discovery.json and extract identity_pub_hex."""
    try:
        url = urljoin(pod_url, "profile/proxion-discovery.json")
        data_bytes = safe_get(url, timeout=timeout, max_bytes=65_536)
        import json as _json
        data = _json.loads(data_bytes)
        return data.get("identity_pub_hex") or None
    except Exception:
        return None


def _fetch_profile_card(webid: str, timeout: float = 5.0) -> Optional[str]:
    """GET the WebID profile card and search for a hex-encoded 32-byte public key.

    Requests JSON-LD first (simpler to parse); falls back to Turtle.
    Returns the first 64-char lowercase hex string found near a key predicate.
    """
    try:
        profile_url = webid.split("#")[0]
        body_bytes = safe_get(
            profile_url,
            headers={"Accept": "application/ld+json, text/turtle;q=0.9"},
            timeout=timeout,
            max_bytes=524_288,
        )
        body = body_bytes.decode("utf-8", errors="replace")

        # Scan for 64-char hex sequences near key predicates.
        # Comment lines (Turtle: # ...) are skipped to prevent false matches.
        import re
        _HEX64 = re.compile(r'\b([0-9a-fA-F]{64})\b')
        _KEY_PREDICATES = (
            "publicKey", "verificationMethod", "publicKeyHex",
            "identity_pub_hex", "proxion:publicKey",
        )
        lines = body.splitlines()
        for i, line in enumerate(lines):
            if line.strip().startswith("#"):  # skip Turtle/JSON-LD comments
                continue
            if any(pred in line for pred in _KEY_PREDICATES):
                # Search this line and the next two, excluding comment lines
                window_lines = [
                    l for l in lines[i: i + 3]
                    if not l.strip().startswith("#")
                ]
                window = "\n".join(window_lines)
                match = _HEX64.search(window)
                if match:
                    return match.group(1).lower()
        return None
    except Exception:
        return None


def get_webid_pub_hex(
    webid: str,
    _now: Optional[float] = None,
    peer_ip: str = "",
) -> Optional[str]:
    """Return the Ed25519 public key hex authorized by *webid*, or None.

    Results are cached for 24 hours.  Cache hits bypass the rate limiter.
    *peer_ip* is used for the sliding-window rate limiter (max
    ``_RATE_LIMIT_MAX`` new resolutions per ``_RATE_LIMIT_WINDOW`` seconds per IP).
    Pass *_now* (float timestamp) to override the current time in tests.
    """
    now = _now if _now is not None else time.time()

    hit, cached_hex = _cache_lookup(webid, now)
    if hit:
        return cached_hex

    # Cache miss → new network resolution: apply rate limit
    if not _check_webid_rate_limit(peer_ip, now):
        logger.warning("webid_verify: rate limit exceeded for peer IP %s", peer_ip or "<unknown>")
        return None

    result: Optional[str] = None

    pod_url = _pod_url_from_webid(webid)
    if pod_url:
        result = _fetch_proxion_discovery(pod_url)

    if not result:
        result = _fetch_profile_card(webid)

    _cache_store(webid, result, now)
    if result:
        logger.debug("webid_verify: resolved %s → %s…", webid, result[:16])
    else:
        logger.warning("webid_verify: could not resolve public key for %s", webid)
    return result


async def async_get_webid_pub_hex(webid: str, peer_ip: str = "") -> Optional[str]:
    """Event-loop-safe :func:`get_webid_pub_hex`.

    A cache hit answers at once. A miss is rate-limited per *peer_ip*, joins a
    lookup already running for the same WebID, and otherwise runs the blocking
    fetches in a worker thread. When ``_MAX_CONCURRENT_LOOKUPS`` lookups are
    already running it answers None (the relay is refused and the sender
    retries later).
    """
    hit, cached_hex = _cache_lookup(webid, time.time())
    if hit:
        return cached_hex
    running = _inflight.get(webid)
    if running is not None:
        try:
            return await asyncio.shield(running)
        except asyncio.CancelledError:
            raise
        except Exception:
            return None
    if not _check_webid_rate_limit(peer_ip, time.time()):
        logger.warning("webid_verify: rate limit exceeded for peer IP %s", peer_ip or "<unknown>")
        return None
    if len(_inflight) >= _MAX_CONCURRENT_LOOKUPS:
        logger.warning("webid_verify: %d lookups already running, refusing %s",
                       len(_inflight), webid)
        return None
    fut = asyncio.ensure_future(asyncio.to_thread(get_webid_pub_hex, webid))
    _inflight[webid] = fut

    def _done(_f, _key=webid, _mine=fut):
        if _inflight.get(_key) is _mine:
            _inflight.pop(_key, None)
    fut.add_done_callback(_done)
    try:
        return await asyncio.shield(fut)
    except asyncio.CancelledError:
        raise
    except Exception:
        return None
