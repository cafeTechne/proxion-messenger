"""Converting an unvaulted data dir to the vaulted layout (vault_migrate).

The plaintext fixture is made the way a user's folder was: an unvaulted
gateway run through gwharness, with room messages sent over its WebSocket,
an owner device, an outbox item, a blocklist entry, a stash entry, pod
credentials, read state, a revocation, a log file, a partial download and
legacy ~/.proxion copies. Every test converts a fresh copy of it.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat

from gwharness import free_port, start_gateway
from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core import vault_migrate as vm
from proxion_messenger_core import vault_unlock as vu
from proxion_messenger_core._gateway_pod import POD_CREDS_LABEL
from proxion_messenger_core._store import _sqlcipher, _sqlite
from proxion_messenger_core.blocklist import Blocklist
from proxion_messenger_core.data_seal import DataSealer, is_sealed_file, localstore_wrap_key, sqlcipher_key
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.keyfiles import load_or_create_agent_keys
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.messaging import Message
from proxion_messenger_core.outbox import Outbox
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.revocation import RevocationList
from proxion_messenger_core.stash import SimpleStash
from proxion_messenger_core.stream_sink import NativeStreamSink

from test_two_phase_unlock import Gateway, b64u

MARK = "PLAINTEXT-MARKER-d8a1"
MARK_B = MARK.encode()
PASSPHRASE = "migrate me please"
KEK = bytes(range(32))
OWNER_DID = "did:key:z6MkOwner" + MARK.replace("-", "")
BLOCKED = "https://blocked.example/" + MARK
LEGACY_BLOCKED = "https://legacy.example/" + MARK
TID = "abcdef12-0000-4000-8000-00000000d8d8"

pytestmark = pytest.mark.skipif(not _sqlcipher.available(), reason="sqlcipher3 driver not installed")


class Crash(BaseException):
    """Stands in for the process dying: no cleanup handler catches it."""


def _raw(key) -> bytes:
    return key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())


def _did(identity) -> str:
    from cryptography.hazmat.primitives.serialization import PublicFormat
    return pub_key_to_did(identity.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))


def _scan(root: Path) -> list[str]:
    hits = []
    if not root.exists():
        return hits
    for p in root.rglob("*"):
        if p.is_file() and not p.is_symlink() and MARK_B in p.read_bytes():
            hits.append(p.relative_to(root).as_posix())
    return hits


def _hashes(root: Path, skip=()) -> dict:
    out = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_file() and not any(rel.startswith(s) for s in skip):
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


# ── the plaintext fixture ──────────────────────────────────────────────────


async def _drive_ws(url: str, agent) -> dict:
    from e2e.helpers import connect_and_register
    s = await connect_and_register(url, "Owner", agent)
    await s.send(cmd="chat_room_create", name="Room " + MARK, history_mode="all")
    room = await s.recv_type("room_created", timeout=10)
    ids = []
    for text in (f"{MARK} first", f"{MARK} second"):
        await s.send(cmd="send_room", room_id=room["room_id"], content=text)
        msg = await s.recv_type("message", timeout=10)
        assert msg["content"] == text
        ids.append(msg["message_id"])
    await s.ws.close()
    return {"room_id": room["room_id"], "code": room["code"], "message_ids": ids}


def _build_plaintext(data: Path, legacy: Path) -> dict:
    from proxion_messenger_core.logging_config import configure_logging

    data.mkdir(parents=True)
    identity, store_key = load_or_create_agent_keys(data)
    agent = AgentState(identity_key=identity, store_key=store_key)
    ws_port, http_port = free_port(), free_port()
    gw = ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=GatewayConfig(
        host="127.0.0.1", port=ws_port, http_port=http_port,
        public_url=f"ws://127.0.0.1:{ws_port}", db_path=str(data / "proxion.db")))
    h = start_gateway(gw, ws_port, http_port)
    try:
        info = asyncio.run(_drive_ws(f"ws://127.0.0.1:{ws_port}", agent))
    finally:
        h.stop()
    # The room-history endpoint takes the code as the gateway stores it.
    info["code_stored"] = gw._local_rooms[info["room_id"]]["code"]
    assert gw._store.add_owner_device(OWNER_DID, "pairing")
    gw.outbox.enqueue(Message(message_id="ob-1", cert_id="cert-1", from_pub_hex="00" * 32,
                              content=MARK, timestamp=1, signature="sig"), target_cert_id="c1")
    gw.blocklist.block(BLOCKED)
    gw.blocklist.block(BLOCKED + "-2")  # second save leaves blocklist.bak
    asyncio.run(gw.stash.put("invites/inv-1.json", MARK_B))
    gw._write_pod_creds(data / "pod_creds.json", json.dumps(
        {"css_url": "https://pod.example", "client_id": "cid", "client_secret": MARK}).encode())
    payload = (MARK_B * 4000)[:70_000]
    sink = NativeStreamSink(gw._stream_downloads_dir(), "big.bin", TID, len(payload) + 10)
    sink.write(0, payload)
    sink.suspend()
    gw._store.close()

    rs = ReadState()
    rs.mark_read("thread-" + MARK, "m1")
    rs.save(data / "readstate.json")
    rl = RevocationList()
    rl.revoke(MARK, datetime.now(timezone.utc), ttl_seconds=86400)
    rl.save(str(data / "revocation.json"))
    (data / "tmpq1w2e3.tmp").write_bytes(MARK_B)

    root = logging.getLogger()
    saved = (root.handlers[:], root.level)
    try:
        configure_logging(log_dir=str(data / "logs"))
        logging.getLogger("proxion.test").warning("log line %s", MARK)
    finally:
        for hd in root.handlers:
            if hd not in saved[0]:
                hd.close()
        root.handlers[:] = saved[0]
        root.setLevel(saved[1])
    (data / "logs" / "proxion.log.1").write_bytes(MARK_B + b" rotated\n")

    legacy.mkdir(parents=True)
    (legacy / "blocklist.json").write_text(json.dumps([LEGACY_BLOCKED]))
    (legacy / "stash" / "old").mkdir(parents=True)
    (legacy / "stash" / "old" / "x.bin").write_bytes(MARK_B + b" legacy stash")

    assert _scan(data), "fixture has no plaintext"
    assert (data / "logs" / "proxion.log").exists()
    info.update(identity=_raw(identity), did=_did(identity), wrap=agent.db_wrap_key())
    return info


_TEMPLATE: dict = {}


@pytest.fixture
def plain(tmp_path_factory, tmp_path):
    """A fresh copy of the plaintext fixture: (data dir, legacy root, info)."""
    if not _TEMPLATE:
        base = tmp_path_factory.mktemp("d8-template")
        orig = getattr(_sqlite.connect, "original", None)
        if orig is not None:  # PROXION_TEST_DB_KEY=1: the old layout is plain SQLite
            keyed, _sqlite.connect = _sqlite.connect, orig
        try:
            info = _build_plaintext(base / "data", base / "legacy")
        finally:
            if orig is not None:
                _sqlite.connect = keyed
        _TEMPLATE.update(base=base, info=info)
    base = _TEMPLATE["base"]
    data, legacy = tmp_path / "data", tmp_path / "legacy"
    shutil.copytree(base / "data", data, symlinks=True)
    shutil.copytree(base / "legacy", legacy, symlinks=True)
    return data, legacy, dict(_TEMPLATE["info"])


@pytest.fixture
def no_hook():
    yield
    vm._step_hook = None


def _quiet(_line):
    pass


# ── checks ─────────────────────────────────────────────────────────────────


def _assert_plaintext_intact(data: Path, before: dict, info: dict) -> None:
    """The old layout still opens: same identity, messages and owner device."""
    after = _hashes(data, skip=("proxion.db", vm.STAGE_DIR, vm.JOURNAL_FILE))
    assert after == {k: v for k, v in before.items() if not k.startswith("proxion.db")}
    assert not vu.vault_path(data).exists()
    ident, _ = load_or_create_agent_keys(data)
    assert _raw(ident) == info["identity"]
    store = _plain_store(data, info["wrap"])
    try:
        got = [m["content"] for m in store.get_messages_by_ids(info["message_ids"])]
        assert sorted(got) == sorted([f"{MARK} first", f"{MARK} second"])
        assert OWNER_DID in [d["did"] for d in store.list_owner_devices()]
    finally:
        store.close()


def _plain_store(data: Path, wrap: bytes):
    orig = getattr(_sqlite.connect, "original", None)
    if orig is None:
        return LocalStore(str(data / "proxion.db"), db_wrap_key=wrap)
    keyed, _sqlite.connect = _sqlite.connect, orig
    try:
        return _PinnedStore(LocalStore(str(data / "proxion.db"), db_wrap_key=wrap), orig, keyed)
    finally:
        _sqlite.connect = keyed


class _PinnedStore:
    """Runs every call with the unkeyed driver (PROXION_TEST_DB_KEY=1 runs)."""

    def __init__(self, store, orig, keyed):
        self._s, self._orig, self._keyed = store, orig, keyed

    def __getattr__(self, name):
        attr = getattr(self._s, name)
        if not callable(attr):
            return attr

        def call(*a, **kw):
            _sqlite.connect = self._orig
            try:
                return attr(*a, **kw)
            finally:
                _sqlite.connect = self._keyed
        return call


def _assert_vaulted(data: Path, legacy: Path, dek, info: dict) -> None:
    assert not (data / vm.JOURNAL_FILE).exists()
    assert not (data / vm.STAGE_DIR).exists()
    assert _scan(data) == [], "plaintext left under the data dir"
    assert _scan(legacy) == [], "plaintext left in the legacy folder"
    assert not (legacy / "blocklist.json").exists() and not (legacy / "stash").exists()
    for name in vm.DB_SIDECARS:
        assert not (data / name).exists(), name
    assert not (data / "logs" / "proxion.log").exists()
    assert not list((data / "downloads").glob(".*.part"))
    with open(data / "proxion.db", "rb") as fh:
        assert fh.read(16) != vm.SQLITE_MAGIC
    for rel in ("identity.key", "store.key", "pod_creds.json", "blocklist.json", "outbox/ob-1.json",
                "stash/invites/inv-1.json", "readstate.json", "revocation.json"):
        assert is_sealed_file(data / rel), rel

    ident, _store_key = load_or_create_agent_keys(data, vault_dek=dek)
    assert _raw(ident) == info["identity"]
    store = LocalStore(str(data / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                       db_key=sqlcipher_key(dek))
    try:
        got = [m["content"] for m in store.get_messages_by_ids(info["message_ids"])]
        assert sorted(got) == sorted([f"{MARK} first", f"{MARK} second"])
        # The wrapped owner device moved to the DEK-derived wrap key.
        assert OWNER_DID in [d["did"] for d in store.list_owner_devices()]
        assert store.search_messages("second")
    finally:
        store.close()

    sealer = DataSealer(dek)
    try:
        items = Outbox(str(data / "outbox"), sealer=sealer).get_items()
        assert [i.message.content for i in items] == [MARK]
        bl = Blocklist(str(data / "blocklist.json"), sealer=sealer)
        assert {BLOCKED, BLOCKED + "-2", LEGACY_BLOCKED} <= bl.blocked_webids
        stash = SimpleStash(data / "stash", sealer=sealer)
        assert stash.get_sync("invites/inv-1.json") == MARK_B
        # The data dir had a stash, so the gateway never read the legacy one:
        # it is wiped, not imported.
        assert stash.get_sync("old/x.bin") is None
        creds = json.loads(sealer.read(data / "pod_creds.json", POD_CREDS_LABEL))
        assert creds["client_secret"] == MARK and creds["client_id"] == "cid"
        assert ReadState.load(data / "readstate.json", sealer=sealer).last_read("thread-" + MARK) == "m1"
        assert RevocationList.load(str(data / "revocation.json"), sealer=sealer).is_revoked(
            MARK, datetime.now(timezone.utc))
    finally:
        sealer.close()


# ── end to end through the launcher ────────────────────────────────────────


def test_launcher_converts_plaintext_dir_and_keeps_identity_and_history(plain, tmp_path):
    data, legacy, info = plain
    g = Gateway(data, require_vault=True)
    try:
        g.wait_line(vu.LOCKED_INIT_LINE)
        g.send("init-passphrase " + b64u(PASSPHRASE))
        i = g.wait_line(vm.MIGRATING_LINE)
        j = g.wait_line(vm.MIGRATED_LINE, start=i)
        g.wait_line("PROXION_GATEWAY_READY", start=j)
        assert g.address().split("@", 1)[0] == info["did"]
        url = f"http://127.0.0.1:{g.http_port}/room-history/{info['room_id']}?code={info['code_stored']}"
        with urllib.request.urlopen(url, timeout=10) as resp:
            body = json.loads(resp.read())
        assert [m["content"] for m in body["messages"]] == [f"{MARK} first", f"{MARK} second"]
        out = "\n".join(g.lines)
        assert "wear levelling" in out and "full-disk encryption" in out.lower()
        assert out.count(vm.NOTICE) == 1
        assert g.stop() == 0
    finally:
        if g.proc.poll() is None:
            g.proc.kill()
    # The subprocess skips legacy copies (PROXION_SKIP_LEGACY_MIGRATION=1 in
    # the test env); finish the legacy check in-process below.
    dek = gv.open_vault(vu.vault_path(data), passphrase=PASSPHRASE)
    assert _scan(data) == []
    store = LocalStore(str(data / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                       db_key=sqlcipher_key(dek))
    try:
        assert OWNER_DID in [d["did"] for d in store.list_owner_devices()]
    finally:
        store.close()

    # After conversion a wrong secret fails and the right one opens.
    g = Gateway(data)
    try:
        g.wait_line(vu.LOCKED_LINE)
        g.send("unlock-passphrase " + b64u("not it"))
        i = g.wait_line(vu.UNLOCK_FAILED_LINE)
        g.send("unlock-passphrase " + b64u(PASSPHRASE))
        g.wait_line("PROXION_GATEWAY_READY", start=i)
        assert g.address().split("@", 1)[0] == info["did"]
        assert vm.MIGRATING_LINE not in g.lines
        assert g.stop() == 0
    finally:
        if g.proc.poll() is None:
            g.proc.kill()
    assert _scan(data) == []


def test_init_kek_converts_with_legacy_copies(plain, monkeypatch):
    data, legacy, info = plain
    monkeypatch.setattr(vm, "_legacy_root", lambda: legacy)
    cmd = vu.parse_command("init-kek " + b64u(KEK))
    dek = vu.try_command(data, cmd)
    assert dek is not None
    assert vm.complete_pending(data, dek, emit=_quiet)
    _assert_vaulted(data, legacy, dek, info)
    assert not vm.complete_pending(data, dek, emit=_quiet)  # nothing left to do
    # The vault opens with the KEK only.
    assert bytes(gv.open_vault(vu.vault_path(data), kek=KEK)) == bytes(dek)
    with pytest.raises(gv.VaultError):
        gv.open_vault(vu.vault_path(data), kek=bytes(32))


def test_migrate_with_announced_vault_id_and_device2_kek(plain, monkeypatch):
    """The desktop app derives the device2 KEK from the announced id before the vault exists."""
    data, legacy, info = plain
    monkeypatch.setattr(vm, "_legacy_root", lambda: legacy)
    gate = vu.LockedGate(data, emit=_quiet)
    announced: list[str] = []
    gate._emit = announced.append
    gate.announce()
    vid = announced[0].split()[2]
    app_kek, device_secret = os.urandom(32), os.urandom(32)
    kek = gv.derive_device2_kek(app_kek, device_secret, vid)
    dek = asyncio.run(gate.attempt_line("init-kek " + b64u(bytes(kek))))
    assert dek is not None
    assert vm.complete_pending(data, dek, emit=_quiet)
    _assert_vaulted(data, legacy, dek, info)
    vault = gv.read_vault(vu.vault_path(data))
    assert vault.vault_id == vid
    again = gv.derive_device2_kek(app_kek, device_secret, vault.vault_id)
    assert bytes(gv.open_vault(vu.vault_path(data), kek=again)) == bytes(dek)


def test_migrate_refuses_a_bad_vault_id_untouched(plain):
    data, legacy, _info = plain
    before = _hashes(data)
    for bad in (os.urandom(15), "not-an-id"):
        with pytest.raises(gv.VaultPolicyError):
            vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet, vault_id=bad)
    assert not vu.vault_path(data).exists() and not vm.stage_dir(data).exists()
    assert _hashes(data) == before


def test_tty_prompt_converts(plain, monkeypatch):
    data, legacy, info = plain
    monkeypatch.setattr(vm, "_legacy_root", lambda: legacy)
    answers = iter([PASSPHRASE, PASSPHRASE])

    async def no_sleep(_s):
        return None

    gate = vu.LockedGate(data, emit=_quiet, sleep=no_sleep, getpass_fn=lambda _p: next(answers))
    assert gate.needs_init
    dek = asyncio.run(gate.from_tty())
    assert dek is not None
    assert vm.complete_pending(data, dek, emit=_quiet)
    _assert_vaulted(data, legacy, dek, info)
    # A wrong passphrase after conversion fails.
    with pytest.raises(gv.VaultError):
        gv.open_vault(vu.vault_path(data), passphrase="wrong")


# ── crash safety ───────────────────────────────────────────────────────────


def _record_steps(plain_copy) -> list[str]:
    data, legacy, _info = plain_copy
    seen: list[str] = []
    vm._step_hook = seen.append
    try:
        dek = vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet)
        vm.complete_pending(data, dek, emit=_quiet)
    finally:
        vm._step_hook = None
    return seen


def _crash_at(step: str):
    def hook(name):
        if name == step:
            raise Crash(step)
    return hook


def test_crash_at_every_step_recovers(plain, tmp_path, no_hook):
    steps = _record_steps(plain)
    assert "committed" in steps and "db-verified" in steps
    assert sum(1 for s in steps if s.endswith("-overwritten")) >= 5
    assert len(steps) >= 20
    base = tmp_path / "runs"
    info = plain[2]
    template = _TEMPLATE["base"]
    commit_at = steps.index("committed")
    for n, step in enumerate(steps):
        run = base / str(n)
        data, legacy = run / "data", run / "legacy"
        shutil.copytree(template / "data", data, symlinks=True)
        shutil.copytree(template / "legacy", legacy, symlinks=True)
        before = _hashes(data)
        vm._step_hook = _crash_at(step)
        with pytest.raises(Crash):
            dek = vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet)
            vm.complete_pending(data, dek, emit=_quiet)
        vm._step_hook = None
        if vu.vault_path(data).exists():
            assert n >= steps.index("journal-written") + 1, step
            # Committed: the next unlock finishes the conversion.
            dek = gv.open_vault(vu.vault_path(data), kek=KEK)
            assert vm.complete_pending(data, dek, emit=_quiet), step
            _assert_vaulted(data, legacy, dek, info)
        else:
            assert n < commit_at, step
            # Not committed: the plaintext layout is untouched and opens.
            _assert_plaintext_intact(data, before, info)
            assert _hashes(legacy) == _hashes(template / "legacy")
            vm.discard_unfinished(data)  # what the next start does
            assert not (data / vm.STAGE_DIR).exists() and not (data / vm.JOURNAL_FILE).exists()
            _assert_plaintext_intact(data, before, info)
            # And the conversion can simply be run again.
            dek = vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet)
            assert vm.complete_pending(data, dek, emit=_quiet)
            _assert_vaulted(data, legacy, dek, info)
        shutil.rmtree(run)


def test_crash_while_resuming_resumes_again(plain, no_hook):
    data, legacy, info = plain
    vm._step_hook = _crash_at("op2")
    with pytest.raises(Crash):
        dek = vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet)
        vm.complete_pending(data, dek, emit=_quiet)
    dek = gv.open_vault(vu.vault_path(data), kek=KEK)
    vm._step_hook = _crash_at("op6")
    with pytest.raises(Crash):
        vm.complete_pending(data, dek, emit=_quiet)
    vm._step_hook = None
    assert vm.complete_pending(data, dek, emit=_quiet)
    _assert_vaulted(data, legacy, dek, info)


def test_committed_dir_refuses_plaintext_without_journal(plain, no_hook):
    """Vault plus plaintext but no journal (removed or planted): keys are refused."""
    from proxion_messenger_core.keyfiles import UnsealedKeyFileError
    data, legacy, _info = plain
    vm._step_hook = _crash_at("committed")
    with pytest.raises(Crash):
        vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet)
    vm._step_hook = None
    (data / vm.JOURNAL_FILE).unlink()
    dek = gv.open_vault(vu.vault_path(data), kek=KEK)
    assert not vm.complete_pending(data, dek, emit=_quiet)
    with pytest.raises(UnsealedKeyFileError):
        load_or_create_agent_keys(data, vault_dek=dek)


def test_tampered_or_foreign_journal_is_not_followed(plain, no_hook):
    data, legacy, _info = plain
    vm._step_hook = _crash_at("committed")
    with pytest.raises(Crash):
        vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet)
    vm._step_hook = None
    before = _hashes(data)
    dek = gv.open_vault(vu.vault_path(data), kek=KEK)
    jp = data / vm.JOURNAL_FILE
    blob = bytearray(jp.read_bytes())
    blob[-1] ^= 1
    jp.write_bytes(bytes(blob))
    with pytest.raises(vm.MigrationError):
        vm.complete_pending(data, dek, emit=_quiet)
    with pytest.raises(vm.MigrationError):
        vm.complete_pending(data, gv.new_dek(), emit=_quiet)
    # A journal sealed with the right key but naming a path outside the dir.
    sealer = DataSealer(dek)
    sealer.write(jp, json.dumps({"v": 1, "ops": [{"op": "wipe", "root": "data", "path": "../x"}],
                                 "legacy_root": None, "legacy_dirs": []}).encode(), vm.JOURNAL_LABEL)
    with pytest.raises(vm.MigrationError):
        vm.complete_pending(data, dek, emit=_quiet)
    after = _hashes(data)
    assert {k: v for k, v in after.items() if k != vm.JOURNAL_FILE} == \
        {k: v for k, v in before.items() if k != vm.JOURNAL_FILE}


# ── pieces ─────────────────────────────────────────────────────────────────


def test_not_a_plain_database_is_refused_and_nothing_changes(tmp_path):
    data = tmp_path / "d"
    data.mkdir()
    (data / "identity.key").write_bytes(os.urandom(32))
    (data / "proxion.db").write_bytes(os.urandom(4096))
    before = _hashes(data)
    assert vu.try_command(data, vu.parse_command("init-kek " + b64u(KEK))) is None
    assert _hashes(data) == before
    assert sorted(p.name for p in data.iterdir()) == ["identity.key", "proxion.db"]


def test_interrupted_restore_is_settled_with_the_unsealed_protocol(plain, monkeypatch):
    data, legacy, info = plain
    monkeypatch.setattr(vm, "_legacy_root", lambda: legacy)
    # Pending files for another identity whose re-wrap never committed.
    (data / "identity.key.restore").write_bytes(_raw(Ed25519PrivateKey.generate()))
    (data / "store.key.restore").write_bytes(_raw(X25519PrivateKey.generate()))
    dek = vu.try_command(data, vu.parse_command("init-kek " + b64u(KEK)))
    assert dek is not None
    vm.complete_pending(data, dek, emit=_quiet)
    assert not (data / "identity.key.restore").exists()
    assert not (data / "store.key.restore").exists()
    _assert_vaulted(data, legacy, dek, info)


def test_legacy_stash_imported_when_the_data_dir_has_none(tmp_path):
    data, legacy = tmp_path / "d", tmp_path / "legacy"
    data.mkdir()
    (data / "identity.key").write_bytes(_raw(Ed25519PrivateKey.generate()))
    (legacy / "stash" / "a").mkdir(parents=True)
    (legacy / "stash" / "a" / "b.json").write_bytes(MARK_B)
    (legacy / "blocklist.json").write_text(json.dumps([LEGACY_BLOCKED]))
    dek = vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet)
    vm.complete_pending(data, dek, emit=_quiet)
    sealer = DataSealer(dek)
    assert SimpleStash(data / "stash", sealer=sealer).get_sync("a/b.json") == MARK_B
    assert Blocklist(str(data / "blocklist.json"), sealer=sealer).blocked_webids == {LEGACY_BLOCKED}
    assert not (legacy / "stash").exists() and not (legacy / "blocklist.json").exists()
    assert _scan(data) == [] and _scan(legacy) == []


def test_pod_creds_v1_sealed_and_unreadable_dropped(tmp_path):
    for body, expect in (
        ({"css_url": "https://pod.example", "client_secret": MARK, "extra": "x"}, {"css_url", "client_secret"}),
        ({"v": 2, "enc": "not-a-fernet-token"}, None),
    ):
        data = tmp_path / ("d1" if expect else "d2")
        data.mkdir()
        (data / "identity.key").write_bytes(_raw(Ed25519PrivateKey.generate()))
        (data / "pod_creds.json").write_text(json.dumps(body))
        dek = vm.migrate(data, gv.device2_slot(KEK), use_default_legacy=False, emit=_quiet)
        vm.complete_pending(data, dek, emit=_quiet)
        if expect:
            got = json.loads(DataSealer(dek).read(data / "pod_creds.json", POD_CREDS_LABEL))
            assert set(got) == expect
        else:
            assert not (data / "pod_creds.json").exists()
        assert _scan(data) == []


def test_uncheckpointed_wal_is_carried_over(tmp_path):
    """A folder copied while the old gateway ran (WAL not merged) converts fully."""
    import sqlite3
    src = tmp_path / "live"
    src.mkdir()
    conn = sqlite3.connect(str(src / "proxion.db"))
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA wal_autocheckpoint=0")
    conn.execute("CREATE TABLE t (x TEXT)")
    conn.executemany("INSERT INTO t VALUES (?)", [(f"{MARK} {n}",) for n in range(50)])
    conn.commit()
    data = tmp_path / "d"
    data.mkdir()
    shutil.copy2(src / "proxion.db", data / "proxion.db")
    shutil.copy2(src / "proxion.db-wal", data / "proxion.db-wal")
    conn.close()
    assert (data / "proxion.db-wal").stat().st_size > 0
    dek = vm.migrate(data, gv.device2_slot(KEK), use_default_legacy=False, emit=_quiet)
    vm.complete_pending(data, dek, emit=_quiet)
    assert not (data / "proxion.db-wal").exists() and not (data / "proxion.db-shm").exists()
    enc = _sqlcipher.connect_encrypted(data / "proxion.db", sqlcipher_key(dek))
    try:
        assert enc.execute("SELECT count(*) FROM t").fetchone()[0] == 50
    finally:
        enc.close()
    assert _scan(data) == []


def test_overwrite_and_wipe(tmp_path):
    p = tmp_path / "f"
    p.write_bytes(MARK_B * 1000)
    vm.overwrite_file(p)
    assert p.stat().st_size == len(MARK_B) * 1000 and MARK_B not in p.read_bytes()
    vm.wipe_file(p)
    assert not p.exists()
    target = tmp_path / "keep"
    target.write_bytes(MARK_B)
    link = tmp_path / "link"
    try:
        link.symlink_to(target)
    except (OSError, NotImplementedError):
        return
    vm.wipe_file(link)
    assert not link.exists() and target.read_bytes() == MARK_B  # links are not followed


def test_unknown_entries_reported_not_touched(tmp_path, capsys):
    data = tmp_path / "d"
    data.mkdir()
    (data / "identity.key").write_bytes(_raw(Ed25519PrivateKey.generate()))
    (data / "notes.txt").write_text("mine")
    dek = vm.migrate(data, gv.device2_slot(KEK), use_default_legacy=False, emit=_quiet)
    vm.complete_pending(data, dek, emit=_quiet)
    assert (data / "notes.txt").read_text() == "mine"
    assert "notes.txt" in capsys.readouterr().err


def test_fde_detection_never_raises_and_reports_off(tmp_path, monkeypatch):
    assert vm.detect_fde(tmp_path) in (True, False, None)

    def boom(*_a, **_k):
        raise OSError("no")
    monkeypatch.setattr(vm, "_linux_fde", boom)
    if sys.platform.startswith("linux"):
        assert vm.detect_fde(tmp_path) is None
    monkeypatch.setattr(vm.sys, "platform", "darwin")
    monkeypatch.setattr(vm, "_run", lambda cmd, timeout=10.0: "FileVault is Off.\n")
    assert vm.detect_fde(tmp_path) is False
    monkeypatch.setattr(vm, "_run", lambda cmd, timeout=10.0: "FileVault is On.\n")
    assert vm.detect_fde(tmp_path) is True
    monkeypatch.setattr(vm, "_run", boom)
    assert vm.detect_fde(tmp_path) is None


def test_fde_off_line_before_migrated(tmp_path, monkeypatch, capsys):
    data = tmp_path / "d"
    data.mkdir()
    (data / "identity.key").write_bytes(_raw(Ed25519PrivateKey.generate()))
    monkeypatch.setattr(vm, "detect_fde", lambda _p: False)
    lines: list[str] = []
    dek = vm.migrate(data, gv.device2_slot(KEK), use_default_legacy=False, emit=lines.append)
    vm.complete_pending(data, dek, emit=lines.append)
    assert lines == [vm.MIGRATING_LINE, vm.FDE_OFF_LINE, vm.MIGRATED_LINE]
    err = capsys.readouterr().err
    assert vm.NOTICE in err and vm.FDE_OFF_NOTICE in err


def test_linux_crypt_stack_walk(tmp_path):
    """dm-crypt found through LVM slaves; a plain partition reports off."""
    crypt = tmp_path / "dm-0"
    (crypt / "dm").mkdir(parents=True)
    (crypt / "dm" / "uuid").write_text("CRYPT-LUKS2-abc-luks\n")
    lvm = tmp_path / "dm-1"
    (lvm / "dm").mkdir(parents=True)
    (lvm / "dm" / "uuid").write_text("LVM-xyz\n")
    (lvm / "slaves").mkdir()
    (lvm / "slaves" / "dm-0").symlink_to(crypt)
    assert vm._linux_dev_has_crypt(lvm) is True
    disk = tmp_path / "sda"
    part = disk / "sda2"
    part.mkdir(parents=True)
    (part / "partition").write_text("2\n")
    assert vm._linux_dev_has_crypt(part) is False


def test_unvaulted_start_drops_an_uncommitted_stage(plain, no_hook):
    data, legacy, info = plain
    before = _hashes(data)
    vm._step_hook = _crash_at("journal-written")
    with pytest.raises(Crash):
        vm.migrate(data, gv.device2_slot(KEK), legacy_root=legacy, emit=_quiet)
    vm._step_hook = None
    assert (data / vm.STAGE_DIR).exists() and (data / vm.JOURNAL_FILE).exists()
    g = Gateway(data, stdin=subprocess.DEVNULL)
    try:
        g.wait_line("PROXION_GATEWAY_READY")
        assert g.address().split("@", 1)[0] == info["did"]
        deadline = time.monotonic() + 10
        while (data / vm.STAGE_DIR).exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        assert not (data / vm.STAGE_DIR).exists() and not (data / vm.JOURNAL_FILE).exists()
    finally:
        g.proc.terminate()
        g.proc.wait(20)
    assert (data / "identity.key").read_bytes() == info["identity"]
    assert "identity.key" in before
