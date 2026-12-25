"""Two-phase gateway start: run_gateway.py stays locked until the vault opens.

The launcher itself is under test, so these run run_gateway.py in a
subprocess on a temp data dir with blank pod settings. Unit tests for the
command parser, backoff and stdin channel follow.
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import pytest

from gwharness import free_port
from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core.data_seal import is_sealed_file, localstore_wrap_key, sqlcipher_key
from proxion_messenger_core.lifecycle import port_is_free, watch_stdin_commands
from proxion_messenger_core.logging_config import read_sealed_log
from proxion_messenger_core import vault_unlock as vu

REPO = Path(__file__).resolve().parents[2]
SRC = REPO / "proxion-messenger-core" / "src"
PASSPHRASE = "correct horse battery staple"


def b64u(data: bytes | str) -> str:
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _sqlcipher_or_skip():
    from proxion_messenger_core._store import _sqlcipher
    if not _sqlcipher.available():
        pytest.skip("sqlcipher3 driver not installed")


class Gateway:
    """run_gateway.py with its stdin on a pipe and stdout collected by line."""

    def __init__(self, data_dir: Path, *, require_vault: bool = False, extra_args=(),
                 pass_fds=(), stdin=subprocess.PIPE, env_extra=None):
        self.data_dir = data_dir
        self.http_port = free_port()
        self.ws_port = free_port()
        env = dict(
            os.environ,
            PROXION_DATA_DIR=str(data_dir),
            PROXION_HOST="127.0.0.1",
            PROXION_HTTP_PORT=str(self.http_port),
            PROXION_WS_PORT=str(self.ws_port),
            PROXION_PUBLIC_URL=f"http://127.0.0.1:{self.http_port}",  # skips UPnP
            PROXION_AUTO_TLS="0",
            PROXION_REQUIRE_AUTH="0",
            PROXION_CSS_URL="", PROXION_CSS_EMAIL="", PROXION_CSS_PASSWORD="",
            PROXION_ADMIN_API_TOKEN="", PROXION_API_TOKEN="",
            PROXION_SSL_CERT="", PROXION_SSL_KEY="",
            PYTHONPATH=str(SRC),
        )
        env.pop("PROXION_REQUIRE_VAULT", None)
        env.pop("PROXION_SHUTDOWN_ON_STDIN_EOF", None)
        if require_vault:
            env["PROXION_REQUIRE_VAULT"] = "1"
        env.update(env_extra or {})
        self.lines: list[str] = []
        self._done = False
        self._cv = threading.Condition()
        self.proc = subprocess.Popen(
            [sys.executable, str(REPO / "run_gateway.py"), *extra_args],
            cwd=str(REPO), env=env, stdin=stdin,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace", pass_fds=tuple(pass_fds),
        )
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        for line in self.proc.stdout:
            with self._cv:
                self.lines.append(line.rstrip("\n"))
                self._cv.notify_all()
        with self._cv:
            self._done = True
            self._cv.notify_all()

    def wait_line(self, text: str, timeout: float = 60.0, start: int = 0) -> int:
        """Index of the first line from *start* equal to (or starting with) *text*."""
        deadline = time.monotonic() + timeout
        with self._cv:
            while True:
                for i in range(start, len(self.lines)):
                    if self.lines[i] == text or self.lines[i].startswith(text + " ") or \
                            (text.endswith(":") and self.lines[i].startswith(text)):
                        return i
                left = deadline - time.monotonic()
                if left <= 0 or self._done:
                    raise AssertionError(f"no {text!r} line; output:\n" + "\n".join(self.lines))
                self._cv.wait(min(left, 0.2))

    def send(self, line: str) -> None:
        self.proc.stdin.write(line + "\n")
        self.proc.stdin.flush()

    def address(self) -> str:
        i = self.wait_line("  Address :")
        return self.lines[i].split("Address :", 1)[1].strip()

    def stop(self, timeout: float = 20.0) -> int:
        if self.proc.poll() is None:
            try:
                self.send("shutdown")
            except (BrokenPipeError, OSError, ValueError):
                self.proc.terminate()
            try:
                self.proc.wait(timeout)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(5)
        return self.proc.returncode


@pytest.fixture
def gateways():
    started: list[Gateway] = []

    def _start(*args, **kwargs) -> Gateway:
        g = Gateway(*args, **kwargs)
        started.append(g)
        return g

    yield _start
    for g in started:
        if g.proc.poll() is None:
            g.proc.kill()
            g.proc.wait(5)


def _make_vault(data_dir: Path, spec) -> bytearray:
    data_dir.mkdir(parents=True, exist_ok=True)
    _vault, dek = gv.create_vault(vu.vault_path(data_dir), spec)
    return dek


def _wait_port(port: int, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not port_is_free("127.0.0.1", port):
            return
        time.sleep(0.1)
    raise AssertionError(f"port {port} never bound")


# ── subprocess: the launcher ───────────────────────────────────────────────


def test_locked_gateway_touches_nothing_then_unlocks(gateways, tmp_path):
    _sqlcipher_or_skip()
    data = tmp_path / "gw"
    dek = _make_vault(data, gv.passphrase_slot(PASSPHRASE))
    g = gateways(data)
    g.wait_line(vu.LOCKED_LINE)
    time.sleep(0.5)
    # Locked: no port, no database, no log file. Only the vault is there.
    assert port_is_free("127.0.0.1", g.http_port)
    assert port_is_free("127.0.0.1", g.ws_port)
    assert sorted(p.name for p in data.iterdir()) == [gv.VAULT_FILE]

    # A wrong secret fails without detail, and the next attempt waits.
    g.send("unlock-passphrase " + b64u("not the passphrase"))
    i = g.wait_line(vu.UNLOCK_FAILED_LINE)
    t_failed = time.monotonic()
    assert sorted(p.name for p in data.iterdir()) == [gv.VAULT_FILE]
    g.send("unlock-passphrase " + b64u(PASSPHRASE))
    g.wait_line("PROXION_GATEWAY_READY", start=i)
    assert time.monotonic() - t_failed >= 0.9, "second attempt was not delayed"
    assert not port_is_free("127.0.0.1", g.http_port)

    with open(data / "proxion.db", "rb") as fh:
        assert fh.read(16) != b"SQLite format 3\x00"
    assert is_sealed_file(data / "identity.key")
    assert is_sealed_file(data / "store.key")
    assert not (data / "logs" / "proxion.log").exists()
    assert g.stop() == 0

    # The records logged while locked reached the sealed log.
    records = read_sealed_log(data / "logs" / "proxion.log.sealed", dek)
    assert any("waiting for the vault secret" in r for r in records)
    assert all("not the passphrase" not in r and PASSPHRASE not in r for r in records)


def test_messages_persist_across_unlocked_restarts(gateways, tmp_path):
    _sqlcipher_or_skip()
    from proxion_messenger_core.local_store import LocalStore

    data = tmp_path / "gw"
    g = gateways(data, require_vault=True)
    g.wait_line(vu.LOCKED_INIT_LINE)
    g.send("init-passphrase " + b64u(PASSPHRASE))
    g.wait_line("PROXION_GATEWAY_READY")
    first_did = g.address().split("@", 1)[0]
    assert g.stop() == 0

    dek = gv.open_vault(vu.vault_path(data), passphrase=PASSPHRASE)
    store = LocalStore(str(data / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                       db_key=sqlcipher_key(dek))
    store.save_room("room-d6", "D6", "code-d6", "", "full", "")
    ts = datetime.now(timezone.utc).isoformat()
    for n in range(3):
        store.save_message(f"m-{n}", "room-d6", "local_room", "did:key:zA", "A", f"msg {n}", ts)
    store.close()

    for _ in range(2):  # twice: the second start reads what the first one kept
        g = gateways(data)
        g.wait_line(vu.LOCKED_LINE)
        g.send("unlock-passphrase " + b64u(PASSPHRASE))
        g.wait_line("PROXION_GATEWAY_READY")
        assert g.address().split("@", 1)[0] == first_did
        url = f"http://127.0.0.1:{g.http_port}/room-history/room-d6?code=code-d6"
        with urllib.request.urlopen(url, timeout=10) as resp:
            body = json.loads(resp.read())
        assert [m["content"] for m in body["messages"]] == ["msg 0", "msg 1", "msg 2"]
        assert g.stop() == 0
    with open(data / "proxion.db", "rb") as fh:
        assert fh.read(16) != b"SQLite format 3\x00"


def test_init_kek_then_unlock_kek(gateways, tmp_path):
    _sqlcipher_or_skip()
    data = tmp_path / "fresh"  # does not exist yet
    kek = os.urandom(32)
    g = gateways(data, require_vault=True)
    g.wait_line(vu.LOCKED_INIT_LINE)
    assert not data.exists()
    # unlock-* before a vault exists, and a short key, both just fail.
    g.send("unlock-kek " + b64u(kek))
    i = g.wait_line(vu.UNLOCK_FAILED_LINE)
    g.send("init-kek " + b64u(kek))
    g.wait_line("PROXION_GATEWAY_READY", start=i)
    assert g.stop() == 0
    vault = gv.read_vault(vu.vault_path(data))
    assert [s.kind for s in vault.slots] == [gv.KIND_DEVICE2]

    g = gateways(data)
    g.wait_line(vu.LOCKED_LINE)
    g.send("unlock-passphrase " + b64u("a kek vault has no passphrase"))
    i = g.wait_line(vu.UNLOCK_FAILED_LINE)
    g.send("unlock-kek " + b64u(kek))
    g.wait_line("PROXION_GATEWAY_READY", start=i)
    assert g.stop() == 0


def _announced_vault_id(g: Gateway) -> str:
    """The vault id on the gateway's ``LOCKED init <id>`` line."""
    line = g.lines[g.wait_line(vu.LOCKED_INIT_LINE)]
    parts = line.split()
    assert parts[:2] == ["PROXION_GATEWAY_LOCKED", "init"] and len(parts) == 3, line
    assert len(base64.urlsafe_b64decode(parts[2] + "==")) == 16
    return parts[2]


def test_init_kek_uses_the_announced_vault_id(gateways, tmp_path):
    """The desktop flow: derive the device2 KEK from the announced id, init, restart, unlock."""
    _sqlcipher_or_skip()
    data = tmp_path / "desk"
    app_kek, device_secret = os.urandom(32), os.urandom(32)
    g = gateways(data, require_vault=True)
    vid = _announced_vault_id(g)
    # A failed init does not change the id the gateway will use.
    g.send("init-kek " + b64u(b"short"))
    i = g.wait_line(vu.UNLOCK_FAILED_LINE)
    kek = gv.derive_device2_kek(app_kek, device_secret, vid)
    g.send("init-kek " + b64u(bytes(kek)))
    g.wait_line("PROXION_GATEWAY_READY", start=i)
    assert g.stop() == 0
    vault = gv.read_vault(vu.vault_path(data))
    assert vault.vault_id == vid
    assert gv.open_vault(vu.vault_path(data), kek=kek, kind=gv.KIND_DEVICE2) is not None

    g = gateways(data, require_vault=True)
    g.wait_line(vu.LOCKED_LINE)
    assert not any(line.startswith(vu.LOCKED_INIT_LINE) for line in g.lines)
    again = gv.derive_device2_kek(app_kek, device_secret, gv.read_vault(vu.vault_path(data)).vault_id)
    g.send("unlock-kek " + b64u(bytes(again)))
    g.wait_line("PROXION_GATEWAY_READY")
    assert g.stop() == 0


def test_migration_uses_the_announced_vault_id(gateways, tmp_path):
    _sqlcipher_or_skip()
    data = tmp_path / "old"
    data.mkdir()
    (data / "identity.key").write_bytes(os.urandom(32))
    app_kek, device_secret = os.urandom(32), os.urandom(32)
    g = gateways(data, require_vault=True, env_extra={"PROXION_SKIP_LEGACY_MIGRATION": "1"})
    vid = _announced_vault_id(g)
    kek = gv.derive_device2_kek(app_kek, device_secret, vid)
    g.send("init-kek " + b64u(bytes(kek)))
    g.wait_line("PROXION_MIGRATED")
    g.wait_line("PROXION_GATEWAY_READY")
    assert g.stop() == 0
    assert gv.read_vault(vu.vault_path(data)).vault_id == vid
    assert is_sealed_file(data / "identity.key")


def _pod_attempts(data: Path, passphrase: str) -> list[str]:
    dek = gv.open_vault(vu.vault_path(data), passphrase=passphrase)
    return read_sealed_log(data / "logs" / "proxion.log.sealed", dek)


@pytest.mark.parametrize("send_pw", [True, False])
def test_pod_password_comes_from_stdin(gateways, tmp_path, send_pw):
    """``pod-password`` sets the pod password the gateway uses; it is no unlock attempt."""
    _sqlcipher_or_skip()
    data = tmp_path / "pod"
    secret_pw = "pod pässword " + os.urandom(6).hex()
    dead = free_port()  # nothing listens: the login fails fast
    g = gateways(data, require_vault=True, env_extra={
        "PROXION_CSS_URL": f"http://127.0.0.1:{dead}",
        "PROXION_CSS_EMAIL": "owner@example.invalid",
        "PROXION_CSS_PASSWORD": "",
    })
    g.wait_line(vu.LOCKED_INIT_LINE)
    if send_pw:
        g.send("pod-password " + b64u(secret_pw))
        g.send("pod-password !!!")  # malformed: ignored, not a failed attempt
    g.send("init-passphrase " + b64u(PASSPHRASE))
    g.wait_line("PROXION_GATEWAY_READY")
    time.sleep(1.0)
    assert g.stop() == 0
    assert vu.UNLOCK_FAILED_LINE not in g.lines
    records = _pod_attempts(data, PASSPHRASE)
    tried = any("Connecting to Solid Pod at" in r for r in records)
    assert tried is send_pw
    assert all(secret_pw not in r for r in records)
    assert all(secret_pw not in line and b64u(secret_pw) not in line for line in g.lines)


def test_require_vault_converts_plaintext_data_dir(gateways, tmp_path):
    _sqlcipher_or_skip()
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from proxion_messenger_core.didkey import pub_key_to_did

    data = tmp_path / "old"
    data.mkdir()
    raw = os.urandom(32)
    (data / "identity.key").write_bytes(raw)
    did = pub_key_to_did(Ed25519PrivateKey.from_private_bytes(raw).public_key().public_bytes(
        Encoding.Raw, PublicFormat.Raw))
    g = gateways(data, require_vault=True)
    g.wait_line(vu.LOCKED_INIT_LINE)
    assert "unencrypted data from an earlier version" in "\n".join(g.lines)
    g.send("init-passphrase " + b64u(PASSPHRASE))
    g.wait_line("PROXION_MIGRATED")
    g.wait_line("PROXION_GATEWAY_READY")
    assert g.address().split("@", 1)[0] == did
    assert g.stop() == 0
    assert is_sealed_file(data / "identity.key")


def test_vault_with_stray_plaintext_keys_is_refused(gateways, tmp_path):
    data = tmp_path / "gw"
    _make_vault(data, gv.passphrase_slot(PASSPHRASE))
    (data / "identity.key").write_bytes(os.urandom(32))
    g = gateways(data)
    g.wait_line(vu.LOCKED_LINE)
    g.send("unlock-passphrase " + b64u(PASSPHRASE))
    assert g.proc.wait(60) == 2
    g.wait_line("PROXION_GATEWAY_ERROR needs_migration")
    assert (data / "identity.key").stat().st_size == 32  # not adopted, not touched


@pytest.mark.skipif(sys.platform == "win32", reason="pass_fds is POSIX only")
def test_unlock_fd(gateways, tmp_path):
    _sqlcipher_or_skip()
    data = tmp_path / "gw"
    _make_vault(data, gv.passphrase_slot(PASSPHRASE))
    r, w = os.pipe()
    try:
        g = gateways(data, extra_args=("--unlock-fd", str(r)), pass_fds=(r,))
    finally:
        os.close(r)
    os.write(w, ("unlock-passphrase " + b64u(PASSPHRASE) + "\n").encode())
    os.close(w)
    g.wait_line("PROXION_GATEWAY_READY")
    assert vu.UNLOCK_FAILED_LINE not in g.lines
    assert g.stop() == 0


def test_stdin_eof_before_unlock_exits_cleanly(gateways, tmp_path):
    data = tmp_path / "gw"
    _make_vault(data, gv.passphrase_slot(PASSPHRASE))
    g = gateways(data)
    g.wait_line(vu.LOCKED_LINE)
    g.proc.stdin.close()
    assert g.proc.wait(30) == 0
    assert sorted(p.name for p in data.iterdir()) == [gv.VAULT_FILE]


def test_shutdown_before_unlock_exits_cleanly(gateways, tmp_path):
    data = tmp_path / "gw"
    _make_vault(data, gv.passphrase_slot(PASSPHRASE))
    g = gateways(data)
    g.wait_line(vu.LOCKED_LINE)
    g.send("shutdown")
    assert g.proc.wait(30) == 0
    assert sorted(p.name for p in data.iterdir()) == [gv.VAULT_FILE]


def test_unvaulted_start_is_unchanged(gateways, tmp_path):
    data = tmp_path / "plain"
    g = gateways(data, stdin=subprocess.DEVNULL)
    g.wait_line("PROXION_GATEWAY_READY")
    _wait_port(g.http_port)
    assert vu.LOCKED_LINE not in "\n".join(g.lines)
    assert not vu.vault_path(data).exists()
    assert (data / "identity.key").stat().st_size == 32  # raw, as before
    assert (data / "logs" / "proxion.log").exists()
    g.proc.terminate()
    g.proc.wait(20)


# ── units ──────────────────────────────────────────────────────────────────


def test_backoff_doubles_and_caps():
    assert [vu.backoff_delay(n) for n in range(0, 9)] == [0, 1, 2, 4, 8, 16, 32, 60, 60]
    assert vu.backoff_delay(10_000) == 60


@pytest.mark.parametrize("line", [
    "", "unlock-kek", "unlock-kek !!!", "unlock-kek " + b64u(b"short"),
    "unlock-passphrase " + b64u(b"\xff\xfe"), "unlock-passphrase " + b64u(b""),
    "unlock-passphrase " + b64u(b"x" * 4097), "open-sesame " + b64u(b"x"),
    "unlock-kek " + b64u(os.urandom(32)) + " extra",
])
def test_parse_command_rejects(line):
    assert vu.parse_command(line) is None


def test_parse_command_accepts():
    kek = os.urandom(32)
    cmd = vu.parse_command("unlock-kek " + b64u(kek))
    assert cmd.verb == "unlock-kek" and bytes(cmd.secret) == kek and cmd.is_kek and not cmd.is_init
    assert repr(kek) not in repr(cmd) and repr(bytearray(kek)) not in repr(cmd)
    cmd.wipe()
    assert bytes(cmd.secret) == bytes(32)
    cmd = vu.parse_command("init-passphrase " + b64u("pässwörd"))
    assert cmd.is_init and not cmd.is_kek and bytes(cmd.secret).decode() == "pässwörd"


def test_passphrase_normalisation_matches_typed_form(tmp_path):
    import unicodedata
    decomposed = unicodedata.normalize("NFD", "café passphrase")
    _make_vault(tmp_path, gv.passphrase_slot("café passphrase"))
    cmd = vu.parse_command("unlock-passphrase " + b64u(decomposed))
    dek = vu.try_command(tmp_path, cmd)
    assert dek is not None and len(dek) == 32
    assert bytes(cmd.secret) == bytes(len(cmd.secret))  # wiped


def test_try_command_init_refuses_existing_or_plaintext(tmp_path):
    _make_vault(tmp_path / "a", gv.passphrase_slot(PASSPHRASE))
    assert vu.try_command(tmp_path / "a", vu.parse_command("init-passphrase " + b64u("x"))) is None
    (tmp_path / "b").mkdir()
    (tmp_path / "b" / "proxion.db").write_bytes(b"SQLite format 3\x00")
    assert vu.try_command(tmp_path / "b", vu.parse_command("init-kek " + b64u(os.urandom(32)))) is None
    assert not vu.vault_path(tmp_path / "b").exists()


def test_gate_backoff_sequence(tmp_path):
    _make_vault(tmp_path, gv.device2_slot(os.urandom(32)))
    slept: list[float] = []
    out: list[str] = []

    async def fake_sleep(s):
        slept.append(s)

    async def run():
        gate = vu.LockedGate(tmp_path, emit=out.append, sleep=fake_sleep)
        for _ in range(3):
            assert await gate.attempt_line("unlock-kek " + b64u(os.urandom(32))) is None
        assert await gate.attempt_line("garbage") is None
        return gate

    gate = asyncio.run(run())
    assert slept == [1, 2, 4, 8]
    assert out == [vu.UNLOCK_FAILED_LINE] * 4
    assert gate.failures == 4


def test_gate_from_stdin_serialises_attempts(tmp_path):
    kek = os.urandom(32)
    _make_vault(tmp_path, gv.device2_slot(kek))
    slept: list[float] = []

    async def fake_sleep(s):
        slept.append(s)

    async def run():
        ch = vu.StdinCommands(asyncio.get_running_loop())
        ch.start(io.StringIO("unlock-kek " + b64u(os.urandom(32)) + "\n"
                             "unlock-kek " + b64u(kek) + "\n"))
        gate = vu.LockedGate(tmp_path, emit=lambda _l: None, sleep=fake_sleep)
        return await asyncio.wait_for(gate.from_stdin(ch), 30)

    dek = asyncio.run(run())
    assert dek is not None and slept == [1]


def test_gate_takes_pod_password_without_an_attempt(tmp_path):
    kek = os.urandom(32)
    _make_vault(tmp_path, gv.device2_slot(kek))
    slept: list[float] = []
    out: list[str] = []

    async def fake_sleep(s):
        slept.append(s)

    async def run():
        ch = vu.StdinCommands(asyncio.get_running_loop())
        ch.start(io.StringIO("pod-password " + b64u("first") + "\n"
                             "pod-password " + b64u(b"\xff") + "\n"
                             "pod-password " + b64u("s\u00e9cond") + "\n"
                             "unlock-kek " + b64u(kek) + "\n"
                             "pod-password " + b64u("late") + "\n"))
        gate = vu.LockedGate(tmp_path, emit=out.append, sleep=fake_sleep)
        dek = await asyncio.wait_for(gate.from_stdin(ch), 30)
        await asyncio.sleep(0.2)  # the reader queues the late line
        gate.drain_queued(ch)
        return gate, dek

    gate, dek = asyncio.run(run())
    assert dek is not None
    assert slept == [] and out == [] and gate.failures == 0
    assert gate.pod_password == "late"


@pytest.mark.parametrize("line,want", [
    ("pod-password " + b64u("pw"), "pw"),
    ("pod-password " + b64u("p\u00e4ss w\u00f6rd"), "p\u00e4ss w\u00f6rd"),
    ("pod-password " + b64u(b"\xff"), None),
    ("pod-password " + b64u(b"x" * 4097), None),
    ("pod-password", None),
    ("pod-password a b", None),
    ("unlock-kek " + b64u(os.urandom(32)), None),
])
def test_parse_pod_password(line, want):
    assert vu.parse_pod_password(line) == want
    assert vu.parse_command(line) is None or not line.startswith("pod-password")


def test_announce_names_a_stable_vault_id(tmp_path):
    out: list[str] = []
    gate = vu.LockedGate(tmp_path / "none", emit=out.append)
    gate.announce()
    gate.announce()
    assert out[0] == out[1] == f"{vu.LOCKED_INIT_LINE} {b64u(gate.init_vault_id)}"
    assert len(gate.init_vault_id) == 16
    _make_vault(tmp_path / "some", gv.passphrase_slot(PASSPHRASE))
    out.clear()
    vu.LockedGate(tmp_path / "some", emit=out.append).announce()
    assert out == [vu.LOCKED_LINE]


def test_try_command_init_uses_given_vault_id(tmp_path):
    vid = os.urandom(16)
    kek = gv.derive_device2_kek(os.urandom(32), os.urandom(32), vid)
    dek = vu.try_command(tmp_path / "v", vu.parse_command("init-kek " + b64u(bytes(kek))), vault_id=vid)
    assert dek is not None
    assert gv.read_vault(vu.vault_path(tmp_path / "v")).vault_id == b64u(vid)
    assert gv.open_vault(vu.vault_path(tmp_path / "v"), kek=kek) == dek


def test_create_vault_validates_the_vault_id(tmp_path):
    vid = os.urandom(16)
    vault, _dek = gv.create_vault(tmp_path / "a.json", gv.passphrase_slot("pw"), vault_id=b64u(vid))
    assert vault.vault_id == b64u(vid)
    vault, _dek = gv.create_vault(tmp_path / "b.json", gv.passphrase_slot("pw"), vault_id=bytearray(vid))
    assert vault.vault_id == b64u(vid)
    for bad in (os.urandom(15), os.urandom(17), "short", b64u(os.urandom(15)), b64u(vid) + "=", 16):
        with pytest.raises(gv.VaultPolicyError):
            gv.create_vault(tmp_path / "c.json", gv.passphrase_slot("pw"), vault_id=bad)
    assert not (tmp_path / "c.json").exists()


def test_gate_from_tty_init_and_unlock(tmp_path):
    answers = iter(["pw one", "pw two", "pw one", "pw one"])

    async def no_sleep(_s):
        pass

    gate = vu.LockedGate(tmp_path / "t", emit=lambda _l: None, sleep=no_sleep,
                         getpass_fn=lambda _p: next(answers))
    dek = asyncio.run(gate.from_tty())  # mismatch first, then a match
    assert dek is not None
    assert gv.open_vault(vu.vault_path(tmp_path / "t"), passphrase="pw one") == dek

    def eof(_p):
        raise EOFError

    gate = vu.LockedGate(tmp_path / "t", emit=lambda _l: None, sleep=no_sleep, getpass_fn=eof)
    assert asyncio.run(gate.from_tty()) is None


def test_stdin_channel_phases():
    async def run():
        loop = asyncio.get_running_loop()
        ch = vu.StdinCommands(loop)
        ch._on_command("unlock-kek abc")
        ch._on_eof()
        await asyncio.sleep(0)
        items = [ch.queue.get_nowait(), ch.queue.get_nowait()]
        stops: list[str] = []
        ch.unlocked(lambda: stops.append("x"), eof_stops=False)
        # The EOF seen while locked is honoured once running.
        assert stops == ["x"]
        ch2 = vu.StdinCommands(loop)
        ch2.unlocked(lambda: stops.append("y"), eof_stops=False)
        ch2._on_eof()            # EOF does not stop without eof_stops
        ch2._on_command("unlock-kek ignored")
        ch2._on_shutdown()       # shutdown always does
        await asyncio.sleep(0)
        assert ch2.queue.empty()
        return items, stops

    items, stops = asyncio.run(run())
    assert items == [("cmd", "unlock-kek abc"), vu.StdinCommands.STOP]
    assert stops == ["x", "y"]


def test_watch_stdin_commands_routes_lines():
    got: list[str] = []
    ended: list[str] = []
    t = watch_stdin_commands(io.StringIO("  one \n\nshutdown\nnever\n"),
                             on_shutdown=lambda: ended.append("shutdown"),
                             on_command=got.append, on_eof=lambda: ended.append("eof"))
    t.join(5)
    assert got == ["one"] and ended == ["shutdown"]
    t = watch_stdin_commands(io.StringIO("two\n"), on_shutdown=lambda: ended.append("s2"),
                             on_command=got.append, on_eof=lambda: ended.append("eof2"))
    t.join(5)
    assert got == ["one", "two"] and ended == ["shutdown", "eof2"]


def test_memory_ring_replays_into_sealed_log(tmp_path):
    import logging
    from proxion_messenger_core.logging_config import (
        configure_locked_logging, configure_logging, replay_into_sealed,
    )
    root = logging.getLogger()
    saved = (root.handlers[:], root.level)
    try:
        ring = configure_locked_logging()
        logging.getLogger("t").warning("while locked %s", 42)
        assert not any(tmp_path.iterdir())
        dek = gv.new_dek()
        configure_logging(log_dir=str(tmp_path / "logs"), log_dek=dek)
        assert replay_into_sealed(ring) >= 1
        logging.getLogger("t").warning("after unlock")
        for h in root.handlers:
            h.flush()
        recs = read_sealed_log(tmp_path / "logs" / "proxion.log.sealed", dek)
        assert any("while locked 42" in r for r in recs)
        assert any("after unlock" in r for r in recs)
        assert not ring.records
    finally:
        for h in root.handlers:
            if h not in saved[0]:
                h.close()
        root.handlers[:] = saved[0]
        root.setLevel(saved[1])


def test_spool_hook_is_inert_without_a_vault(tmp_path):
    spool = vu.LockedDeliverySpool(tmp_path, host="127.0.0.1", port=0)

    async def run():
        await spool.start()
        await spool.stop()
        return await spool.drain(None, bytearray(32))

    assert asyncio.run(run()) == 0
    assert not spool.enabled
    assert not any(tmp_path.iterdir())
