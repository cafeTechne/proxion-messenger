"""Moving a data dir (vault_transfer): export, import, the pending gate, crashes.

In-process tests use the vaulted fixture of test_vault_rekey; the launcher
tests run run_gateway.py in a subprocess (test_two_phase_unlock.Gateway):
gateway A exports, gateway B imports with test KEKs.
"""
from __future__ import annotations

import json
import os
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import pytest

from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core import transfer_bundle as tb
from proxion_messenger_core import vault_rekey as vr
from proxion_messenger_core import vault_transfer as vt
from proxion_messenger_core import vault_unlock as vu
from proxion_messenger_core._store import _sqlcipher
from proxion_messenger_core.data_seal import localstore_wrap_key, sqlcipher_key
from proxion_messenger_core.lifecycle import port_is_free
from proxion_messenger_core.local_store import LocalStore

import test_transfer_bundle as ttb
import test_vault_rekey as tvr
from test_two_phase_unlock import b64u, gateways  # noqa: F401  (fixture)
from test_vault_rekey import vaulted  # noqa: F401  (fixture)

pytestmark = pytest.mark.skipif(not _sqlcipher.available(), reason="sqlcipher3 driver not installed")

HMAC_OUT = ttb.HMAC_OUT
CRED = ttb.CRED
SALT = ttb.SALT
AAGUID = ttb.AAGUID
NEW_KEK = bytes(range(64, 96))   # the new machine's device2 KEK


class Crash(BaseException):
    """Stands in for the process dying."""


@pytest.fixture
def no_hooks():
    yield
    vt._step_hook = None
    vr._step_hook = None


def _header(data: Path, *, now: float | None = None, vault_id: bytes | None = None) -> tb.BundleHeader:
    vid = vault_id if vault_id is not None else ttb._vault_id(data)
    return tb.new_header(vid, vt.TRANSFER_RP_ID, CRED, SALT, AAGUID, now=now)


def _export_line(d2: bytes, tk: bytes, header: tb.BundleHeader, out: Path | None = None) -> str:
    parts = [vt.VERB_EXPORT, b64u(d2), b64u(tk), b64u(gv._canonical(header.to_json()))]
    if out is not None:
        parts.append(b64u(str(out)))
    return " ".join(parts)


def _import_line(bundle: Path, tk: bytes, d2: bytes) -> str:
    return " ".join([vt.VERB_IMPORT, b64u(str(bundle)), b64u(tk), b64u(d2)])


def _export_cmd(data: Path, out: Path, *, d2: bytes = tvr.KEK, header=None):
    header = header or _header(data)
    tk = bytes(gv.transfer_kek(HMAC_OUT, header.vault_id, header.bundle_id))
    cmd = vt.parse_export(_export_line(d2, tk, header, out))
    assert cmd is not None
    return cmd, tk


def _names(d: Path) -> list[str]:
    return sorted(p.name for p in d.iterdir()) if d.exists() else []


# ── command parsing ────────────────────────────────────────────────────────


def test_parse_commands(tmp_path):
    header = tb.new_header(bytes(16), vt.TRANSFER_RP_ID, CRED, SALT, AAGUID)
    k1, k2 = bytes([1]) * 32, bytes([2]) * 32
    cmd = vt.parse_export(_export_line(k1, k2, header))
    assert cmd.device2_kek == k1 and cmd.transfer_kek == k2 and cmd.header == header
    assert cmd.out_path is None
    assert "device2" not in repr(cmd) or "bytearray" not in repr(cmd)
    out = tmp_path / ("x" + tb.SUFFIX)
    assert vt.parse_export(_export_line(k1, k2, header, out)).out_path == out
    bad_exports = [
        _export_line(k1[:31], k2, header),
        _export_line(k1, k2 + b"x", header),
        _export_line(k1, k2, header, Path("relative" + tb.SUFFIX)),
        _export_line(k1, k2, header) + " extra extra",
        f"{vt.VERB_EXPORT} {b64u(k1)} {b64u(k2)} {b64u(b'{}')}",
        # A header in another encoding than the canonical one.
        f"{vt.VERB_EXPORT} {b64u(k1)} {b64u(k2)} "
        + b64u(json.dumps(header.to_json(), sort_keys=True).encode()),
        _export_line(k1, k2, header).replace(vt.VERB_EXPORT, vt.VERB_IMPORT),
        "",
    ]
    for line in bad_exports:
        assert vt.parse_export(line) is None, line

    bundle = tmp_path / "b.proxion-move"
    cmd = vt.parse_import(_import_line(bundle, k1, k2))
    assert cmd.bundle_path == bundle and cmd.transfer_kek == k1 and cmd.device2_kek == k2
    for line in [_import_line(Path("rel.proxion-move"), k1, k2), _import_line(bundle, k1[:5], k2),
                 _import_line(bundle, k1, k2) + " x", f"{vt.VERB_IMPORT} {b64u(str(bundle))}"]:
        assert vt.parse_import(line) is None, line

    bid = gv._b64u(bytes(range(16)))
    assert vt.parse_confirm(f"{vt.VERB_CONFIRM} {bid}") == bid
    for line in [f"{vt.VERB_CONFIRM}", f"{vt.VERB_CONFIRM} {gv._b64u(bytes(15))}",
                 f"{vt.VERB_CONFIRM} {bid} x", f"{vt.VERB_CONFIRM} {bid}=", f"other {bid}"]:
        assert vt.parse_confirm(line) is None, line
    assert vt.is_export_line(" export-transfer a b c") and vt.is_import_line("import-transfer x")
    assert not vt.is_export_line("export-transferx a")


# ── export ─────────────────────────────────────────────────────────────────


def test_export_refusals_change_nothing(vaulted, tmp_path):  # noqa: F811
    data, info = vaulted
    dek = info["dek"]
    out = tmp_path / ("moved" + tb.SUFFIX)
    before = _names(data)

    cmd, _tk = _export_cmd(data, out, d2=bytes(32))
    with pytest.raises(vt.TransferRefused) as err:
        vt.check_export(data, dek, cmd)
    assert err.value.reason == "wrong_key"
    # The KEK opens the vault, but not to the DEK the gateway runs with.
    cmd, _tk = _export_cmd(data, out)
    with pytest.raises(vt.TransferRefused) as err:
        vt.check_export(data, bytes(32), cmd)
    assert err.value.reason == "wrong_key"

    cmd, _tk = _export_cmd(data, out, header=_header(data, vault_id=bytes(16)))
    with pytest.raises(vt.TransferRefused) as err:
        vt.check_export(data, dek, cmd)
    assert err.value.reason == "bad_header"
    cmd, _tk = _export_cmd(data, out, header=_header(data, now=time.time() - 2 * vt.MAX_HEADER_SKEW_S))
    with pytest.raises(vt.TransferRefused) as err:
        vt.check_export(data, dek, cmd)
    assert err.value.reason == "bad_header"

    for bad_out in (data / ("inside" + tb.SUFFIX), tmp_path / "wrong-suffix.bin",
                    tmp_path / "missing" / ("x" + tb.SUFFIX)):
        cmd, _tk = _export_cmd(data, bad_out)
        with pytest.raises(vt.TransferRefused) as err:
            vt.check_export(data, dek, cmd)
        assert err.value.reason == "out_path", bad_out
    out.write_bytes(b"taken")
    cmd, _tk = _export_cmd(data, out)
    with pytest.raises(vt.TransferRefused) as err:
        vt.check_export(data, dek, cmd)
    assert err.value.reason == "out_path"
    out.unlink()

    spool_existed = (data / "spool").exists()
    (data / "spool").mkdir(exist_ok=True)
    (data / "spool" / "item-1").write_bytes(b"x")
    cmd, _tk = _export_cmd(data, out)
    with pytest.raises(vt.TransferRefused) as err:
        vt.check_export(data, dek, cmd)
    assert err.value.reason == "spool_not_drained"
    (data / "spool" / "item-1").unlink()
    if not spool_existed:
        (data / "spool").rmdir()

    vr.stage_dir(data).mkdir()
    with pytest.raises(vt.TransferRefused) as err:
        vt.check_export(data, dek, cmd)
    assert err.value.reason == "busy"
    vr.stage_dir(data).rmdir()

    assert vt.check_export(data, dek, cmd) == out
    assert _names(data) == before
    assert not out.exists()


def test_export_writes_marker_then_bundle(vaulted, tmp_path):  # noqa: F811
    data, info = vaulted
    out = tmp_path / ("moved" + tb.SUFFIX)
    cmd, tk = _export_cmd(data, out)
    result = vt.export_data_dir(data, info["dek"], cmd, vt.check_export(data, info["dek"], cmd))
    assert out.is_file()
    assert vt.is_moved_out(data)
    from proxion_messenger_core.data_seal import DataSealer
    sealer = DataSealer(info["dek"])
    try:
        marker = json.loads(sealer.read(vt.moved_out_path(data), vt.MOVED_OUT_LABEL))
    finally:
        sealer.close()
    assert marker["bundle_id"] == gv._b64u(result.header.bundle_id)
    assert vt.MOVED_OUT_FILE not in result.files
    # The marker never travels: the imported dir would refuse to start.
    opened = tb.open_bundle(out, tk, None, tmp_path / "staging")
    assert not (tmp_path / "staging" / vt.MOVED_OUT_FILE).exists()
    gv.zeroize(opened.dek)
    # Any further export of this data dir is refused.
    cmd2, _tk = _export_cmd(data, tmp_path / ("again" + tb.SUFFIX))
    with pytest.raises(vt.TransferRefused) as err:
        vt.check_export(data, info["dek"], cmd2)
    assert err.value.reason == "busy"


def test_failed_export_removes_the_marker(vaulted, tmp_path, monkeypatch):  # noqa: F811
    data, info = vaulted
    out = tmp_path / ("moved" + tb.SUFFIX)
    cmd, _tk = _export_cmd(data, out)
    path = vt.check_export(data, info["dek"], cmd)

    def boom(*_a, **_k):
        raise tb.TransferBundleError("a file changed while the bundle was written: x")
    monkeypatch.setattr(tb, "write_bundle", boom)
    with pytest.raises(vt.TransferRefused) as err:
        vt.export_data_dir(data, info["dek"], cmd, path)
    assert err.value.reason == "failed"
    assert not vt.is_moved_out(data)
    assert not out.exists()


# ── import ─────────────────────────────────────────────────────────────────


def _import(bundle: Path, tk: bytes, dest: Path, vault_id: bytes, d2: bytes = NEW_KEK):
    cmd = vt.parse_import(_import_line(bundle, tk, d2))
    try:
        return vt.import_bundle(dest, cmd, vault_id=vault_id)
    finally:
        cmd.wipe()


def _assert_fresh(dest: Path) -> None:
    assert set(_names(dest)) <= {"tls"}, _names(dest)


def _assert_imported(dest: Path, info: dict, vault_id: bytes, bundle_id: bytes) -> bytearray:
    vault = gv.read_vault(dest / gv.VAULT_FILE)
    assert gv._vault_id_bytes(vault.vault_id) == vault_id
    assert [s.kind for s in vault.slots] == [gv.KIND_DEVICE2]
    dek = gv.open_vault(dest / gv.VAULT_FILE, kek=NEW_KEK)
    assert bytes(dek) != info["dek"]
    pending = vt.read_pending(dest)
    assert pending == {"bundle_id": gv._b64u(bundle_id), "cred": gv._b64u(CRED),
                       "rp_id": vt.TRANSFER_RP_ID}
    raw = json.loads(vt.pending_path(dest).read_text())
    assert set(raw) == {"bundle_id", "cred", "rp_id", "v"}, "nothing secret in the pending file"
    assert not vt.stage_dir(dest).exists() and not vt.journal_path(dest).exists()
    ttb._assert_opens_moved(dest, dek, info)
    return dek


def test_import_round_trip_under_a_new_key(ttb_bundle, tmp_path):
    out, tk, result, _data, info = ttb_bundle
    dest = tmp_path / "new"
    vid = gv.new_vault_id()
    imported = _import(out, tk, dest, vid)
    assert imported.bundle_id == gv._b64u(result.header.bundle_id)
    dek = _assert_imported(dest, info, vid, result.header.bundle_id)
    assert imported.dek == dek
    # The old DEK opens nothing in the new data dir.
    with pytest.raises(_sqlcipher.WrongKeyError):
        _sqlcipher.connect_encrypted(dest / "proxion.db", sqlcipher_key(info["dek"])).close()
    for p in dest.rglob("*"):
        if p.is_file() and p.read_bytes()[:4] == gv.SEALED_MAGIC:
            for label in tvr.SEALED_LABELS:
                with pytest.raises(gv.VaultError):
                    gv.open_bytes(p.read_bytes(), info["dek"], label)
    assert not gv.spool_binding_ok(gv.read_vault(dest / gv.VAULT_FILE), info["dek"])
    if os.name != "nt":
        assert (dest.stat().st_mode & 0o777) == 0o700


@pytest.fixture
def ttb_bundle(vaulted, tmp_path):  # noqa: F811
    data, info = vaulted
    out = tmp_path / ("moved" + tb.SUFFIX)
    result, kek = ttb._export(data, info, out, now=time.time())
    return out, kek, result, data, info


def test_import_refusals_leave_a_fresh_dir(ttb_bundle, tmp_path):
    out, tk, _result, _data, _info = ttb_bundle
    vid = gv.new_vault_id()
    dest = tmp_path / "new"
    (dest / "tls").mkdir(parents=True)   # the locked launcher's cert is fine
    for bad_tk, reason in ((bytes(32), "bundle"),):
        with pytest.raises(vt.TransferRefused) as err:
            _import(out, bad_tk, dest, vid)
        assert err.value.reason == reason
        _assert_fresh(dest)
    with pytest.raises(vt.TransferRefused) as err:
        _import(tmp_path / ("missing" + tb.SUFFIX), tk, dest, vid)
    assert err.value.reason == "bundle"
    _assert_fresh(dest)

    taken = tmp_path / "taken"
    taken.mkdir()
    (taken / "proxion.db").write_bytes(b"x")
    with pytest.raises(vt.TransferRefused) as err:
        _import(out, tk, taken, vid)
    assert err.value.reason == "not_fresh"
    assert _names(taken) == ["proxion.db"]


def test_import_of_an_expired_bundle(vaulted, tmp_path):  # noqa: F811
    data, info = vaulted
    out = tmp_path / ("old" + tb.SUFFIX)
    _result, tk = ttb._export(data, info, out, now=time.time() - tb.LIFETIME - 10)
    dest = tmp_path / "new"
    with pytest.raises(vt.TransferRefused) as err:
        _import(out, tk, dest, gv.new_vault_id())
    assert err.value.reason == "expired"
    _assert_fresh(dest)


def test_import_rotation_failure_is_a_refusal(ttb_bundle, tmp_path, monkeypatch):
    out, tk, _result, _data, _info = ttb_bundle
    dest = tmp_path / "new"

    def boom(*_a, **_k):
        raise vr.RekeyError("disk full")
    monkeypatch.setattr(vr, "rotate_data_key", boom)
    with pytest.raises(vt.TransferRefused) as err:
        _import(out, tk, dest, gv.new_vault_id())
    assert err.value.reason == "failed"
    _assert_fresh(dest)


IMPORT_STEPS = ["opened", "rotated", "pending-written", "journal-written", "committed"]
REKEY_STEPS = ["vault-staged", "journal-written", "committed", "op0", "stage-removed"]
COMMITTED = {"committed"}


@pytest.mark.parametrize("where,step", [("vt", s) for s in IMPORT_STEPS]
                         + [("vr", s) for s in REKEY_STEPS] + [("vt", "moved:first")])
def test_crash_at_every_import_step(ttb_bundle, tmp_path, no_hooks, where, step):
    out, tk, result, _data, info = ttb_bundle
    dest = tmp_path / "new"
    vid = gv.new_vault_id()
    seen: list[str] = []

    def hook(name: str) -> None:
        seen.append(name)
        if name == step or (step == "moved:first" and name.startswith("moved:")):
            raise Crash(name)
    if where == "vt":
        vt._step_hook = hook
    else:
        vr._step_hook = hook
    with pytest.raises(Crash):
        _import(out, tk, dest, vid)
    vt._step_hook = vr._step_hook = None

    committed = where == "vt" and (step in COMMITTED or step.startswith("moved:"))
    # The next start settles it, and settling again changes nothing.
    state = vt.recover_import(dest)
    assert state == ("finished" if committed else "discarded")
    assert vt.recover_import(dest) is None
    if committed:
        _assert_imported(dest, info, vid, result.header.bundle_id)
    else:
        _assert_fresh(dest)
        # And the import can simply be run again.
        _import(out, tk, dest, vid)
        _assert_imported(dest, info, vid, result.header.bundle_id)


def test_recovery_refuses_what_it_cannot_explain(tmp_path):
    dest = tmp_path / "d"
    vt.stage_dir(dest).mkdir(parents=True)
    (dest / vt.IMPORT_JOURNAL).write_text(json.dumps({"v": 1, "entries": ["proxion.db"]}))
    # Journal, no vault anywhere: refuse rather than guess.
    with pytest.raises(vt.ImportIncompleteError):
        vt.recover_import(dest)
    (dest / gv.VAULT_FILE).write_text("{}")
    (dest / vt.IMPORT_JOURNAL).write_text(json.dumps({"v": 1, "entries": ["../escape"]}))
    with pytest.raises(vt.ImportIncompleteError):
        vt.recover_import(dest)
    (dest / vt.IMPORT_JOURNAL).write_text("not json")
    with pytest.raises(vt.ImportIncompleteError):
        vt.recover_import(dest)


# ── the pending gate ───────────────────────────────────────────────────────


def test_pending_gate_has_no_way_around(tmp_path):
    d = tmp_path / "d"
    d.mkdir()
    assert vt.read_pending(d) is None
    bid = gv._b64u(bytes(range(16)))
    vt.pending_path(d).write_text(json.dumps({"bundle_id": bid, "cred": "x", "rp_id": "r", "v": 1}))
    assert not vt.confirm_deleted(d, gv._b64u(bytes(16)))
    assert not vt.confirm_deleted(d, bid[:-1])
    assert vt.has_pending(d)
    assert vt.confirm_deleted(d, bid)
    assert not vt.has_pending(d)
    # A damaged file still blocks, and no confirmation can match it.
    vt.pending_path(d).write_text("{broken")
    assert vt.read_pending(d) == {"bundle_id": None, "cred": None, "rp_id": None}
    assert not vt.confirm_deleted(d, bid)
    assert vt.has_pending(d)


def test_stdin_lines_after_unlock_reach_the_command_handler(tmp_path):
    import asyncio

    async def run():
        loop = asyncio.get_running_loop()
        ch = vu.StdinCommands(loop)
        gate = vu.LockedGate(tmp_path)
        ch._on_command("pod-password " + b64u("pw"))
        ch._on_command("transfer-confirm-deleted abc")
        ch._on_command("export-transfer early")
        await asyncio.sleep(0)
        # The pod password is taken; the other lines stay queued, in order.
        gate.drain_queued(ch)
        assert gate.pod_password == "pw"
        assert ch.queue.get_nowait() == ("cmd", "transfer-confirm-deleted abc")
        got: list[str] = []
        ch.unlocked(lambda: None, eof_stops=False, command_cb=got.append)
        ch._on_command("export-transfer late")
        return got

    assert asyncio.run(run()) == ["export-transfer early", "export-transfer late"]


# ── the launcher: A exports, B imports ─────────────────────────────────────


def _vault_id_line(g) -> bytes:
    i = g.wait_line(vu.LOCKED_INIT_LINE)
    return gv._unb64u(g.lines[i].split()[-1], min_len=16, max_len=16)


def _history(g, room="room-mv", code="code-mv") -> list[str]:
    url = f"http://127.0.0.1:{g.http_port}/room-history/{room}?code={code}"
    with urllib.request.urlopen(url, timeout=10) as resp:
        return [m["content"] for m in json.loads(resp.read())["messages"]]


def test_gateway_a_exports_and_gateway_b_imports(gateways, tmp_path):  # noqa: F811
    kek_a, kek_b = os.urandom(32), os.urandom(32)
    data_a, data_b = tmp_path / "a", tmp_path / "b"
    out = tmp_path / ("moved" + tb.SUFFIX)

    # A: a vaulted gateway with some history.
    g = gateways(data_a, require_vault=True)
    vid_a = _vault_id_line(g)
    g.send("init-kek " + b64u(kek_a))
    g.wait_line("PROXION_GATEWAY_READY")
    did_a = g.address().split("@", 1)[0]
    assert g.stop() == 0
    dek_a = gv.open_vault(vu.vault_path(data_a), kek=kek_a)
    store = LocalStore(str(data_a / "proxion.db"), db_wrap_key=localstore_wrap_key(dek_a),
                       db_key=sqlcipher_key(dek_a))
    store.save_room("room-mv", "Moved", "code-mv", "", "full", "")
    ts = datetime.now(timezone.utc).isoformat()
    for n in range(3):
        store.save_message(f"mv-{n}", "room-mv", "local_room", "did:key:zA", "A", f"moved {n}", ts)
    store.close()

    g = gateways(data_a)
    g.wait_line(vu.LOCKED_LINE)
    g.send("unlock-kek " + b64u(kek_a))
    g.wait_line("PROXION_GATEWAY_READY")
    g.wait_line("PROXION_SPOOL_DRAINED")
    header = tb.new_header(vid_a, vt.TRANSFER_RP_ID, CRED, SALT, AAGUID)
    tk = bytes(gv.transfer_kek(HMAC_OUT, vid_a, header.bundle_id))
    bid = gv._b64u(header.bundle_id)
    # Without the App Lock + keychain KEK nothing happens, and the gateway runs on.
    g.send(_export_line(os.urandom(32), tk, header, out))
    i = g.wait_line(vt.EXPORT_FAILED_LINE)
    assert g.lines[i] == f"{vt.EXPORT_FAILED_LINE} wrong_key"
    g.send(_export_line(kek_a, tk, header, out).replace(vt.VERB_EXPORT, "export-transfer-x"))
    assert _history(g) == ["moved 0", "moved 1", "moved 2"]
    g.send(_export_line(kek_a, tk, header, out))
    i = g.wait_line(vt.EXPORTED_LINE, timeout=90)
    assert g.lines[i] == f"{vt.EXPORTED_LINE} {bid}"
    assert g.proc.wait(30) == 0
    assert out.is_file() and vt.is_moved_out(data_a)
    assert all(kek_a.hex() not in line and b64u(tk) not in line for line in g.lines)

    # A refuses to start again.
    g = gateways(data_a)
    g.wait_line("PROXION_GATEWAY_ERROR moved_out")
    assert g.proc.wait(30) == 2

    # B: a fresh gateway imports instead of an init.
    g = gateways(data_b, require_vault=True)
    vid_b = _vault_id_line(g)
    g.send(_import_line(out, os.urandom(32), kek_b))
    i = g.wait_line(vt.IMPORT_FAILED_LINE, timeout=60)
    assert g.lines[i] == f"{vt.IMPORT_FAILED_LINE} bundle"
    _assert_fresh(data_b)
    g.send(_import_line(out, tk, kek_b))
    i = g.wait_line(vt.IMPORTED_LINE, timeout=120)
    assert g.lines[i] == f"{vt.IMPORTED_LINE} {bid}"
    g.wait_line(f"{vt.PENDING_LINE} {bid}", start=i)
    # Not online: no port, and a wrong confirmation changes nothing.
    assert port_is_free("127.0.0.1", g.http_port)
    g.send(f"{vt.VERB_CONFIRM} {gv._b64u(bytes(16))}")
    g.wait_line(vt.CONFIRM_FAILED_LINE)
    assert vt.has_pending(data_b)
    assert g.stop() == 0

    # Restarted, B unlocks with its own KEK and still waits.
    g = gateways(data_b)
    g.wait_line(vu.LOCKED_LINE)
    time.sleep(0.3)
    assert port_is_free("127.0.0.1", g.http_port), "no locked listener while pending"
    g.send("unlock-kek " + b64u(kek_a))
    i = g.wait_line(vu.UNLOCK_FAILED_LINE)
    g.send("unlock-kek " + b64u(kek_b))
    j = g.wait_line(f"{vt.PENDING_LINE} {bid}", start=i)
    assert port_is_free("127.0.0.1", g.http_port)
    g.send(f"{vt.VERB_CONFIRM} {bid}")
    g.wait_line(vt.CONFIRMED_LINE, start=j)
    g.wait_line("PROXION_GATEWAY_READY", start=j)
    assert g.address().split("@", 1)[0] == did_a, "B carries A's identity"
    assert _history(g) == ["moved 0", "moved 1", "moved 2"]
    assert g.stop() == 0
    assert not vt.has_pending(data_b)

    vault_b = gv.read_vault(vu.vault_path(data_b))
    assert gv._vault_id_bytes(vault_b.vault_id) == vid_b
    assert [s.kind for s in vault_b.slots] == [gv.KIND_DEVICE2]
    # A's data key opens nothing in B.
    with pytest.raises(_sqlcipher.WrongKeyError):
        _sqlcipher.connect_encrypted(data_b / "proxion.db", sqlcipher_key(dek_a)).close()
    sealed = [p for p in data_b.rglob("*") if p.is_file() and p.read_bytes()[:4] == gv.SEALED_MAGIC]
    assert sealed
    for p in sealed:
        for label in tvr.SEALED_LABELS:
            with pytest.raises(gv.VaultError):
                gv.open_bytes(p.read_bytes(), dek_a, label)

    # B starts normally from now on.
    g = gateways(data_b)
    g.wait_line(vu.LOCKED_LINE)
    g.send("unlock-kek " + b64u(kek_b))
    g.wait_line("PROXION_GATEWAY_READY")
    assert not any(line.startswith(vt.PENDING_LINE) for line in g.lines)
    assert g.stop() == 0


@pytest.mark.parametrize("step,committed", [("journal-written", False), ("committed", True)])
def test_launcher_settles_a_crashed_import(gateways, ttb_bundle, tmp_path, no_hooks,  # noqa: F811
                                           step, committed):
    out, tk, result, _data, _info = ttb_bundle
    dest = tmp_path / "new"
    vid = gv.new_vault_id()

    def hook(name):
        if name == step:
            raise Crash(name)
    vt._step_hook = hook
    with pytest.raises(Crash):
        _import(out, tk, dest, vid)
    vt._step_hook = None

    g = gateways(dest, require_vault=True)
    if not committed:
        g.wait_line(vu.LOCKED_INIT_LINE)
        assert not vt.stage_dir(dest).exists() and not vt.journal_path(dest).exists()
        assert not (dest / gv.VAULT_FILE).exists()
    else:
        g.wait_line(vu.LOCKED_LINE)
        assert not vt.stage_dir(dest).exists()
        g.send("unlock-kek " + b64u(NEW_KEK))
        g.wait_line(f"{vt.PENDING_LINE} {gv._b64u(result.header.bundle_id)}")
        assert port_is_free("127.0.0.1", g.http_port)
    assert g.stop() == 0
