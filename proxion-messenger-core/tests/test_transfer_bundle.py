"""Moved data dir bundles (transfer_bundle) and the transfer KEK.

The data dir is the vaulted fixture of test_vault_rekey: a real gateway data
dir converted to the vault, with a sealed log, a partial download, a spool
key, a quarantined spool and a file nobody knows.
"""
from __future__ import annotations

import json
import os
import stat
import struct
from datetime import datetime, timezone
from pathlib import Path

import pytest

from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core import transfer_bundle as tb
from proxion_messenger_core import vault_rekey as vr
from proxion_messenger_core._gateway_pod import POD_CREDS_LABEL
from proxion_messenger_core._store import _sqlcipher
from proxion_messenger_core.blocklist import Blocklist
from proxion_messenger_core.data_seal import DataSealer, localstore_wrap_key, sqlcipher_key
from proxion_messenger_core.keyfiles import load_or_create_agent_keys
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.outbox import Outbox
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.revocation import RevocationList
from proxion_messenger_core.stash import SimpleStash

import test_vault_migrate as tvm
import test_vault_rekey as tvr
from test_vault_rekey import vaulted  # noqa: F401  (fixture)

VECTORS = Path(__file__).parent / "vectors" / "transfer_kek.json"
HMAC_OUT = bytes(range(1, 33))
RP_ID = "proxion-transfer"
CRED = b"\x5a" * 64
SALT = bytes(range(100, 132))
AAGUID = bytes(range(16))
KEK2 = tvr.KEK2
NOW = 1_800_000_000


# ── the transfer KEK ───────────────────────────────────────────────────────


def test_transfer_kek_vectors():
    doc = json.loads(VECTORS.read_text())
    assert doc["info"] == gv.TRANSFER_KEK_INFO.decode()
    assert len(doc["vectors"]) >= 3
    for v in doc["vectors"]:
        h, vid, bid = (bytes.fromhex(v[k]) for k in ("hmac_out", "vault_id", "bundle_id"))
        assert gv.transfer_kek(h, vid, bid).hex() == v["kek"], v["name"]
        assert gv.transfer_kek(h, gv._b64u(vid), bid).hex() == v["kek"]


def test_transfer_kek_rejects_bad_lengths():
    with pytest.raises(gv.VaultPolicyError):
        gv.transfer_kek(b"\x00" * 31, bytes(16), bytes(16))
    with pytest.raises(gv.VaultPolicyError):
        gv.transfer_kek(bytes(32), bytes(15), bytes(16))
    with pytest.raises(gv.VaultPolicyError):
        gv.transfer_kek(bytes(32), bytes(16), bytes(17))


# ── the bundle vault ───────────────────────────────────────────────────────


def test_bundle_vault_holds_one_transfer_slot_only():
    dek = gv.new_dek()
    kek = bytes([9]) * 32
    vid = gv.new_vault_id()
    raw = gv.transfer_vault_bytes(vid, gv.transfer_slot(kek, CRED, NOW + 60), dek)
    with pytest.raises(gv.VaultError):
        gv.parse_vault(raw)  # never a live vault
    got, vault = gv.open_transfer_vault(raw, kek, now=NOW)
    assert got == dek and [s.kind for s in vault.slots] == ["transfer"]
    with pytest.raises(gv.VaultError):
        gv.open_transfer_vault(raw, bytes([8]) * 32, now=NOW)
    with pytest.raises(gv.VaultError):
        gv.open_transfer_vault(raw, kek, now=NOW + 60)
    with pytest.raises(gv.VaultPolicyError):
        gv.transfer_vault_bytes(vid, gv.device2_slot(kek), dek)
    # A vault that also holds a device2 slot is not a bundle vault.
    mixed = gv._build(gv._b64u(vid), [gv.transfer_slot(kek, CRED), gv.device2_slot(kek)], dek).to_bytes()
    with pytest.raises(gv.VaultError):
        gv.open_transfer_vault(mixed, kek, now=NOW)


# ── helpers ────────────────────────────────────────────────────────────────


def _checkpoint(data: Path, dek) -> None:
    conn = _sqlcipher.connect_encrypted(data / "proxion.db", sqlcipher_key(dek))
    try:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        conn.close()
    for side in ("proxion.db-wal", "proxion.db-journal"):
        p = data / side
        if p.exists() and p.stat().st_size == 0:
            p.unlink()


def _vault_id(data: Path) -> bytes:
    return gv._vault_id_bytes(gv.read_vault(data / gv.VAULT_FILE).vault_id)


def _export(data: Path, info: dict, out: Path, *, now: float = NOW):
    dek = info["dek"]
    _checkpoint(data, dek)
    header = tb.new_header(_vault_id(data), RP_ID, CRED, SALT, AAGUID, now=now)
    kek = gv.transfer_kek(HMAC_OUT, header.vault_id, header.bundle_id)
    result = tb.write_bundle(data, dek, kek, header, out)
    return result, bytes(kek)


@pytest.fixture
def bundle(vaulted, tmp_path):  # noqa: F811
    data, info = vaulted
    out = tmp_path / ("moved" + tb.SUFFIX)
    result, kek = _export(data, info, out)
    return out, kek, result, data, info


def _records(path: Path) -> tuple[bytes, list[bytes]]:
    raw = path.read_bytes()
    n = struct.unpack(">I", raw[5:9])[0]
    prefix, body = raw[:9 + n], raw[9 + n:]
    return prefix, [body[i:i + tb.RECORD_LEN] for i in range(0, len(body), tb.RECORD_LEN)]


def _refused(path: Path, kek: bytes, staging: Path, *, now: float = NOW + 10, exc=tb.TransferBundleError):
    with pytest.raises(exc) as err:
        tb.open_bundle(path, kek, now, staging)
    assert not staging.exists() or not any(staging.iterdir())
    return err


def _assert_opens_moved(data: Path, dek, info: dict) -> None:
    """What travels in a bundle opens under ``dek`` with the data intact."""
    ident, _store_key = load_or_create_agent_keys(data, vault_dek=dek)
    assert tvm._raw(ident) == info["identity"]
    store = LocalStore(str(data / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                       db_key=sqlcipher_key(dek))
    try:
        got = [m["content"] for m in store.get_messages_by_ids(info["message_ids"])]
        assert sorted(got) == sorted([f"{tvm.MARK} first", f"{tvm.MARK} second"])
        assert tvm.OWNER_DID in [d["did"] for d in store.list_owner_devices()]
    finally:
        store.close()
    sealer = DataSealer(dek)
    try:
        assert [i.message.content for i in Outbox(str(data / "outbox"), sealer=sealer).get_items()] == [tvm.MARK]
        assert {tvm.BLOCKED, tvr.BLOCKED_LATE} <= Blocklist(str(data / "blocklist.json"), sealer=sealer).blocked_webids
        assert SimpleStash(data / "stash", sealer=sealer).get_sync("invites/inv-1.json") == tvm.MARK_B
        assert json.loads(sealer.read(data / "pod_creds.json", POD_CREDS_LABEL))["client_secret"] == tvm.MARK
        assert ReadState.load(data / "readstate.json", sealer=sealer).last_read("thread-" + tvm.MARK) == "m1"
        assert RevocationList.load(str(data / "revocation.json"), sealer=sealer).is_revoked(
            tvm.MARK, datetime.now(timezone.utc))
    finally:
        sealer.close()


# ── round trip ─────────────────────────────────────────────────────────────


def test_round_trip(bundle, tmp_path):
    out, kek, result, data, info = bundle
    assert result.header.expires - result.header.created == 7 * 24 * 3600
    assert "proxion.db" in result.files and "identity.key" in result.files
    assert "inbound.keys" in result.files  # sealed under the DEK: it moves with the bundle
    assert "notes.txt" in result.skipped
    for rel in result.files:
        top = rel.split("/")[0]
        assert top not in tb.EXCLUDED_DIRS and top not in tb.EXCLUDED_FILES, rel
    assert tb.read_header(out) == result.header
    staging = tmp_path / "staging"
    opened = tb.open_bundle(out, kek, NOW + 10, staging)
    assert opened.dek == bytearray(info["dek"])
    assert sorted(opened.files) == sorted(result.files)
    for rel in result.files:
        assert (staging / rel).read_bytes() == (data / rel).read_bytes(), rel
    assert not (staging / "tls").exists() and not (staging / "logs").exists()
    assert not (staging / "downloads").exists() and not (staging / "spool.tampered").exists()
    assert not (staging / "spool.key").exists()
    # The staged vault is the bundle vault: one transfer slot, nothing else.
    vault = gv.read_vault(staging / gv.VAULT_FILE, allow_transfer_only=True)
    assert [s.kind for s in vault.slots] == ["transfer"] and vault.spool is None
    _assert_opens_moved(staging, opened.dek, info)


@pytest.mark.skipif(not hasattr(os, "getuid"), reason="POSIX modes")
def test_staged_modes_are_owner_only(bundle, tmp_path):
    out, kek, _result, _data, _info = bundle
    staging = tmp_path / "staging"
    tb.open_bundle(out, kek, NOW, staging)
    assert stat.S_IMODE(out.stat().st_mode) == 0o600
    for p in [staging, *staging.rglob("*")]:
        assert stat.S_IMODE(p.lstat().st_mode) == (0o700 if p.is_dir() else 0o600), p


def test_no_device2_or_passphrase_slot_in_the_bundle(bundle):
    out, kek, result, data, _info = bundle
    with open(out, "rb") as fh:
        steps = tb._sections(fh, kek, NOW)
        next(steps)
        next(steps)
        inner = next(steps)
    doc = json.loads(inner)
    assert [s["kind"] for s in doc["slots"]] == ["transfer"] and "spool" not in doc
    assert doc["slots"][0]["cred"] == gv._b64u(CRED)
    assert doc["slots"][0]["exp"] == result.header.expires
    live = gv.read_vault(data / gv.VAULT_FILE)
    raw = out.read_bytes()
    for s in live.slots:
        assert gv._b64u(s.ct).encode() not in inner and s.ct not in raw


def test_full_chain_import_rotation_locks_out_the_old_dek(bundle, tmp_path):
    out, kek, _result, _data, info = bundle
    staging = tmp_path / "staging"
    opened = tb.open_bundle(out, kek, NOW, staging)
    new_id = gv.new_vault_id()
    new_kek = gv.derive_device2_kek(bytes([1]) * 32, bytes([2]) * 32, new_id)
    rotated = vr.rotate_data_key(staging, opened.dek, gv.device2_slot(new_kek), vault_id=new_id)
    old = info["dek"]
    assert bytes(rotated.dek) != old
    vault = gv.read_vault(staging / gv.VAULT_FILE)  # a live vault again
    assert gv._vault_id_bytes(vault.vault_id) == new_id
    assert [s.kind for s in vault.slots] == ["device2"]
    assert gv.open_vault(staging / gv.VAULT_FILE, kek=new_kek) == rotated.dek
    _assert_opens_moved(staging, rotated.dek, info)
    with pytest.raises(_sqlcipher.WrongKeyError):
        _sqlcipher.connect_encrypted(staging / "proxion.db", sqlcipher_key(old)).close()
    for p in staging.rglob("*"):
        if p.is_file() and p.read_bytes()[:4] == gv.SEALED_MAGIC:
            for label in tvr.SEALED_LABELS:
                with pytest.raises(gv.VaultError):
                    gv.open_bytes(p.read_bytes(), old, label)
    with pytest.raises(gv.VaultError):
        gv.open_vault(staging / gv.VAULT_FILE, kek=kek, kind=gv.KIND_TRANSFER)


# ── refusals ───────────────────────────────────────────────────────────────


def test_wrong_kek(bundle, tmp_path):
    out, _kek, *_ = bundle
    _refused(out, bytes([3]) * 32, tmp_path / "staging")
    # The right fob output over another bundle id is another KEK.
    hdr = tb.read_header(out)
    other = gv.transfer_kek(HMAC_OUT, hdr.vault_id, bytes(16))
    _refused(out, bytes(other), tmp_path / "staging")


def test_expired(bundle, tmp_path):
    out, kek, result, *_ = bundle
    _refused(out, kek, tmp_path / "s1", now=result.header.expires, exc=tb.BundleExpiredError)
    _refused(out, kek, tmp_path / "s2", now=result.header.expires + 86400, exc=tb.BundleExpiredError)
    tb.open_bundle(out, kek, result.header.expires - 1, tmp_path / "s3")


def test_tampered_header_byte(bundle, tmp_path):
    out, kek, *_ = bundle
    raw = bytearray(out.read_bytes())
    i = raw.find(RP_ID.encode())
    for pos, val in ((i, ord("q")), (4, 2), (5, raw[5] ^ 1)):
        bad = bytearray(raw)
        bad[pos] = val
        p = tmp_path / f"bad{pos}{tb.SUFFIX}"
        p.write_bytes(bad)
        _refused(p, kek, tmp_path / f"s{pos}")
    # Re-encoding the header with the same values but not canonically.
    n = struct.unpack(">I", raw[5:9])[0]
    body = json.dumps(json.loads(raw[9:9 + n]), sort_keys=True).encode()
    p = tmp_path / ("spaced" + tb.SUFFIX)
    p.write_bytes(raw[:5] + struct.pack(">I", len(body)) + body + raw[9 + n:])
    _refused(p, kek, tmp_path / "spaced")


def test_header_fields_must_match_the_slot(vaulted, tmp_path, monkeypatch):  # noqa: F811
    """A header edited consistently is caught by the AAD; a vault with
    another credential id is caught by the cross-check."""
    data, info = vaulted
    real = gv.transfer_vault_bytes
    monkeypatch.setattr(gv, "transfer_vault_bytes", lambda vid, spec, dek: real(
        vid, gv.transfer_slot(spec.kek, b"another-cred", spec.expires), dek))
    out = tmp_path / ("x" + tb.SUFFIX)
    _result, kek = _export(data, info, out)
    monkeypatch.setattr(gv, "transfer_vault_bytes", real)
    _refused(out, kek, tmp_path / "staging")


def test_swapped_chunks(bundle, tmp_path):
    out, kek, *_ = bundle
    prefix, recs = _records(out)
    assert len(recs) >= 3
    swapped = tmp_path / ("swap" + tb.SUFFIX)
    swapped.write_bytes(prefix + recs[1] + recs[0] + b"".join(recs[2:]))
    _refused(swapped, kek, tmp_path / "s1")
    dup = tmp_path / ("dup" + tb.SUFFIX)
    dup.write_bytes(prefix + recs[0] + b"".join(recs))
    _refused(dup, kek, tmp_path / "s2")


def test_truncated_stream(bundle, tmp_path):
    out, kek, *_ = bundle
    prefix, recs = _records(out)
    for name, body in (("nofinal", b"".join(recs[:-1])), ("half", b"".join(recs)[:-100]),
                       ("onlyfirst", recs[0]), ("empty", b"")):
        p = tmp_path / (name + tb.SUFFIX)
        p.write_bytes(prefix + body)
        _refused(p, kek, tmp_path / name)
    p = tmp_path / ("cut" + tb.SUFFIX)
    p.write_bytes(prefix[:-3])
    _refused(p, kek, tmp_path / "cut")


def test_extra_trailing_data(bundle, tmp_path):
    out, kek, *_ = bundle
    raw = out.read_bytes()
    _prefix, recs = _records(out)
    for name, extra in (("byte", b"\x00"), ("block", b"\x00" * 40), ("record", recs[0]),
                        ("final", recs[-1])):
        p = tmp_path / (name + tb.SUFFIX)
        p.write_bytes(raw + extra)
        _refused(p, kek, tmp_path / name)


def test_manifest_mac_mismatch(vaulted, tmp_path, monkeypatch):  # noqa: F811
    data, info = vaulted
    real = tb._manifest_mac
    monkeypatch.setattr(tb, "_manifest_mac", lambda dek, m: real(bytes([5]) * 32, m))
    out = tmp_path / ("mac" + tb.SUFFIX)
    _result, kek = _export(data, info, out)
    monkeypatch.setattr(tb, "_manifest_mac", real)
    _refused(out, kek, tmp_path / "staging")


@pytest.mark.parametrize("bad", [
    ["../escape.bin"], ["/abs/escape.bin"], ["a/../../escape.bin"], ["a\\..\\escape.bin"],
    ["./identity.key"], ["tls/key.pem"], ["gateway-vault.json"], ["spool/item"],
    ["x.bin", "x.bin"], ["d", "d/inner"], ["d/inner", "d"], ["C:/escape.bin"],
])
def test_manifest_with_bad_paths(vaulted, tmp_path, monkeypatch, bad):  # noqa: F811
    data, info = vaulted
    src = data / "identity.key"
    monkeypatch.setattr(tb, "_collect", lambda _d: ([(rel, src) for rel in bad], []))
    out = tmp_path / ("paths" + tb.SUFFIX)
    _result, kek = _export(data, info, out)
    staging = tmp_path / "deep" / "staging"
    staging.parent.mkdir()
    _refused(out, kek, staging)
    assert sorted(p.name for p in tmp_path.iterdir()) == sorted(["data", "deep", out.name])
    assert list(staging.parent.iterdir()) == []


def test_symlinks_in_the_data_dir_are_not_followed(vaulted, tmp_path):  # noqa: F811
    data, info = vaulted
    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "secret.bin"
    secret.write_bytes(gv.SEALED_MAGIC + b"outside the data dir")
    (outside / "inner.json").write_bytes(gv.SEALED_MAGIC + b"also outside")
    try:
        (data / "stash" / "link.bin").symlink_to(secret)
        (data / "linkdir").symlink_to(outside, target_is_directory=True)
        (data / "outbox" / "linkdir").symlink_to(outside, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks not available")
    out = tmp_path / ("links" + tb.SUFFIX)
    result, kek = _export(data, info, out)
    assert not any("link" in rel for rel in result.files)
    assert {"stash/link.bin", "linkdir", "outbox/linkdir"} <= set(result.skipped)
    raw = out.read_bytes()
    assert b"outside the data dir" not in raw
    opened = tb.open_bundle(out, kek, NOW, tmp_path / "staging")
    assert not any("link" in rel for rel in opened.files)
    assert not any(p.is_symlink() for p in (tmp_path / "staging").rglob("*"))


def test_staging_dir_rules(bundle, tmp_path):
    out, kek, *_ = bundle
    busy = tmp_path / "busy"
    busy.mkdir()
    (busy / "keep.txt").write_text("mine")
    with pytest.raises(tb.TransferBundleError):
        tb.open_bundle(out, kek, NOW, busy)
    assert (busy / "keep.txt").read_text() == "mine"
    # A wrong key never touches a busy staging dir either.
    with pytest.raises(tb.TransferBundleError):
        tb.open_bundle(out, bytes(32), NOW, busy)
    assert [p.name for p in busy.iterdir()] == ["keep.txt"]
    empty = tmp_path / "empty"
    empty.mkdir()
    tb.open_bundle(out, kek, NOW, empty)
    assert (empty / "proxion.db").exists()


def test_failure_after_writing_files_cleans_up(bundle, tmp_path):
    out, kek, *_ = bundle
    prefix, recs = _records(out)
    p = tmp_path / ("late" + tb.SUFFIX)
    bad_last = bytearray(recs[-1])
    bad_last[-1] ^= 1
    p.write_bytes(prefix + b"".join(recs[:-1]) + bytes(bad_last))
    empty = tmp_path / "empty"
    empty.mkdir()
    _refused(p, kek, empty)
    assert empty.is_dir() and not any(empty.iterdir())
    _refused(p, kek, tmp_path / "fresh")
    assert not (tmp_path / "fresh").exists()


def test_export_refusals(vaulted, tmp_path):  # noqa: F811
    data, info = vaulted
    dek = info["dek"]
    _checkpoint(data, dek)
    vid = _vault_id(data)
    header = tb.new_header(vid, RP_ID, CRED, SALT, AAGUID, now=NOW)
    kek = gv.transfer_kek(HMAC_OUT, vid, header.bundle_id)
    target = tmp_path / ("x" + tb.SUFFIX)
    # Wrong DEK.
    with pytest.raises(tb.TransferBundleError):
        tb.write_bundle(data, bytes(32), kek, header, target)
    # A header for another vault.
    other = tb.new_header(gv.new_vault_id(), RP_ID, CRED, SALT, AAGUID, now=NOW)
    with pytest.raises(tb.TransferBundleError):
        tb.write_bundle(data, dek, kek, other, target)
    # Never overwrites.
    target.write_bytes(b"keep")
    with pytest.raises(tb.TransferBundleError):
        tb.write_bundle(data, dek, kek, header, target)
    assert target.read_bytes() == b"keep"
    target.unlink()
    # An unwritten WAL.
    (data / "proxion.db-wal").write_bytes(b"pending")
    with pytest.raises(tb.TransferBundleError):
        tb.write_bundle(data, dek, kek, header, target)
    (data / "proxion.db-wal").unlink()
    # A spool that is not drained.
    spool = data / "spool"
    spool.mkdir(exist_ok=True)
    (spool / "item-1").write_bytes(b"sealed delivery")
    with pytest.raises(tb.TransferBundleError):
        tb.write_bundle(data, dek, kek, header, target)
    (spool / "item-1").unlink()
    # An unfinished rotation.
    (data / vr.STAGE_DIR).mkdir()
    with pytest.raises(tb.TransferBundleError):
        tb.write_bundle(data, dek, kek, header, target)
    (data / vr.STAGE_DIR).rmdir()
    assert not target.exists()
    assert not [p for p in tmp_path.iterdir() if p.name.endswith(".tmp")]
    tb.write_bundle(data, dek, kek, header, target)


def test_header_rules():
    vid = gv.new_vault_id()
    h = tb.new_header(vid, RP_ID, CRED, SALT, AAGUID, now=NOW)
    assert h.expires == NOW + tb.LIFETIME and len(h.bundle_id) == 16
    assert h != tb.new_header(vid, RP_ID, CRED, SALT, AAGUID, now=NOW)  # fresh bundle id
    for kwargs in ({"rp_id": ""}, {"rp_id": "has space"}, {"credential_id": b""},
                   {"salt": bytes(31)}, {"aaguid": bytes(15)}):
        args = {"rp_id": RP_ID, "credential_id": CRED, "salt": SALT, "aaguid": AAGUID, **kwargs}
        with pytest.raises(gv.VaultPolicyError):
            tb.new_header(vid, args["rp_id"], args["credential_id"], args["salt"], args["aaguid"], now=NOW)
    from dataclasses import replace
    with pytest.raises(gv.VaultPolicyError):
        replace(h, expires=h.created + tb.LIFETIME + 1).prefix()
    with pytest.raises(gv.VaultPolicyError):
        replace(h, expires=h.created).prefix()


def test_extra_plaintext_after_the_last_file(vaulted, tmp_path, monkeypatch):  # noqa: F811
    """A validly sealed stream that carries more than the manifest lists."""
    data, info = vaulted
    real_close = tb._ChunkWriter.close

    def close(self):
        self.write(b"smuggled")
        real_close(self)

    monkeypatch.setattr(tb._ChunkWriter, "close", close)
    out = tmp_path / ("extra" + tb.SUFFIX)
    _result, kek = _export(data, info, out)
    monkeypatch.setattr(tb._ChunkWriter, "close", real_close)
    _refused(out, kek, tmp_path / "staging")
