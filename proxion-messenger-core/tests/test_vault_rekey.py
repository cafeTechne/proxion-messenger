"""Rotating the data key (vault_rekey).

The fixture is a real vaulted data dir: the plaintext folder from
test_vault_migrate (an unvaulted gateway run through gwharness, with room
messages, an owner device, outbox, blocklist, stash, pod credentials, read
state, revocations) converted by vault_migrate, then used under the vault:
a sealed partial download, a sealed log with a rotation, a spool key bound
in the vault, a quarantined spool key, the inbound keys, a sealed blocklist backup, a sealed
stash entry that does not open and a file the rotation does not know.
"""
from __future__ import annotations

import hashlib
import json
import logging
import shutil
from datetime import datetime, timezone
from pathlib import Path

import pytest

from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core import inbound_keys as ik
from proxion_messenger_core import relay_envelope as rel
from proxion_messenger_core import locked_spool as ls
from proxion_messenger_core import vault_migrate as vm
from proxion_messenger_core import vault_rekey as vr
from proxion_messenger_core import vault_unlock as vu
from proxion_messenger_core._gateway_pod import POD_CREDS_LABEL
from proxion_messenger_core._store import _sqlcipher, _sqlite
from proxion_messenger_core.blocklist import Blocklist
from proxion_messenger_core.data_seal import DataSealer, is_sealed_file, localstore_wrap_key, sqlcipher_key
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.keyfiles import load_or_create_agent_keys
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.logging_config import SEALED_LOG_FILE, SealedLogHandler, read_sealed_log
from proxion_messenger_core.outbox import Outbox
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.revocation import RevocationList
from proxion_messenger_core.sealed_part import SealedPartError, SealedPartFile
from proxion_messenger_core.stash import SimpleStash
from proxion_messenger_core.stream_sink import NativeStreamSink

import test_vault_migrate as tvm
from test_two_phase_unlock import Gateway, b64u

pytestmark = pytest.mark.skipif(not _sqlcipher.available(), reason="sqlcipher3 driver not installed")

MARK = tvm.MARK
MARK_B = tvm.MARK_B
KEK = tvm.KEK                      # the device2 slot of the converted vault
KEK2 = bytes(range(32, 64))        # the device2 slot after the rotation
TID = "abcdef12-0000-4000-8000-00000000eeee"
PART_NAME = f".rekey.bin.{TID}.part"
PAYLOAD = (MARK_B * 9000)[:200_000]   # four chunks, the last one short
BLOCKED_LATE = "https://late.example/" + MARK
LOG_LINES = [f"rotated record {i} {MARK}" for i in range(3)] + [f"live record {MARK}"]
SEALED_LABELS = ("identity", "store", "pod-creds", "blocklist", "readstate", "revocation",
                 "outbox", "stash", "spool-key", "log", "restore-commit", ik.LABEL, vr.JOURNAL_LABEL)
IK_SEED = bytes(range(100, 132))   # the Ed25519 seed behind the inbound keys


class Crash(BaseException):
    """Stands in for the process dying: no cleanup handler catches it."""


def _quiet(_line):
    pass


def _hashes(root: Path, skip=()) -> dict:
    out = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_file() and not any(rel.startswith(s) for s in skip):
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def _log_records(path: Path, dek, lines) -> None:
    handler = SealedLogHandler(path, dek)
    try:
        for line in lines:
            handler.emit(logging.LogRecord("proxion.test", logging.WARNING, __file__, 1, line, None, None))
    finally:
        handler.close()


def _build_vaulted(base: Path) -> dict:
    orig = getattr(_sqlite.connect, "original", None)
    if orig is not None:  # PROXION_TEST_DB_KEY=1: the old layout is plain SQLite
        keyed, _sqlite.connect = _sqlite.connect, orig
    try:
        info = tvm._build_plaintext(base / "data", base / "legacy")
    finally:
        if orig is not None:
            _sqlite.connect = keyed
    data = base / "data"
    dek = vm.migrate(data, gv.device2_slot(KEK), legacy_root=base / "legacy", emit=_quiet)
    assert vm.complete_pending(data, dek, emit=_quiet)
    sealer = DataSealer(dek)
    try:
        sink = NativeStreamSink(data / "downloads", "rekey.bin", TID, len(PAYLOAD) + 7, dek=dek)
        sink.write(0, PAYLOAD)
        sink.suspend()
        logs = data / "logs"
        _log_records(logs / (SEALED_LOG_FILE + ".1"), dek, LOG_LINES[:3])
        _log_records(logs / SEALED_LOG_FILE, dek, LOG_LINES[3:])
        keys = ls.prepare_keys(data, dek)
        assert keys.seed is not None and keys.created
        keys.wipe()
        qdir = data / ls.QUARANTINE_DIR / "00ff00ff00ff00ff"
        qdir.mkdir(parents=True)
        from proxion_messenger_core.pq_kem import kem1024_keypair
        qpub, qseed = kem1024_keypair()
        ls._write_key(sealer, qdir / ls.SPOOL_KEY_FILE, bytearray(qseed), qpub)
        Blocklist(str(data / "blocklist.json"), sealer=sealer).block(BLOCKED_LATE)
        assert is_sealed_file(data / "blocklist.bak")
        (data / "stash" / "broken.bin").write_bytes(gv.SEALED_MAGIC + b"\x00" * 40)
        (data / "notes.txt").write_bytes(b"not ours")
        ed, pq, did = _ik_identity()
        inbound = ik.InboundKeys.open(data, sealer, did, ed, pq)
        inbound.ensure()
        ik_epochs, ik_keys, ik_bind = inbound.epochs(), inbound.keys_by_epoch(), inbound.bind
        inbound.close()
    finally:
        sealer.close()
    info.update(dek=bytes(dek), qpub=qpub, ik_epochs=ik_epochs, ik_keys=ik_keys, ik_bind=ik_bind)
    return info


def _ik_identity():
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    ed = Ed25519PrivateKey.from_private_bytes(IK_SEED)
    return ed, rel.derive_mldsa87_key(IK_SEED), pub_key_to_did(ed.public_key().public_bytes_raw())


_TEMPLATE: dict = {}


@pytest.fixture
def vaulted(tmp_path_factory, tmp_path):
    """A fresh copy of the vaulted fixture: (data dir, info). info["dek"] is its DEK."""
    if not _TEMPLATE:
        base = tmp_path_factory.mktemp("rekey-template")
        _TEMPLATE.update(base=base, info=_build_vaulted(base))
    data = tmp_path / "data"
    shutil.copytree(_TEMPLATE["base"] / "data", data, symlinks=True)
    return data, dict(_TEMPLATE["info"])


@pytest.fixture
def no_hook():
    yield
    vr._step_hook = None


def _copy_template(dest: Path) -> Path:
    shutil.copytree(_TEMPLATE["base"] / "data", dest, symlinks=True)
    return dest


# ── checks ─────────────────────────────────────────────────────────────────


def _assert_opens(data: Path, dek, info: dict) -> None:
    """Everything in the data dir opens under ``dek``, data intact."""
    assert vr.pending(data) is None
    assert not (data / vr.STAGE_DIR).exists() and not (data / vr.JOURNAL_FILE).exists()
    ident, _store_key = load_or_create_agent_keys(data, vault_dek=dek)
    assert tvm._raw(ident) == info["identity"]
    store = LocalStore(str(data / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                       db_key=sqlcipher_key(dek))
    try:
        got = [m["content"] for m in store.get_messages_by_ids(info["message_ids"])]
        assert sorted(got) == sorted([f"{MARK} first", f"{MARK} second"])
        # The owner device is a wrapped secret column.
        assert tvm.OWNER_DID in [d["did"] for d in store.list_owner_devices()]
        assert store.search_messages("second")
    finally:
        store.close()
    sealer = DataSealer(dek)
    try:
        items = Outbox(str(data / "outbox"), sealer=sealer).get_items()
        assert [i.message.content for i in items] == [MARK]
        bl = Blocklist(str(data / "blocklist.json"), sealer=sealer)
        assert {tvm.BLOCKED, BLOCKED_LATE} <= bl.blocked_webids
        # The backup is a copy of the sealed file, bound to blocklist.json.
        assert tvm.BLOCKED in json.loads(sealer.open((data / "blocklist.bak").read_bytes(),
                                                     Blocklist.LABEL, "blocklist.json"))
        assert SimpleStash(data / "stash", sealer=sealer).get_sync("invites/inv-1.json") == MARK_B
        creds = json.loads(sealer.read(data / "pod_creds.json", POD_CREDS_LABEL))
        assert creds["client_secret"] == MARK
        assert ReadState.load(data / "readstate.json", sealer=sealer).last_read("thread-" + MARK) == "m1"
        assert RevocationList.load(str(data / "revocation.json"), sealer=sealer).is_revoked(
            MARK, datetime.now(timezone.utc))
        q = data / ls.QUARANTINE_DIR / "00ff00ff00ff00ff" / ls.SPOOL_KEY_FILE
        got_q = ls._read_key(sealer, q)
        assert got_q is not None and got_q[1] == info["qpub"]
        # The inbound keys open as they were: same seeds, same stored binding.
        ed, pq, did = _ik_identity()
        inbound = ik.InboundKeys.open(data, sealer, did, ed, pq)
        try:
            assert not inbound.reset
            assert inbound.epochs() == info["ik_epochs"]
            assert inbound.keys_by_epoch() == info["ik_keys"]
            assert inbound.bind == info["ik_bind"]
        finally:
            inbound.close()
    finally:
        sealer.close()
    part = SealedPartFile(data / "downloads" / PART_NAME, dek, len(PAYLOAD) + 7)
    try:
        assert part.size() == len(PAYLOAD) and part.read(0, len(PAYLOAD)) == PAYLOAD
    finally:
        part.close()
    logs = data / "logs"
    assert [ln.endswith(t) for ln, t in zip(read_sealed_log(logs / (SEALED_LOG_FILE + ".1"), dek),
                                            LOG_LINES[:3])] == [True] * 3
    assert read_sealed_log(logs / SEALED_LOG_FILE, dek)[0].endswith(LOG_LINES[3])
    vault = gv.read_vault(data / gv.VAULT_FILE)
    assert gv.spool_binding_ok(vault, dek)
    keys = ls.prepare_keys(data, dek)
    try:
        assert keys.seed is not None and not keys.tampered and not keys.created
    finally:
        keys.wipe()
    assert (data / "notes.txt").read_bytes() == b"not ours"


def _assert_closed(data: Path, old_dek, old_kek: bytes = KEK) -> None:
    """Nothing in the data dir opens under ``old_dek`` any more."""
    with pytest.raises(_sqlcipher.WrongKeyError):
        _sqlcipher.connect_encrypted(data / "proxion.db", sqlcipher_key(old_dek)).close()
    for p in data.rglob("*"):
        if not p.is_file():
            continue
        blob = p.read_bytes()
        if blob[:4] == gv.SEALED_MAGIC:
            for label in SEALED_LABELS:
                with pytest.raises(gv.VaultError):
                    gv.open_bytes(blob, old_dek, label)
    for p in (data / "logs").glob(SEALED_LOG_FILE + "*"):
        with pytest.raises(gv.VaultError):
            read_sealed_log(p, old_dek)
    with pytest.raises(SealedPartError):
        SealedPartFile(data / "downloads" / PART_NAME, old_dek, len(PAYLOAD) + 7)
    vault = gv.read_vault(data / gv.VAULT_FILE)
    assert not gv.spool_binding_ok(vault, old_dek)
    with pytest.raises(gv.VaultError):
        gv.open_vault(data / gv.VAULT_FILE, kek=old_kek)


def _assert_untouched(data: Path, before: dict, old_dek, info: dict) -> None:
    # Opening the database checkpoints it: compare everything else byte for byte.
    assert _hashes(data, skip=("proxion.db",)) == {k: v for k, v in before.items()
                                                   if not k.startswith("proxion.db")}
    assert gv.open_vault(data / gv.VAULT_FILE, kek=KEK) == bytearray(old_dek)
    _assert_opens(data, old_dek, info)


# ── round trip ─────────────────────────────────────────────────────────────


def test_rotation_round_trip(vaulted):
    data, info = vaulted
    old = info["dek"]
    result = vr.rotate_data_key(data, old, gv.device2_slot(KEK2))
    new = result.dek
    assert bytes(new) != old
    assert result.tables >= 5 and result.wrapped_secrets == 1
    # identity, store, pod creds, blocklist and backup, read state,
    # revocations, inbound keys, outbox item, stash entry, quarantined spool key.
    assert result.files == 11
    assert result.log_records == 4 and result.parts == 1
    assert result.dropped == ["stash/broken.bin"]
    assert result.unknown == ["notes.txt"]
    assert not (data / "stash" / "broken.bin").exists()
    assert gv.open_vault(data / gv.VAULT_FILE, kek=KEK2) == new
    _assert_opens(data, new, info)
    _assert_closed(data, old)
    # A second rotation from the new key works the same way.
    again = vr.rotate_data_key(data, new, gv.device2_slot(KEK))
    _assert_opens(data, again.dek, info)
    _assert_closed(data, new, old_kek=KEK2)


@pytest.mark.skipif(not hasattr(__import__("os"), "getuid"), reason="POSIX modes")
def test_modes_are_owner_only(vaulted):
    import stat
    data, info = vaulted
    vr.rotate_data_key(data, info["dek"], gv.device2_slot(KEK2))
    for p in [data, *data.rglob("*")]:
        mode = stat.S_IMODE(p.lstat().st_mode)
        assert mode == (0o700 if p.is_dir() else 0o600), p


def test_slots_rebuilt_and_old_transfer_slot_dropped(vaulted, monkeypatch):
    for name, value in {"ARGON2_MEMORY_KIB": 64, "ARGON2_ITERATIONS": 2, "ARGON2_LANES": 1,
                        "MIN_ARGON2_MEMORY_KIB": 8, "MIN_ARGON2_ITERATIONS": 1,
                        "MIN_ARGON2_LANES": 1}.items():
        monkeypatch.setattr(gv, name, value)
    data, info = vaulted
    vault_file = data / gv.VAULT_FILE
    transfer_kek = bytes([7]) * 32
    gv.add_slot(vault_file, gv.transfer_slot(transfer_kek, b"cred-1"), kek=KEK)
    vid = gv.read_vault(vault_file).vault_id
    result = vr.rotate_data_key(data, info["dek"], [gv.device2_slot(KEK2), gv.passphrase_slot("pw two")])
    vault = gv.read_vault(vault_file)
    assert vault.vault_id == vid
    assert sorted(s.kind for s in vault.slots) == ["device2", "passphrase"]
    assert gv.open_vault(vault_file, passphrase="pw two") == result.dek
    assert gv.open_vault(vault_file, kek=KEK2) == result.dek
    for kek, kind in ((KEK, None), (transfer_kek, gv.KIND_TRANSFER)):
        with pytest.raises(gv.VaultError):
            gv.open_vault(vault_file, kek=kek, kind=kind)


def test_import_style_rotation_with_a_new_vault_id(vaulted):
    """D12: a staged imported dir is re-encrypted under a fresh DEK and the
    id the new machine announced (its device2 KEK is salted with it)."""
    data, info = vaulted
    new_id = gv.new_vault_id()
    kek = gv.derive_device2_kek(bytes([1]) * 32, bytes([2]) * 32, new_id)
    chosen = gv.new_dek()
    result = vr.rotate_data_key(data, info["dek"], gv.device2_slot(kek), new_dek=chosen, vault_id=new_id)
    assert result.dek == chosen
    assert gv.read_vault(data / gv.VAULT_FILE).vault_id == gv._b64u(new_id)
    assert gv.open_vault(data / gv.VAULT_FILE, kek=kek) == chosen
    _assert_opens(data, chosen, info)
    _assert_closed(data, info["dek"])


def test_journal_paths_are_relative_posix(vaulted, no_hook):
    data, info = vaulted
    seen = {}

    def hook(step):
        if step == "committed":
            seen["journal"] = json.loads(DataSealer(new_dek_box[0]).read(
                vr.journal_path(data), vr.JOURNAL_LABEL))

    new_dek_box = [gv.new_dek()]
    vr._step_hook = hook
    result = vr.rekey(data, info["dek"], gv.device2_slot(KEK2), new_dek=new_dek_box[0])
    vr._step_hook = None
    ops = seen["journal"]["ops"]
    paths = [op["path"] for op in ops]
    assert "proxion.db" in paths and "stash/invites/inv-1.json" in paths
    assert f"downloads/{PART_NAME}" in paths and "spool.key" in paths
    assert all("\\" not in p and not p.startswith("/") and ".." not in p.split("/") for p in paths)
    # The database's WAL and SHM go before the database is replaced.
    first_replace = next(i for i, op in enumerate(ops) if op["op"] == "replace")
    assert {op["path"] for op in ops[:first_replace]} >= set(vr.DB_SIDECARS)
    assert vr.complete_pending(data, result.dek)


# ── refusals ───────────────────────────────────────────────────────────────


def test_wrong_old_key_is_refused_untouched(vaulted):
    data, info = vaulted
    before = _hashes(data)
    with pytest.raises(vr.RekeyError):
        vr.rekey(data, gv.new_dek(), gv.device2_slot(KEK2))
    _assert_untouched(data, before, info["dek"], info)


def test_non_empty_spool_is_refused_until_drained(vaulted):
    data, info = vaulted
    pub = gv.read_vault(data / gv.VAULT_FILE).spool.pub
    assert ls.SpoolWriter(data, pub).write(ls.ROUTE_RELAY, b'{"x": 1}')
    before = _hashes(data)
    with pytest.raises(vr.SpoolNotEmptyError):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    assert _hashes(data) == before
    for p in (data / ls.SPOOL_DIR).iterdir():
        p.unlink()  # what a drain does
    result = vr.rotate_data_key(data, info["dek"], gv.device2_slot(KEK2))
    _assert_opens(data, result.dek, info)


def test_integrity_mismatch_aborts_before_commit(vaulted, monkeypatch):
    data, info = vaulted
    before = _hashes(data)
    real = vr._db_shape
    calls = []

    def shape(conn):
        counts, objects = real(conn)
        calls.append(1)
        if len(calls) == 2:  # the re-encrypted copy
            counts = dict(counts)
            counts[next(iter(counts))] += 1
        return counts, objects

    monkeypatch.setattr(vr, "_db_shape", shape)
    with pytest.raises(vr.RekeyError, match="does not match"):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    assert len(calls) == 2
    assert vr.pending(data) is None
    monkeypatch.setattr(vr, "_db_shape", real)
    _assert_untouched(data, before, info["dek"], info)


def test_failed_integrity_check_aborts_before_commit(vaulted, monkeypatch):
    data, info = vaulted
    before = _hashes(data)
    real = vr._cipher_ok
    calls = []

    def cipher_ok(conn):
        calls.append(1)
        return real(conn) and len(calls) < 2

    monkeypatch.setattr(vr, "_cipher_ok", cipher_ok)
    with pytest.raises(vr.RekeyError, match="integrity"):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    monkeypatch.setattr(vr, "_cipher_ok", real)
    _assert_untouched(data, before, info["dek"], info)


def test_unfinished_conversion_or_rotation_is_refused(vaulted, no_hook):
    data, info = vaulted
    (data / vm.JOURNAL_FILE).write_bytes(b"x")
    with pytest.raises(vr.RekeyError, match="conversion"):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    (data / vm.JOURNAL_FILE).unlink()
    vr._step_hook = _crash_at("committed")
    with pytest.raises(Crash):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    vr._step_hook = None
    with pytest.raises(vr.RekeyError, match="not finished"):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))


def test_unreadable_key_file_stops_the_rotation(vaulted):
    data, info = vaulted
    blob = bytearray((data / "store.key").read_bytes())
    blob[-1] ^= 1
    (data / "store.key").write_bytes(bytes(blob))
    before = _hashes(data)
    with pytest.raises(vr.RekeyError, match="store.key"):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    assert _hashes(data, skip=("proxion.db",)) == {k: v for k, v in before.items()
                                                   if not k.startswith("proxion.db")}
    assert vr.pending(data) is None


def test_bad_arguments_change_nothing(vaulted):
    data, info = vaulted
    before = _hashes(data)
    with pytest.raises(gv.VaultPolicyError):
        vr.rekey(data, info["dek"], [])
    with pytest.raises(gv.VaultPolicyError):
        vr.rekey(data, info["dek"], gv.transfer_slot(KEK2, b"c"))
    with pytest.raises(vr.RekeyError):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2), new_dek=info["dek"])
    assert _hashes(data) == before


# ── crash safety ───────────────────────────────────────────────────────────


def _crash_at(step: str):
    def hook(name):
        if name == step:
            raise Crash(step)
    return hook


def _record_steps(data: Path, old) -> list[str]:
    seen: list[str] = []
    vr._step_hook = seen.append
    try:
        vr.rotate_data_key(data, old, gv.device2_slot(KEK2))
    finally:
        vr._step_hook = None
    return seen


def _unlock(data: Path) -> bytearray:
    """What the launcher does: whichever slot secret the live vault takes."""
    opened = []
    for kek in (KEK, KEK2):
        try:
            opened.append((kek, gv.open_vault(data / gv.VAULT_FILE, kek=kek)))
        except gv.VaultError:
            pass
    assert len(opened) == 1, "exactly one of the old and new keys must open the vault"
    return opened[0][1]


def test_crash_at_every_step_recovers(vaulted, tmp_path, no_hook):
    data, info = vaulted
    old = info["dek"]
    steps = _record_steps(data, old)
    for want in ("vault-staged", "spool-key-staged", "db-exported", "db-verified", "keys-staged",
                 "files-staged", "logs-staged", "parts-staged", "journal-written", "committed",
                 "stage-removed"):
        assert want in steps, want
    assert sum(1 for s in steps if s.startswith("op")) >= 15
    commit_at = steps.index("committed")
    for n, step in enumerate(steps):
        run = _copy_template(tmp_path / "runs" / str(n))
        before = _hashes(run)
        vr._step_hook = _crash_at(step)
        with pytest.raises(Crash):
            vr.rotate_data_key(run, old, gv.device2_slot(KEK2))
        vr._step_hook = None
        dek = _unlock(run)
        if bytes(dek) == old:
            assert n < commit_at, step
            assert vr.pending(run) in (None, "uncommitted"), step
            assert not vr.complete_pending(run, dek)   # the next start drops the stage
            _assert_untouched(run, before, old, info)
            # And the rotation can simply be run again.
            result = vr.rotate_data_key(run, old, gv.device2_slot(KEK2))
            _assert_opens(run, result.dek, info)
        else:
            assert n >= commit_at, step
            assert vr.pending(run) == "committed", step
            assert vr.complete_pending(run, dek), step
            _assert_opens(run, dek, info)
            _assert_closed(run, old)
        shutil.rmtree(run)


def test_crash_while_resuming_resumes_again(vaulted, no_hook):
    data, info = vaulted
    vr._step_hook = _crash_at("op2")
    with pytest.raises(Crash):
        vr.rotate_data_key(data, info["dek"], gv.device2_slot(KEK2))
    dek = _unlock(data)
    assert bytes(dek) != info["dek"]
    vr._step_hook = _crash_at("op9")
    with pytest.raises(Crash):
        vr.complete_pending(data, dek)
    vr._step_hook = None
    assert vr.complete_pending(data, dek)
    _assert_opens(data, dek, info)
    _assert_closed(data, info["dek"])


def test_committed_journal_that_does_not_open_stops_the_start(vaulted, no_hook):
    data, info = vaulted
    vr._step_hook = _crash_at("committed")
    with pytest.raises(Crash):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    vr._step_hook = None
    before = _hashes(data)
    with pytest.raises(vr.RekeyError, match="cannot be opened"):
        vr.complete_pending(data, gv.new_dek())
    assert _hashes(data) == before
    # A journal pointing outside the data dir is refused too.
    dek = _unlock(data)
    DataSealer(dek).write(vr.journal_path(data), json.dumps(
        {"v": 1, "ops": [{"op": "delete", "path": "../outside"}]}).encode(), vr.JOURNAL_LABEL)
    with pytest.raises(vr.RekeyError, match="bad path"):
        vr.complete_pending(data, dek)


# ── through the launcher ───────────────────────────────────────────────────


def _launch_and_unlock(data: Path, kek: bytes, info: dict) -> list[str]:
    g = Gateway(data)
    try:
        g.wait_line(vu.LOCKED_LINE)
        g.send("unlock-kek " + b64u(kek))
        g.wait_line("PROXION_GATEWAY_READY")
        assert g.address().split("@", 1)[0] == info["did"]
        assert g.stop() == 0
    finally:
        if g.proc.poll() is None:
            g.proc.kill()
    return g.lines


def test_launcher_finishes_a_committed_rotation(vaulted, no_hook):
    data, info = vaulted
    vr._step_hook = _crash_at("committed")
    with pytest.raises(Crash):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    vr._step_hook = None
    assert vr.pending(data) == "committed"
    _launch_and_unlock(data, KEK2, info)
    assert vr.pending(data) is None
    dek = gv.open_vault(data / gv.VAULT_FILE, kek=KEK2)
    _assert_closed(data, info["dek"])
    ident, _ = load_or_create_agent_keys(data, vault_dek=dek)
    assert tvm._raw(ident) == info["identity"]


def test_launcher_drops_an_uncommitted_rotation(vaulted, no_hook):
    data, info = vaulted
    vr._step_hook = _crash_at("journal-written")
    with pytest.raises(Crash):
        vr.rekey(data, info["dek"], gv.device2_slot(KEK2))
    vr._step_hook = None
    assert vr.pending(data) == "uncommitted"
    _launch_and_unlock(data, KEK, info)
    assert vr.pending(data) is None
    assert gv.open_vault(data / gv.VAULT_FILE, kek=KEK) == bytearray(info["dek"])


def test_drain_then_rotate_with_a_live_spool_round_trip(vaulted):
    """Items sealed to the new spool key drain under the new DEK."""
    data, info = vaulted
    result = vr.rotate_data_key(data, info["dek"], gv.device2_slot(KEK2))
    pub = gv.verified_spool_public_key(data / gv.VAULT_FILE, result.dek)
    assert ls.SpoolWriter(data, pub).write(ls.ROUTE_RELAY, b'{"k": "' + MARK_B + b'"}')
    keys = ls.prepare_keys(data, result.dek)
    try:
        item = next((data / ls.SPOOL_DIR).iterdir())
        rec = ls.open_item(keys.seed, item.read_bytes())
        assert MARK_B in rec.body
    finally:
        keys.wipe()
