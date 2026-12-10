"""SSRF-safe HTTP helpers with IP-pinning.

All outbound HTTP requests from Proxion that resolve user-supplied URLs should
use this module.  Resolves hostnames once, validates against private/loopback IP
ranges, then pins the actual request to the resolved IP to prevent DNS-rebinding
TOCTOU attacks.

Set ``PROXION_ALLOW_PRIVATE_RELAY=1`` to bypass private-IP blocking for local
development (e.g. a CSS pod on localhost).
"""
from __future__ import annotations

import ipaddress
import json
import os
import socket
import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Optional, Callable
from urllib.parse import urljoin, urlparse

try:
    import httpx
    _HTTPX_AVAILABLE = True
except ImportError:
    _HTTPX_AVAILABLE = False

_DEFAULT_TIMEOUT = 5.0
_DEFAULT_MAX_BYTES = 1_048_576  # 1 MB
_MAX_REDIRECTS = 5             # bounded, re-validated per hop (SSRF-safe)
_DNS_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="proxion-dns")
_DNS_SLOTS = threading.BoundedSemaphore(16)  # running plus queued, across loops

# Optional audit callback: set via set_audit_fn() to route blocked-URL events
# to a persistent store.  Signature: fn(event_type: str, severity: str, detail: str)
_audit_fn = None


def set_audit_fn(fn) -> None:
    """Register a callable invoked on SSRF-blocked requests.

    ``fn`` receives ``(event_type: str, severity: str, detail: str)`` where
    *detail* is the blocked URL.  Exceptions from the callback are silently
    suppressed to avoid masking the original NetworkError.
    """
    global _audit_fn
    _audit_fn = fn


def clear_audit_fn() -> None:
    """Remove the registered audit callback."""
    global _audit_fn
    _audit_fn = None


class NetworkError(Exception):
    """Raised when a safe network request is blocked or fails."""


def _make_tls_context():
    """Return an SSLContext enforcing TLS 1.2+ with preferred cipher suites.

    Falls back to system defaults if the preferred cipher string is not
    supported by the platform's OpenSSL build.
    """
    import ssl
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    try:
        ctx.set_ciphers("ECDHE+AESGCM:ECDHE+CHACHA20:DHE+AESGCM:DHE+CHACHA20")
    except ssl.SSLError:
        pass  # platform doesn't support the cipher string — use system defaults
    ctx.load_default_certs()
    return ctx


def hybrid_tls_available() -> bool:
    """Whether this Python's OpenSSL offers the hybrid X25519MLKEM768 TLS group.

    OpenSSL 3.5 and later include it in the default group list, so TLS 1.3
    clients that support it (current browsers) agree a post-quantum hybrid key.
    """
    import ssl
    return ssl.OPENSSL_VERSION_INFO >= (3, 5, 0, 0, 0)


def make_server_tls_context(certfile: str, keyfile: str):
    """Server SSLContext for the gateway: TLS 1.2+ and OpenSSL's default groups.

    The group list is deliberately not narrowed: with OpenSSL 3.5+ the default
    puts X25519MLKEM768 first, and pinning curves would remove it.
    """
    import ssl
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(certfile, keyfile)
    return ctx


def _resolve_safe_ip(url: str) -> Optional[str]:
    """Resolve *url*'s hostname and verify it is not a private/reserved address.

    Returns the first resolved IP on success, ``None`` when the host resolves to
    a private range or on any resolution error.  Checks every returned address —
    if any is private the whole batch is rejected (prevents split-horizon DNS
    bypass).

    Set ``PROXION_ALLOW_PRIVATE_RELAY=1`` to permit loopback/private addresses
    for local development.
    """
    try:
        parsed = urlparse(url)
    except Exception:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    host = parsed.hostname  # strips userinfo to prevent credential bypass
    if not host:
        return None

    allow_private = os.environ.get("PROXION_ALLOW_PRIVATE_RELAY") == "1"
    try:
        infos = socket.getaddrinfo(host, None, socket.AF_UNSPEC, socket.SOCK_STREAM)
    except socket.gaierror:
        return None

    if not infos:
        return None

    first_ip: Optional[str] = None
    for info in infos:
        ip_str = info[4][0]
        try:
            addr = ipaddress.ip_address(ip_str)
            private = (
                addr.is_loopback or addr.is_private or addr.is_link_local
                or addr.is_unspecified or addr.is_reserved or addr.is_multicast
            )
        except ValueError:
            return None
        if private and not allow_private:
            return None
        if first_ip is None:
            first_ip = ip_str

    return first_ip


async def _async_dns_work(check, url: str, timeout: float):
    """Bound DNS admission and waiting without blocking the event loop.

    The OS resolver cannot be force-cancelled. Its slot stays reserved until
    its worker actually finishes, including after the caller times out.
    """
    slots = _DNS_SLOTS
    if timeout <= 0 or not slots.acquire(blocking=False):
        return None
    try:
        future = _DNS_POOL.submit(check, url)
    except Exception:
        slots.release()
        return None
    future.add_done_callback(lambda _: slots.release())
    try:
        return await asyncio.wait_for(asyncio.wrap_future(future), timeout=timeout)
    except asyncio.CancelledError:
        raise
    except Exception:
        return None


async def _async_resolve_safe_ip(url: str, timeout: float = _DEFAULT_TIMEOUT) -> Optional[str]:
    return await _async_dns_work(_resolve_safe_ip, url, timeout)


async def async_validate_url(check: Callable[[str], bool], url: str, timeout: float = _DEFAULT_TIMEOUT) -> bool:
    """Run existing synchronous URL predicates with the same bounded DNS budget."""
    return bool(await _async_dns_work(check, url, timeout))


def _pin_url(url: str, resolved_ip: str) -> tuple[str, dict]:
    """Pin HTTP and HTTPS to the validated address, preserving the Host header.

    HTTPS callers also pass _tls_extensions so certificate verification and SNI
    use the original hostname, never the numeric connection address.
    """
    parsed = urlparse(url)
    default_port = 443 if parsed.scheme == "https" else 80
    port = parsed.port or default_port
    path_qs = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
    ip_authority = f"[{resolved_ip}]" if ":" in resolved_ip else resolved_ip
    host = httpx.URL(url).raw_host.decode("ascii")
    host_header = f"[{host}]" if ":" in host else host
    if port != default_port:
        host_header = f"{host_header}:{port}"
    return f"{parsed.scheme}://{ip_authority}:{port}{path_qs}", {"Host": host_header}


def _tls_extensions(url: str) -> dict:
    # Documented HTTPCore extension, also used for certificate hostname checks.
    if urlparse(url).scheme == "https":
        return {"sni_hostname": httpx.URL(url).raw_host.decode("ascii")}
    return {}


def _request_headers(headers: Optional[dict], pinned: dict) -> dict:
    return {**{k: v for k, v in (headers or {}).items() if k.lower() != "host"}, **pinned}


def safe_get(
    url: str,
    *,
    timeout: float = _DEFAULT_TIMEOUT,
    max_bytes: int = _DEFAULT_MAX_BYTES,
    headers: Optional[dict] = None,
    max_redirects: int = _MAX_REDIRECTS,
) -> bytes:
    """GET *url* with SSRF protection and body size limit.

    Raises :exc:`NetworkError` when the host resolves to a blocked IP range,
    on non-2xx responses, when the body exceeds *max_bytes*, or on any other
    transport failure. Redirects are followed up to *max_redirects* hops, each
    re-validated; ``max_redirects=0`` refuses any redirect.
    """
    if not _HTTPX_AVAILABLE:
        raise NetworkError("httpx is required for network operations")

    try:
        # Follow redirects manually so EVERY hop's host is re-validated + re-pinned.
        # httpx's own follow_redirects would resolve the Location without our SSRF
        # check, letting a public host 302 to an internal/loopback target.
        with httpx.Client(timeout=timeout, follow_redirects=False, verify=_make_tls_context(), trust_env=False) as client:
            current = url
            for _hop in range(max(0, int(max_redirects)) + 1):
                resolved_ip = _resolve_safe_ip(current)
                if resolved_ip is None:
                    if _audit_fn:
                        try:
                            _audit_fn("ssrf_blocked", "warning", current)
                        except Exception:
                            pass
                    raise NetworkError(f"blocked or unresolvable URL: {current!r}")
                pinned_url, extra_headers = _pin_url(current, resolved_ip)
                req_headers = _request_headers(headers, extra_headers)
                with client.stream("GET", pinned_url, headers=req_headers, extensions=_tls_extensions(current)) as resp:
                    if 300 <= resp.status_code < 400:
                        loc = resp.headers.get("location")
                        if not loc:
                            raise NetworkError(f"GET {url}: HTTP {resp.status_code} without Location")
                        current = urljoin(current, loc)
                        continue
                    if resp.status_code < 200 or resp.status_code >= 300:
                        raise NetworkError(f"GET {url}: HTTP {resp.status_code}")
                    chunks: list[bytes] = []
                    received = 0
                    for chunk in resp.iter_bytes(chunk_size=65_536):
                        received += len(chunk)
                        if received > max_bytes:
                            raise NetworkError(
                                f"GET {url}: response exceeds {max_bytes // 1024} KB"
                            )
                        chunks.append(chunk)
                    return b"".join(chunks)
            raise NetworkError(f"GET {url}: too many redirects")
    except NetworkError:
        raise
    except Exception as exc:
        raise NetworkError(f"GET {url} failed: {exc}") from exc


async def async_safe_get(
    url: str,
    *,
    timeout: float = _DEFAULT_TIMEOUT,
    max_bytes: int = _DEFAULT_MAX_BYTES,
    headers: Optional[dict] = None,
    max_redirects: int = _MAX_REDIRECTS,
) -> bytes:
    """Async GET with SSRF protection and body size limit.

    Raises :exc:`NetworkError` when blocked, non-2xx, or body exceeds *max_bytes*.
    ``max_redirects=0`` refuses any redirect (see safe_get).
    """
    if not _HTTPX_AVAILABLE:
        raise NetworkError("httpx is required for network operations")

    try:
        # Manual redirect following so each hop is re-validated + re-pinned (see safe_get).
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False, verify=_make_tls_context(), trust_env=False) as client:
            current = url
            for _hop in range(max(0, int(max_redirects)) + 1):
                resolved_ip = await _async_resolve_safe_ip(current, timeout)
                if resolved_ip is None:
                    if _audit_fn:
                        try:
                            _audit_fn("ssrf_blocked", "warning", current)
                        except Exception:
                            pass
                    raise NetworkError(f"blocked or unresolvable URL: {current!r}")
                pinned_url, extra_headers = _pin_url(current, resolved_ip)
                req_headers = _request_headers(headers, extra_headers)
                async with client.stream("GET", pinned_url, headers=req_headers, extensions=_tls_extensions(current)) as resp:
                    if 300 <= resp.status_code < 400:
                        loc = resp.headers.get("location")
                        if not loc:
                            raise NetworkError(f"GET {url}: HTTP {resp.status_code} without Location")
                        current = urljoin(current, loc)
                        continue
                    if resp.status_code < 200 or resp.status_code >= 300:
                        raise NetworkError(f"GET {url}: HTTP {resp.status_code}")
                    chunks: list[bytes] = []
                    received = 0
                    async for chunk in resp.aiter_bytes(chunk_size=65_536):
                        received += len(chunk)
                        if received > max_bytes:
                            raise NetworkError(
                                f"GET {url}: response exceeds {max_bytes // 1024} KB"
                            )
                        chunks.append(chunk)
                    return b"".join(chunks)
            raise NetworkError(f"GET {url}: too many redirects")
    except NetworkError:
        raise
    except Exception as exc:
        raise NetworkError(f"GET {url} failed: {exc}") from exc


async def async_safe_head(
    url: str,
    *,
    timeout: float = _DEFAULT_TIMEOUT,
    headers: Optional[dict] = None,
) -> Optional[dict]:
    """Async HEAD with SSRF protection.

    Returns the response headers dict on success, ``None`` if blocked or failed.
    """
    if not _HTTPX_AVAILABLE:
        return None

    resolved_ip = await _async_resolve_safe_ip(url, timeout)
    if resolved_ip is None:
        if _audit_fn:
            try:
                _audit_fn("ssrf_blocked", "warning", url)
            except Exception:
                pass
        return None

    pinned_url, extra_headers = _pin_url(url, resolved_ip)
    req_headers = _request_headers(headers, extra_headers)

    try:
        async with httpx.AsyncClient(timeout=timeout, verify=_make_tls_context(), trust_env=False) as client:
            resp = await client.head(pinned_url, headers=req_headers, extensions=_tls_extensions(url))
            return dict(resp.headers)
    except Exception:
        return None


def safe_post(
    url: str, payload: dict, *, timeout: float = _DEFAULT_TIMEOUT,
    max_bytes: int = _DEFAULT_MAX_BYTES,
) -> bytes:
    """POST JSON and read a bounded response; raise NetworkError on failure."""
    import time
    if not _HTTPX_AVAILABLE:
        raise NetworkError("httpx is required for network operations")
    deadline = time.monotonic() + timeout
    resolved_ip = _resolve_safe_ip(url)
    if resolved_ip is None:
        _audit_blocked(url)
        raise NetworkError(f"blocked or unresolvable URL: {url!r}")
    try:
        pinned_url, extra_headers = _pin_url(url, resolved_ip)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise NetworkError("POST deadline exceeded")
        with httpx.Client(timeout=remaining, verify=_make_tls_context(), trust_env=False) as client:
            with client.stream("POST", pinned_url, content=json.dumps(payload).encode(),
                    headers={"Content-Type": "application/json", **extra_headers},
                    extensions=_tls_extensions(url)) as resp:
                if not 200 <= resp.status_code < 300:
                    raise NetworkError(f"POST {url}: HTTP {resp.status_code}")
                chunks, received = [], 0
                for chunk in resp.iter_bytes():
                    if time.monotonic() > deadline:
                        raise NetworkError("POST deadline exceeded")
                    received += len(chunk)
                    if received > max_bytes:
                        raise NetworkError(f"POST {url}: response exceeds {max_bytes} bytes")
                    chunks.append(chunk)
                return b"".join(chunks)
    except NetworkError:
        raise
    except Exception as exc:
        raise NetworkError(f"POST {url} failed: {exc}") from exc


def _audit_blocked(url: str) -> None:
    if _audit_fn:
        try:
            _audit_fn("ssrf_blocked", "warning", url)
        except Exception:
            pass


async def async_safe_post_content(
    url: str, payload: dict, *, timeout: float = _DEFAULT_TIMEOUT,
    max_bytes: int = _DEFAULT_MAX_BYTES,
) -> bytes:
    """POST JSON with a total async deadline and a bounded response body."""
    status, _, body = await async_safe_request("POST", url,
        body=json.dumps(payload).encode(), headers={"Content-Type": "application/json"},
        timeout=timeout, max_bytes=max_bytes)
    if not 200 <= status < 300:
        raise NetworkError(f"POST {url}: HTTP {status}")
    return body


async def async_safe_post_status(
    url: str, payload: dict, *, timeout: float = _DEFAULT_TIMEOUT,
    headers: Optional[dict] = None,
) -> Optional[int]:
    """POST JSON, returning status without downloading any response body."""
    if not _HTTPX_AVAILABLE:
        return None
    try:
        async with asyncio.timeout(timeout):
            resolved_ip = await _async_resolve_safe_ip(url, timeout)
            if resolved_ip is None:
                _audit_blocked(url)
                return None
            pinned_url, pinned_headers = _pin_url(url, resolved_ip)
            req_headers = _request_headers({"Content-Type": "application/json", **(headers or {})}, pinned_headers)
            async with httpx.AsyncClient(timeout=timeout, verify=_make_tls_context(), trust_env=False) as client:
                async with client.stream("POST", pinned_url, content=json.dumps(payload).encode(),
                        headers=req_headers, extensions=_tls_extensions(url)) as resp:
                    return resp.status_code
    except Exception:
        return None


async def async_safe_post(url: str, payload: dict, *, timeout: float = _DEFAULT_TIMEOUT) -> bool:
    """POST JSON without reading a response body. True only for HTTP 2xx."""
    status = await async_safe_post_status(url, payload, timeout=timeout)
    return status is not None and 200 <= status < 300


async def async_safe_request(
    method: str, url: str, *, body: Optional[bytes] = None,
    headers: Optional[dict] = None, timeout: float = _DEFAULT_TIMEOUT,
    max_bytes: int = 65_536,
) -> tuple[int, dict, bytes]:
    """One bounded request with a total deadline including DNS and body reads."""
    try:
        async with asyncio.timeout(timeout):
            return await _async_safe_request(method, url, body=body, headers=headers,
                timeout=timeout, max_bytes=max_bytes)
    except NetworkError:
        raise
    except Exception as exc:
        raise NetworkError(f"{method} {url} failed: {exc}") from exc


async def _async_safe_request(
    method: str,
    url: str,
    *,
    body: Optional[bytes] = None,
    headers: Optional[dict] = None,
    timeout: float = _DEFAULT_TIMEOUT,
    max_bytes: int = 65_536,
) -> tuple[int, dict, bytes]:
    """One unauthenticated request to a foreign host, returned as data.

    The host is resolved and checked like every other helper here (and the
    request pinned to that IP for http), redirects are never followed (a 3xx is
    handed back as-is, never chased), and the body is streamed and capped at
    *max_bytes*. Non-2xx statuses are returned, not raised. Response headers come
    back lower-cased. Raises :exc:`NetworkError` when blocked, too large, or on a
    transport failure.
    """
    if not _HTTPX_AVAILABLE:
        raise NetworkError("httpx is required for network operations")
    method = (method or "").upper()
    resolved_ip = await _async_resolve_safe_ip(url, timeout)
    if resolved_ip is None:
        if _audit_fn:
            try:
                _audit_fn("ssrf_blocked", "warning", url)
            except Exception:
                pass
        raise NetworkError(f"blocked or unresolvable URL: {url!r}")
    pinned_url, extra_headers = _pin_url(url, resolved_ip)
    req_headers = _request_headers(headers, extra_headers)
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False,
                                     verify=_make_tls_context(), trust_env=False) as client:
            async with client.stream(method, pinned_url, headers=req_headers, content=body, extensions=_tls_extensions(url)) as resp:
                chunks: list[bytes] = []
                received = 0
                if method != "HEAD":
                    async for chunk in resp.aiter_bytes(chunk_size=65_536):
                        received += len(chunk)
                        if received > max_bytes:
                            raise NetworkError(f"{method} {url}: response exceeds {max_bytes // 1024} KB")
                        chunks.append(chunk)
                out = {k.lower(): v for k, v in resp.headers.items()}
                return resp.status_code, out, b"".join(chunks)
    except NetworkError:
        raise
    except Exception as exc:
        raise NetworkError(f"{method} {url} failed: {exc}") from exc
