"""The desktop app's sidecar contract, checked against the real run_gateway.py.

desktop.rs starts the gateway with a fixed environment and the webview (served from
the Tauri asset origin, not the gateway) dials it at fixed loopback URLs. These
tests launch run_gateway.py with exactly the environment desktop.rs passes (only
ports, data dir and home swapped for temp ones) and check the webview can
actually talk to it.

desktop.rs starts the sidecar locked (PROXION_REQUIRE_VAULT=1), so SidecarProcess
plays the app's part of the unlock: on ``PROXION_GATEWAY_LOCKED init <id>`` it
derives a device2 KEK from an App Lock KEK and a device secret salted with that
id and sends ``init-kek``; on ``PROXION_GATEWAY_LOCKED`` it reads the id from
the vault file and sends ``unlock-kek`` (gateway_unlock.rs does the same).
"""
from __future__ import annotations

import asyncio
import os
import re
import socket
import subprocess
import sys
import threading
import time
import base64
import urllib.request
from pathlib import Path

import pytest

from proxion_messenger_core import gateway_vault as gv

websockets = pytest.importorskip("websockets")

REPO = Path(__file__).resolve().parents[2]
SRC = REPO / "proxion-messenger-core" / "src"
MAIN_RS = REPO / "tauri-app" / "src-tauri" / "src" / "desktop.rs"
MAIN_JS = REPO / "web" / "main.js"
TAURI_ORIGIN = "https://tauri.localhost"


def _run(coro):
    """Run *coro* on a private loop, leaving the thread's current loop alone
    (asyncio.run clears it, which breaks later tests that call get_event_loop)."""
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


from gwharness import free_port as _free_port


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def tauri_sidecar_env() -> dict:
    """The literal env.insert("KEY".into(), "VALUE".into()) pairs in desktop.rs."""
    src = MAIN_RS.read_text(encoding="utf-8")
    pairs = re.findall(r'env\.insert\(\s*"(\w+)"\.into\(\),\s*"([^"]*)"\.into\(\)\s*\)', src)
    assert pairs, "no sidecar env found in desktop.rs; regex likely stale"
    return dict(pairs)


class SidecarProcess:
    """run_gateway.py started the way the desktop app starts the sidecar."""

    def __init__(self, tmp: Path, *, http_port: int | None = None,
                 ws_port: int | None = None, extra_env: dict | None = None,
                 stdin=None, pod_password: str | None = None,
                 factors: tuple[bytes, bytes] | None = None):
        self.http_port = http_port or _free_port()
        self.ws_port = ws_port or _free_port()
        home = tmp / "home"
        home.mkdir(parents=True, exist_ok=True)
        env = dict(os.environ)
        env.update(tauri_sidecar_env())
        env.update(
            PROXION_HTTP_PORT=str(self.http_port),
            PROXION_WS_PORT=str(self.ws_port),
            PROXION_DATA_DIR=str(tmp / "data"),
            HOME=str(home), USERPROFILE=str(home),
            # Skip the UPnP probe; the WS URL the page would be told is unchanged.
            PROXION_PUBLIC_URL=f"ws://127.0.0.1:{self.ws_port}",
            PROXION_CSS_URL="", PROXION_CSS_EMAIL="", PROXION_CSS_PASSWORD="",
            PROXION_SSL_CERT="", PROXION_SSL_KEY="",
            PROXION_SKIP_LEGACY_MIGRATION="1",
            PROXION_WEB_DIR=str(REPO / "web"),
            PYTHONPATH=str(SRC),
            PYTHONIOENCODING="utf-8",
        )
        env.update(extra_env or {})
        self.data_dir = tmp / "data"
        # The two factors of the app's device2 KEK (App Lock KEK, keychain secret).
        self.app_lock_kek, self.device_secret = factors or (os.urandom(32), os.urandom(32))
        self.lines: list[str] = []
        self.proc = subprocess.Popen(
            [sys.executable, str(REPO / "run_gateway.py")],
            cwd=str(tmp), env=env,
            # Held open like the desktop app does; closing it means "app gone".
            stdin=stdin if stdin is not None else subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace",
        )
        if pod_password is not None and self.proc.stdin is not None:
            # As desktop.rs does right after spawn, before any unlock command.
            self._send("pod-password " + _b64u(pod_password.encode("utf-8")))
        threading.Thread(target=self._pump, daemon=True).start()

    def _send(self, line: str) -> None:
        try:
            self.proc.stdin.write(line + "\n")
            self.proc.stdin.flush()
        except (OSError, ValueError):
            pass  # the test closed stdin on purpose

    def _kek(self, vault_id: str) -> str:
        kek = gv.derive_device2_kek(self.app_lock_kek, self.device_secret, vault_id)
        return _b64u(bytes(kek))

    def _on_status(self, line: str) -> None:
        """The desktop app's reaction to a locked announcement."""
        parts = line.split()
        if self.proc.stdin is None or not parts or parts[0] != "PROXION_GATEWAY_LOCKED":
            return
        if parts[1:2] == ["init"] and len(parts) == 3:
            self._send("init-kek " + self._kek(parts[2]))
        elif len(parts) == 1:
            vault_id = gv.read_vault(self.data_dir / gv.VAULT_FILE).vault_id
            self._send("unlock-kek " + self._kek(vault_id))

    def _pump(self):
        for line in self.proc.stdout:
            self.lines.append(line)
            self._on_status(line.strip())

    def output(self) -> str:
        return "".join(self.lines)

    def wait_ready(self, timeout: float = 60.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if "PROXION_GATEWAY_READY" in self.output():
                return
            if self.proc.poll() is not None:
                raise RuntimeError("sidecar exited before READY:\n" + self.output())
            time.sleep(0.1)
        raise RuntimeError("sidecar never printed READY:\n" + self.output())

    def wait_exit(self, timeout: float) -> int | None:
        try:
            return self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            return None

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(10)
        if self.proc.stdin:
            try:
                self.proc.stdin.close()
            except OSError:
                pass


@pytest.fixture
def sidecars(tmp_path):
    started: list[SidecarProcess] = []

    def _start(name: str = "a", **kw) -> SidecarProcess:
        sc = SidecarProcess(tmp_path / name, **kw)
        started.append(sc)
        return sc

    yield _start
    for sc in started:
        sc.stop()


# ── U1: the webview and the sidecar agree on plain loopback ws/http ──────────

def test_webview_default_ws_url_matches_sidecar_env():
    env = tauri_sidecar_env()
    src = MAIN_JS.read_text(encoding="utf-8")
    m = re.search(r'\|\|\s*"(wss?)://127\.0\.0\.1:(\d+)"', src)
    assert m, "default gateway URL not found in web/main.js"
    scheme, port = m.group(1), m.group(2)
    assert port == env["PROXION_WS_PORT"]
    assert scheme == "ws"
    # The webview cannot accept the gateway's self-signed cert, so the sidecar
    # must not switch itself to TLS.
    assert env.get("PROXION_AUTO_TLS") == "0"
    assert env["PROXION_HOST"] == "127.0.0.1"


def test_tauri_csp_allows_loopback_http_and_ws():
    import json
    conf = json.loads((REPO / "tauri-app" / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
    csp = conf["app"]["security"]["csp"]
    connect = next(p.split()[1:] for p in csp.split(";") if p.split()[:1] == ["connect-src"])
    assert "ws://127.0.0.1:*" in connect
    assert "http://127.0.0.1:*" in connect


def test_webview_can_reach_sidecar_over_plain_ws_and_http(sidecars):
    sc = sidecars()
    sc.wait_ready()

    async def _handshake():
        async with websockets.connect(
            f"ws://127.0.0.1:{sc.ws_port}", origin=TAURI_ORIGIN, open_timeout=10,
        ) as ws:
            return ws.open if hasattr(ws, "open") else True

    assert _run(_handshake())
    req = urllib.request.Request(f"http://127.0.0.1:{sc.http_port}/health",
                                 headers={"Origin": TAURI_ORIGIN})
    with urllib.request.urlopen(req, timeout=10) as r:
        assert r.status == 200
        assert r.headers.get("Access-Control-Allow-Origin") == TAURI_ORIGIN


# ── the sidecar starts locked and the app unlocks it ──────────────────────────

def test_sidecar_env_requires_a_vault_and_keeps_the_pod_password_out():
    env = tauri_sidecar_env()
    assert env.get("PROXION_REQUIRE_VAULT") == "1"
    src = MAIN_RS.read_text(encoding="utf-8")
    body = src[:src.index("#[cfg(test)]")] if "#[cfg(test)]" in src else src
    assert '"PROXION_CSS_PASSWORD"' not in body
    assert "write_pod_password(" in body


def test_sidecar_is_vaulted_and_reopens_with_the_device2_kek(sidecars, tmp_path):
    sc = sidecars("v")
    sc.wait_ready()
    out = sc.output()
    assert "PROXION_GATEWAY_LOCKED init " in out
    assert "PROXION_UNLOCK_FAILED" not in out
    vault = gv.read_vault(sc.data_dir / gv.VAULT_FILE)
    assert [s.kind for s in vault.slots] == [gv.KIND_DEVICE2]
    assert vault.vault_id in out  # the id announced is the id used
    sc.proc.stdin.write("shutdown\n")
    sc.proc.stdin.flush()
    assert sc.wait_exit(30) == 0, sc.output()

    # Restart: same app factors, the vault exists, so this is an unlock.
    again = sidecars("v", factors=(sc.app_lock_kek, sc.device_secret))
    again.wait_ready()
    assert "PROXION_GATEWAY_LOCKED init" not in again.output()
    assert "PROXION_UNLOCK_FAILED" not in again.output()

    # Other factors (a different App Lock or keychain) do not open it.
    again.proc.stdin.write("shutdown\n")
    again.proc.stdin.flush()
    assert again.wait_exit(30) == 0
    wrong = sidecars("v")
    deadline = time.monotonic() + 60
    while "PROXION_UNLOCK_FAILED" not in wrong.output() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert "PROXION_UNLOCK_FAILED" in wrong.output()
    assert "PROXION_GATEWAY_READY" not in wrong.output()


# ── U4: a taken port fails loudly instead of "READY" then exit 0 ─────────────

def _hold_port(port: int) -> socket.socket:
    s = socket.socket()
    s.bind(("127.0.0.1", port))
    s.listen()
    return s


def _log_text(sc: SidecarProcess) -> str:
    """The sidecar's log. With a vault it is sealed, so open it as the app could."""
    logs = sc.data_dir / "logs"
    if not logs.exists():
        return ""
    vault_file = sc.data_dir / gv.VAULT_FILE
    if not vault_file.exists():
        return "".join(p.read_text(encoding="utf-8", errors="replace")
                       for p in logs.glob("*") if p.is_file())
    from proxion_messenger_core.logging_config import read_sealed_log
    vault_id = gv.read_vault(vault_file).vault_id
    kek = gv.derive_device2_kek(sc.app_lock_kek, sc.device_secret, vault_id)
    dek = gv.open_vault(vault_file, kek=kek)
    return "\n".join(read_sealed_log(logs / "proxion.log.sealed", dek))


@pytest.mark.parametrize("which", ["http", "ws"])
def test_busy_port_exits_nonzero_without_ready(sidecars, tmp_path, which):
    port = _free_port()
    holder = _hold_port(port)
    try:
        kw = {"http_port": port} if which == "http" else {"ws_port": port}
        sc = sidecars(which, extra_env={"PROXION_BIND_WAIT": "0.5"}, **kw)
        code = sc.wait_exit(60)
        out = sc.output()
        assert code is not None, "sidecar kept running with its port taken:\n" + out
        assert code != 0, out
        assert "PROXION_GATEWAY_READY" not in out
        assert f"PROXION_GATEWAY_ERROR port_in_use {port}" in out
        assert f"127.0.0.1:{port}" in _log_text(sc)
    finally:
        holder.close()


def test_bind_wait_rides_out_a_previous_gateway_shutting_down(sidecars):
    port = _free_port()
    holder = _hold_port(port)
    sc = sidecars(http_port=port, extra_env={"PROXION_BIND_WAIT": "20"})
    time.sleep(2.0)
    assert "PROXION_GATEWAY_READY" not in sc.output()
    holder.close()
    sc.wait_ready()
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=10) as r:
        assert r.status == 200


def test_ready_means_both_ports_accept(sidecars):
    sc = sidecars()
    sc.wait_ready()
    for port in (sc.http_port, sc.ws_port):
        with socket.create_connection(("127.0.0.1", port), timeout=2):
            pass


# ── U3: the sidecar never outlives the desktop app ───────────────────────────

def test_sidecar_env_asks_for_stdin_shutdown_and_bind_wait():
    env = tauri_sidecar_env()
    assert env.get("PROXION_SHUTDOWN_ON_STDIN_EOF") == "1"
    assert float(env.get("PROXION_BIND_WAIT", "0")) > 0


def test_app_exit_closing_stdin_stops_the_sidecar(sidecars, tmp_path):
    sc = sidecars()
    sc.wait_ready()
    sc.proc.stdin.close()      # what the OS does when the desktop app exits
    code = sc.wait_exit(30)
    assert code == 0, sc.output()
    assert "stdin" in _log_text(sc)


def test_shutdown_line_stops_the_sidecar(sidecars):
    sc = sidecars()
    sc.wait_ready()
    sc.proc.stdin.write("shutdown\n")
    sc.proc.stdin.flush()
    assert sc.wait_exit(30) == 0, sc.output()


def test_without_the_flag_a_closed_stdin_is_ignored(sidecars):
    # Running the gateway by hand (stdin at /dev/null, a service, nohup) must
    # not make it exit.
    sc = sidecars(extra_env={"PROXION_SHUTDOWN_ON_STDIN_EOF": "", "PROXION_REQUIRE_VAULT": ""},
                  stdin=subprocess.DEVNULL)
    sc.wait_ready()
    assert sc.wait_exit(3) is None


def test_desktop_shell_stops_the_gateway_on_every_exit_path():
    src = MAIN_RS.read_text(encoding="utf-8")
    body = src[:src.index("#[cfg(test)]")]
    assert "RunEvent::Exit" in body
    assert r'child.write(b"shutdown\n")' in body
    # The only hard kill is the timeout fallback inside shutdown_gateway.
    assert body.count("child.kill()") == 1
    fn = body[body.index("fn shutdown_gateway"):]
    assert "child.kill()" in fn[:fn.index("\n}\n")]
    for path in ("fn quit_app", '"quit" =>', "async fn stop_gateway"):
        seg = body[body.index(path):]
        assert "shutdown_gateway(" in seg[:400], path


# ── Direct runs keep every file in the data dir ───────────────────────────────

def test_direct_run_keeps_tls_and_stash_in_data_dir(sidecars, tmp_path):
    """A plain `python run_gateway.py` (auto-TLS on) writes its cert, key and
    invite stash under PROXION_DATA_DIR, not the shared ~/.proxion, and the
    banner advertises the https URL it actually serves."""
    sc = sidecars("direct", extra_env={"PROXION_AUTO_TLS": "1",
                                       "PROXION_PUBLIC_URL": "",
                                       "PROXION_HOST": "127.0.0.1"})
    sc.wait_ready()
    data = tmp_path / "direct" / "data"
    home = tmp_path / "direct" / "home"
    assert (data / "tls" / "cert.pem").is_file()
    assert (data / "tls" / "key.pem").is_file()
    assert (data / "stash").is_dir()
    assert not (home / ".proxion" / "tls").exists()
    assert not (home / ".proxion" / "stash").exists()
    deadline = time.monotonic() + 5
    while "Web UI" not in sc.output() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert f"Web UI  : https://127.0.0.1:{sc.http_port}" in sc.output()


def test_frozen_default_data_dir_is_not_the_pyinstaller_temp_dir(tmp_path):
    """A onefile executable unpacks into _MEIPASS, which is deleted on exit.
    The default data dir must survive that."""
    meipass = tmp_path / "_MEI12345"
    home = tmp_path / "home"
    meipass.mkdir()
    home.mkdir()
    # Stub dotenv: a developer's repo-root .env may set PROXION_DATA_DIR.
    code = (
        "import sys, types; sys.modules['dotenv'] = types.SimpleNamespace(load_dotenv=lambda *a, **k: None);"
        "sys.frozen = True; sys._MEIPASS = sys.argv[1];"
        "sys.path.insert(0, sys.argv[2]); import run_gateway;"
        "print(run_gateway._data_dir())"
    )
    env = {k: v for k, v in os.environ.items() if k != "PROXION_DATA_DIR"}
    env.update(HOME=str(home), USERPROFILE=str(home), PYTHONPATH=str(SRC))
    out = subprocess.run([sys.executable, "-c", code, str(meipass), str(REPO)],
                         env=env, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    data_dir = Path(out.stdout.strip().splitlines()[-1])
    assert meipass not in data_dir.parents and data_dir != meipass
    assert data_dir == home / ".proxion" / "data"


def test_mcp_client_connects_to_a_direct_run_gateway(sidecars, tmp_path):
    """The MCP server's GatewayClient reaches `python run_gateway.py` over
    wss:// by trusting the gateway's own self-signed cert, with verification on."""
    from proxion_messenger_core.gateway_client import GatewayClient
    from proxion_messenger_core.persist import AgentState
    sc = sidecars("mcp", extra_env={"PROXION_AUTO_TLS": "1",
                                    "PROXION_PUBLIC_URL": "",
                                    "PROXION_HOST": "127.0.0.1"})
    sc.wait_ready()
    cert = tmp_path / "mcp" / "data" / "tls" / "cert.pem"

    async def _go():
        c = GatewayClient(f"wss://127.0.0.1:{sc.ws_port}", AgentState.generate(),
                          display_name="Agent", cafile=str(cert))
        await c.connect()
        try:
            return await c.whoami()
        finally:
            await c.close()

    who = _run(_go())
    assert who["did"].startswith("did:key:")


def test_mcp_server_finds_the_gateway_cert(tmp_path, monkeypatch):
    from proxion_messenger_core import mcp_server
    monkeypatch.delenv("PROXION_GATEWAY_CAFILE", raising=False)
    monkeypatch.setenv("PROXION_DATA_DIR", str(tmp_path))
    assert mcp_server._gateway_cafile() is None
    (tmp_path / "tls").mkdir()
    (tmp_path / "tls" / "cert.pem").write_text("x")
    assert mcp_server._gateway_cafile() == str(tmp_path / "tls" / "cert.pem")
    monkeypatch.setenv("PROXION_GATEWAY_CAFILE", "/elsewhere.pem")
    assert mcp_server._gateway_cafile() == "/elsewhere.pem"


@pytest.mark.parametrize("var,value", [
    ("PROXION_HTTP_PORT", "abc"), ("PROXION_WS_PORT", "80800"),
    ("PROXION_MAX_CLIENTS", "lots"), ("PROXION_BIND_WAIT", "soon"),
])
def test_bad_numeric_env_is_a_clean_error(sidecars, var, value):
    sc = sidecars(extra_env={var: value})
    code = sc.wait_exit(60)
    out = sc.output()
    assert code not in (None, 0), out
    assert "Traceback" not in out, out
    assert var in out and value in out, out
    assert "PROXION_GATEWAY_READY" not in out


def test_every_numeric_env_read_is_checked_at_startup():
    """Each int()/float() of a PROXION_* env var in the gateway is covered by
    the startup check, so a typo never surfaces later as a traceback."""
    from proxion_messenger_core.lifecycle import NUMERIC_ENV
    names = set()
    for path in list(SRC.rglob("*.py")) + [REPO / "run_gateway.py"]:
        names |= set(re.findall(
            r"""(?:int|float)\([^()]*(?:environ\.get|getenv)\(\s*["'](PROXION_[A-Z0-9_]+)["']""",
            path.read_text(encoding="utf-8")))
    assert names, "regex found nothing; it is stale"
    assert names <= set(NUMERIC_ENV), sorted(names - set(NUMERIC_ENV))
