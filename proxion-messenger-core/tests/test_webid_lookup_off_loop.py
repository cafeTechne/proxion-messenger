"""HTTPS WebID senders are resolved off the event loop, with bounds.

A dm_fanout relay or a mailbox drain may name an HTTPS WebID. Resolving it
fetches the sender's pod (two 5 s timeouts plus DNS). That lookup must not run
on the event loop, its cache must be bounded, it is rate-limited per peer IP
and only a few run at once. A legitimate HTTPS sender still verifies.
"""
import asyncio
import http.client
import json
import secrets
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import pytest

pytest.importorskip("websockets")
from gwharness import free_port, start_gateway

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from proxion_messenger_core import webid_verify as wv

HOSTILE = "https://slow.attacker.example/profile/card#me"
LEGIT = "https://pod.friend.example/alice/profile/card#me"
DEADLINE = 10.0


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    for k in ("PROXION_CSS_URL", "PROXION_CSS_EMAIL", "PROXION_CSS_PASSWORD"):
        monkeypatch.setenv(k, "")
    wv._cache.clear()
    wv._rate_windows.clear()
    wv._inflight.clear()
    yield
    wv._cache.clear()
    wv._rate_windows.clear()
    wv._inflight.clear()


class _SlowPods:
    """Fake pod fetches: HOSTILE blocks until released, others answer a key."""

    def __init__(self, keys=None):
        self.keys = dict(keys or {})
        self.started = threading.Event()
        self.release = threading.Event()
        self.calls = []

    def discovery(self, pod_url, timeout=5.0):
        self.calls.append(pod_url)
        for webid, pub in self.keys.items():
            if webid.startswith(pod_url):
                return pub
        self.started.set()
        # Bounded so a regression fails the test instead of hanging it.
        self.release.wait(DEADLINE)
        return None

    def card(self, webid, timeout=5.0):
        return None

    def install(self, monkeypatch):
        monkeypatch.setattr(wv, "_fetch_proxion_discovery", self.discovery)
        monkeypatch.setattr(wv, "_fetch_profile_card", self.card)


def _pub_hex(key):
    return key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()


def _fanout(gw, from_webid, key=None):
    from proxion_messenger_core.relay import sign_relay_message
    key = key or Ed25519PrivateKey.generate()
    to = gw._own_gateway_did()
    mid = str(uuid.uuid4())
    content = json.dumps({"message_id": "m-" + mid, "to_device_id": "dev-1",
                          "payload": {"ciphertext": "AAAA"}})
    ts = datetime.now(timezone.utc).isoformat()
    nonce = secrets.token_hex(8)
    sig = sign_relay_message(key, from_webid, to, mid, content, ts, nonce,
                             message_scope="dm-fanout")
    return {"content_type": "dm_fanout", "from_webid": from_webid, "to_webid": to,
            "message_id": mid, "content": content, "timestamp": ts,
            "relay_nonce": nonce, "signature": sig}


@pytest.fixture
def live(tmp_path):
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    ws_port, http_port = free_port(), free_port()
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                        public_url=f"ws://127.0.0.1:{ws_port}", db_path=str(tmp_path / "gw.db"))
    g = ProxionGateway(AgentState.generate(), {}, {}, cfg, ReadState())
    start_gateway(g, ws_port, http_port)
    g._test_http_port = http_port
    return g


def _request(gw, method, path, body=None, timeout=DEADLINE):
    c = http.client.HTTPConnection("127.0.0.1", gw._test_http_port, timeout=timeout)
    try:
        c.request(method, path, body=body, headers={"Content-Type": "application/json"})
        r = c.getresponse()
        return r.status, r.read()
    finally:
        c.close()


def test_hostile_https_fanout_sender_does_not_stall_other_requests(live, monkeypatch):
    pods = _SlowPods()
    pods.install(monkeypatch)
    body = json.dumps(_fanout(live, HOSTILE)).encode()
    with ThreadPoolExecutor(2) as ex:
        hostile = ex.submit(_request, live, "POST", "/relay", body)
        try:
            assert pods.started.wait(DEADLINE), "the WebID lookup never started"
            t0 = time.monotonic()
            status, _ = _request(live, "GET", "/health", timeout=2.0)
            elapsed = time.monotonic() - t0
            assert status == 200
            assert elapsed < 1.0, f"/health took {elapsed:.2f}s while a WebID lookup ran"
        finally:
            pods.release.set()
        status, resp = hostile.result(timeout=DEADLINE)
    assert status == 400 and b"invalid signature" in resp


def test_legit_https_fanout_sender_still_verifies(live, monkeypatch):
    key = Ed25519PrivateKey.generate()
    pods = _SlowPods({LEGIT: _pub_hex(key)})
    pods.install(monkeypatch)
    # Past the signature check the envelope is accepted (200) or, with no
    # device registered for it here, refused by the fanout queue (503).
    status, resp = _request(live, "POST", "/relay", json.dumps(_fanout(live, LEGIT, key)).encode())
    assert b"invalid signature" not in resp, (status, resp)
    assert status in (200, 503), (status, resp)
    # A second relay from the same sender is answered from the cache.
    n = len(pods.calls)
    status, resp = _request(live, "POST", "/relay", json.dumps(_fanout(live, LEGIT, key)).encode())
    assert b"invalid signature" not in resp, (status, resp)
    assert len(pods.calls) == n
    # A relay signed by another key under the same WebID is refused.
    status, resp = _request(live, "POST", "/relay", json.dumps(_fanout(live, LEGIT)).encode())
    assert status == 400 and b"invalid signature" in resp


async def _max_gap_until(predicate, timeout=DEADLINE):
    """Longest event-loop stall seen while waiting (by deadline) for predicate."""
    gap, last = 0.0, time.perf_counter()
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("condition not reached before the deadline")
        await asyncio.sleep(0.01)
        now = time.perf_counter()
        gap, last = max(gap, now - last), now
    return gap


@pytest.mark.asyncio
async def test_mailbox_drain_https_lookup_runs_off_loop(tmp_path, monkeypatch):
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    from proxion_messenger_core.persist import AgentState
    monkeypatch.setenv("PROXION_RELAY_NODE", "1")
    pods = _SlowPods()
    pods.install(monkeypatch)
    gw = ProxionGateway(AgentState.generate(), {}, {},
                        GatewayConfig(host="127.0.0.1", db_path=str(tmp_path / "m.db")))
    ts = datetime.now(timezone.utc).isoformat()
    task = asyncio.ensure_future(gw._handle_mailbox_drain(HOSTILE, "AAAA", ts, "n1",
                                                          peer_ip="203.0.113.7"))
    try:
        gap = await _max_gap_until(pods.started.is_set)
    finally:
        pods.release.set()
    status, _ = await asyncio.wait_for(task, DEADLINE)
    assert status.startswith("401")
    assert gap < 0.5, f"event loop stalled {gap:.2f}s during a mailbox WebID lookup"


@pytest.mark.asyncio
async def test_lookup_concurrency_is_capped(monkeypatch):
    pods = _SlowPods()
    pods.install(monkeypatch)
    cap = wv._MAX_CONCURRENT_LOOKUPS
    tasks = [asyncio.ensure_future(wv.async_get_webid_pub_hex(
        f"https://slow{i}.attacker.example/profile/card#me")) for i in range(cap)]
    try:
        await _max_gap_until(lambda: len(pods.calls) >= cap)
        before = len(pods.calls)
        extra = await asyncio.wait_for(
            wv.async_get_webid_pub_hex("https://one-more.attacker.example/profile/card#me"), 1.0)
        assert extra is None
        assert len(pods.calls) == before, "a lookup past the cap still reached the network"
    finally:
        pods.release.set()
    await asyncio.wait_for(asyncio.gather(*tasks), DEADLINE)
    assert not wv._inflight


@pytest.mark.asyncio
async def test_same_webid_lookups_share_one_fetch(monkeypatch):
    pods = _SlowPods()
    pods.install(monkeypatch)
    tasks = [asyncio.ensure_future(wv.async_get_webid_pub_hex(HOSTILE)) for _ in range(5)]
    try:
        await _max_gap_until(pods.started.is_set)
    finally:
        pods.release.set()
    await asyncio.wait_for(asyncio.gather(*tasks), DEADLINE)
    assert len(pods.calls) == 1


@pytest.mark.asyncio
async def test_async_lookup_applies_per_ip_limit(monkeypatch):
    pods = _SlowPods({f"https://p{i}.example/x/profile/card#me": "ab" * 32
                      for i in range(wv._RATE_LIMIT_MAX + 2)})
    pods.install(monkeypatch)
    ip = "198.51.100.4"
    for i in range(wv._RATE_LIMIT_MAX):
        assert await wv.async_get_webid_pub_hex(f"https://p{i}.example/x/profile/card#me", peer_ip=ip)
    n = len(pods.calls)
    over = f"https://p{wv._RATE_LIMIT_MAX}.example/x/profile/card#me"
    assert await wv.async_get_webid_pub_hex(over, peer_ip=ip) is None
    assert len(pods.calls) == n
    # Another address is not held to the first one's budget.
    assert await wv.async_get_webid_pub_hex(over, peer_ip="198.51.100.5")


def test_cache_is_bounded_and_failures_expire(monkeypatch):
    monkeypatch.setattr(wv, "_CACHE_MAX", 8)
    monkeypatch.setattr(wv, "_fetch_proxion_discovery", lambda *a, **k: None)
    monkeypatch.setattr(wv, "_fetch_profile_card", lambda *a, **k: None)
    t0 = 1_000_000.0
    for i in range(50):
        wv.get_webid_pub_hex(f"https://h{i}.example/profile/card#me", _now=t0)
    assert len(wv._cache) <= 8
    calls = []
    monkeypatch.setattr(wv, "_fetch_proxion_discovery", lambda *a, **k: calls.append(1) or None)
    webid = "https://h49.example/profile/card#me"
    wv.get_webid_pub_hex(webid, _now=t0 + 1)
    assert calls == []  # a fresh failure is cached
    wv.get_webid_pub_hex(webid, _now=t0 + wv._NEGATIVE_TTL_SECONDS + 1)
    assert calls == [1]  # and retried once it expires


def test_rate_window_table_is_bounded(monkeypatch):
    monkeypatch.setattr(wv, "_RATE_WINDOWS_MAX", 16)
    for i in range(100):
        wv._check_webid_rate_limit(f"10.0.{i // 256}.{i % 256}", 1.0)
    assert len(wv._rate_windows) <= 16
