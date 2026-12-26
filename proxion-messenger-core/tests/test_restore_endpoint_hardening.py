"""POST /restore: off-loop v1 import, fixed error codes, exact dry_run flag.

A v1 kit is opened with scrypt-protected PEMs, which takes long enough to
stall every connected client when it runs on the event loop. Error replies
carry a fixed code, never exception text. ``dry_run=1`` only counts as its own
query parameter.
"""
import http.client
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

pytest.importorskip("websockets")
from gwharness import free_port, start_gateway

from proxion_messenger_core.persist import AgentState

PASS = "pp-1234567890"
DEADLINE = 10.0


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for k in ("PROXION_CSS_URL", "PROXION_CSS_EMAIL", "PROXION_CSS_PASSWORD",
              "PROXION_ADMIN_API_TOKEN", "PROXION_API_TOKEN", "PROXION_SAFE_MODE",
              "PROXION_REQUIRE_RECOVERY_APPROVAL"):
        monkeypatch.setenv(k, "")


@pytest.fixture
def live(tmp_path):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.readstate import ReadState
    ws_port, http_port = free_port(), free_port()
    (tmp_path / "gw").mkdir()
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                        public_url=f"ws://127.0.0.1:{ws_port}",
                        db_path=str(tmp_path / "gw" / "proxion.db"))
    gw = ProxionGateway(AgentState.generate(), {}, {}, cfg, ReadState())
    start_gateway(gw, ws_port, http_port)
    gw._test_http_port = http_port
    return gw


def _request(gw, method, target, body=None, headers=None, timeout=DEADLINE):
    origin = f"http://127.0.0.1:{gw._test_http_port}"
    h = {"Content-Type": "application/json", "Origin": origin, **(headers or {})}
    c = http.client.HTTPConnection("127.0.0.1", gw._test_http_port, timeout=timeout)
    try:
        c.request(method, target, body=body, headers=h)
        r = c.getresponse()
        data = r.read()
        try:
            return r.status, json.loads(data)
        except ValueError:
            return r.status, data
    finally:
        c.close()


def _restore(gw, target="/restore", body=None, passphrase=PASS):
    return _request(gw, "POST", target, body=body,
                    headers={"x-proxion-passphrase": passphrase})


def _kit():
    agent = AgentState.generate()
    return agent, agent.export_backup(PASS.encode())


# ── item: the v1 import runs off the event loop ─────────────────────────────

def test_v1_restore_import_does_not_stall_other_requests(live, monkeypatch):
    agent, kit = _kit()
    started, release = threading.Event(), threading.Event()
    real = AgentState.import_backup.__func__

    def slow_import(cls, data, passphrase=None, recipient_privkey=None):
        started.set()
        release.wait(DEADLINE)  # bounded: a regression fails rather than hangs
        return real(cls, data, passphrase, recipient_privkey)

    monkeypatch.setattr(AgentState, "import_backup", classmethod(slow_import))
    with ThreadPoolExecutor(1) as ex:
        fut = ex.submit(_restore, live, "/restore?dry_run=1", kit)
        try:
            assert started.wait(DEADLINE), "the restore never reached import_backup"
            t0 = time.monotonic()
            status, _ = _request(live, "GET", "/health", timeout=2.0)
            elapsed = time.monotonic() - t0
            assert status == 200
            assert elapsed < 1.0, f"/health took {elapsed:.2f}s during a v1 restore"
        finally:
            release.set()
        status, resp = fut.result(timeout=DEADLINE)
    assert status == 200 and resp == {"dry_run": True, "valid": True}


# ── item: fixed error codes ─────────────────────────────────────────────────

def test_restore_errors_are_fixed_codes(live):
    status, resp = _restore(live, body=b"{not json")
    assert status == 400
    assert resp == {"error": "backup_unopenable"}, resp

    _agent, kit = _kit()
    status, resp = _restore(live, body=kit, passphrase="wrong-passphrase-123")
    assert status == 400
    assert resp == {"error": "backup_unopenable"}, resp

    status, resp = _restore(live, body=json.dumps({"@type": "ProxionBackup", "version": 7}).encode())
    assert status == 400
    assert resp == {"error": "backup_unopenable"}, resp


def test_restore_persist_failure_is_a_fixed_code(live, monkeypatch):
    import proxion_messenger_core.keyfiles as kf

    def boom(*_a, **_k):
        raise OSError("disk full at /home/someone/.local/share/proxion/identity.key")

    monkeypatch.setattr(kf, "persist_restored_keys", boom)
    before = live.agent.identity_pub_bytes
    _agent, kit = _kit()
    status, resp = _restore(live, body=kit)
    assert status == 500
    assert resp == {"error": "restore_failed"}, resp
    assert live.agent.identity_pub_bytes == before


# ── item: dry_run is parsed as a query parameter ────────────────────────────

def test_dry_run_only_as_its_own_parameter(live):
    before = live.agent.identity_pub_bytes
    _agent, kit = _kit()
    # Exact parameter, in any position: a dry run, nothing changes.
    for target in ("/restore?dry_run=1", "/restore?a=b&dry_run=1"):
        status, resp = _restore(live, target, kit)
        assert (status, resp) == (200, {"dry_run": True, "valid": True}), target
        assert live.agent.identity_pub_bytes == before
    # Lookalikes are not a dry run, so this one restores.
    agent, kit = _kit()
    status, resp = _restore(live, "/restore?nodry_run=1", kit)
    assert (status, resp) == (200, {"status": "ok"}), resp
    assert live.agent.identity_pub_bytes == agent.identity_pub_bytes


def test_dry_run_lookalike_value_is_not_a_dry_run(live):
    agent, kit = _kit()
    status, resp = _restore(live, "/restore?dry_run=10", kit)
    assert (status, resp) == (200, {"status": "ok"}), resp
    assert live.agent.identity_pub_bytes == agent.identity_pub_bytes


def test_import_dry_run_only_as_its_own_parameter(live):
    body = json.dumps({"messages": [], "relationships": []}).encode()
    status, resp = _request(live, "POST", "/import?dry_run=1", body=body)
    assert status == 200 and resp.get("dry_run") is True, resp
    status, resp = _request(live, "POST", "/import?xdry_run=1", body=body)
    assert not (isinstance(resp, dict) and resp.get("dry_run")), resp
