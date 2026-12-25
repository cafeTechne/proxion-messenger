"""Gateway vault: slots, strict parsing, transfer consumption, rekey, sealed files."""

from __future__ import annotations

import json
import os
import stat
import time

import pytest

from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core.gateway_vault import VaultError, VaultPolicyError


@pytest.fixture
def fast_argon2(monkeypatch):
    """Cheap Argon2id for creation and parsing (test mode only)."""
    for name, value in {
        "ARGON2_MEMORY_KIB": 64, "ARGON2_ITERATIONS": 2, "ARGON2_LANES": 1,
        "MIN_ARGON2_MEMORY_KIB": 8, "MIN_ARGON2_ITERATIONS": 1, "MIN_ARGON2_LANES": 1,
    }.items():
        monkeypatch.setattr(gv, name, value)


@pytest.fixture
def vpath(tmp_path):
    return tmp_path / gv.VAULT_FILE


def _kek(n: int = 1) -> bytes:
    return bytes([n]) * 32


def _load(path):
    return json.loads(path.read_text())


def _dump(path, doc):
    path.write_text(json.dumps(doc))


def _assert_uniform(exc: pytest.ExceptionInfo) -> None:
    assert type(exc.value) is VaultError
    assert str(exc.value) == "gateway vault cannot be opened"


# ── round trips ────────────────────────────────────────────────────────────


def test_device2_round_trip(vpath):
    kek = gv.derive_device2_kek(_kek(1), _kek(2), "A" * 22)
    assert isinstance(kek, bytearray) and len(kek) == 32
    vault, dek = gv.create_vault(vpath, gv.device2_slot(bytes(kek)))
    assert isinstance(dek, bytearray) and len(dek) == 32
    # derive with the real vault id and add it as a second slot
    real = gv.derive_device2_kek(_kek(1), _kek(2), vault.vault_id)
    gv.add_slot(vpath, gv.device2_slot(real), kek=kek)
    assert gv.open_vault(vpath, kek=real) == dek
    assert gv.open_vault(vpath, kek=kek, kind="device2") == dek
    doc = _load(vpath)
    assert set(doc) == {"@type", "v", "vault_id", "slots"}
    assert doc["@type"] == "ProxionGatewayVault" and doc["v"] == 1


def test_device2_kek_needs_both_factors():
    vid = gv._b64u(b"\x07" * 16)
    a = gv.derive_device2_kek(_kek(1), _kek(2), vid)
    assert a != gv.derive_device2_kek(_kek(1), _kek(3), vid)
    assert a != gv.derive_device2_kek(_kek(4), _kek(2), vid)
    assert a != gv.derive_device2_kek(_kek(1), _kek(2), gv._b64u(b"\x08" * 16))
    assert a == gv.derive_device2_kek(_kek(1), _kek(2), b"\x07" * 16)
    with pytest.raises(VaultPolicyError):
        gv.derive_device2_kek(b"short", _kek(2), vid)


def test_passphrase_round_trip(vpath, fast_argon2):
    _vault, dek = gv.create_vault(vpath, [gv.device2_slot(_kek()), gv.passphrase_slot("correct horse")])
    assert gv.open_vault(vpath, passphrase="correct horse") == dek
    assert gv.open_vault(vpath, passphrase=b"correct horse", kind="passphrase") == dek
    slot = [s for s in _load(vpath)["slots"] if s["kind"] == "passphrase"][0]
    assert (slot["m"], slot["t"], slot["p"]) == (64, 2, 1)


def test_passphrase_nfc_normalized(vpath, fast_argon2):
    _vault, dek = gv.create_vault(vpath, gv.passphrase_slot("caf\u00e9"))
    assert gv.open_vault(vpath, passphrase="cafe\u0301") == dek


def test_transfer_round_trip_and_consume(vpath):
    cred = b"\x11" * 64
    vault, dek = gv.create_vault(vpath, [gv.device2_slot(_kek(1)),
                                         gv.transfer_slot(_kek(9), cred, int(time.time()) + 600)])
    [(sid, got_cred, exp)] = gv.read_vault(vpath).transfer_credentials()
    assert got_cred == cred and exp is not None
    # a transfer KEK does not open without kind="transfer"
    with pytest.raises(VaultError) as e:
        gv.open_vault(vpath, kek=_kek(9))
    _assert_uniform(e)
    got, opened = gv.open_vault_slot(vpath, kek=_kek(9), kind="transfer")
    assert got == dek and opened == sid
    gv.consume_transfer_slot(vpath, sid)
    with pytest.raises(VaultError) as e:
        gv.open_vault(vpath, kek=_kek(9), kind="transfer")
    _assert_uniform(e)
    assert gv.read_vault(vpath).transfer_credentials() == []
    assert gv.open_vault(vpath, kek=_kek(1)) == dek


def test_consume_only_transfer_slots(vpath):
    vault, _dek = gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.device2_slot(_kek(2))])
    with pytest.raises(VaultPolicyError):
        gv.consume_transfer_slot(vpath, vault.slots[0].id)


def test_expired_transfer_refused(vpath):
    _vault, dek = gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.transfer_slot(_kek(9), b"c", 1000)])
    assert gv.open_vault(vpath, kek=_kek(9), kind="transfer", now=999) == dek
    for now in (1000, 5000):
        with pytest.raises(VaultError) as e:
            gv.open_vault(vpath, kek=_kek(9), kind="transfer", now=now)
        _assert_uniform(e)
    with pytest.raises(VaultError):
        gv.open_vault(vpath, kek=_kek(9), kind="transfer")  # real clock, long past


def test_transfer_without_expiry_omits_field(vpath):
    gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.transfer_slot(_kek(9), b"c")])
    slot = [s for s in _load(vpath)["slots"] if s["kind"] == "transfer"][0]
    assert "exp" not in slot


# ── wrong secrets ──────────────────────────────────────────────────────────


def test_wrong_kek_and_passphrase(vpath, fast_argon2):
    gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.passphrase_slot("pw")])
    cases = [
        dict(kek=_kek(2)), dict(passphrase="PW"), dict(kek=b"short"), dict(),
        dict(kek=_kek(1), kind="passphrase"), dict(passphrase="pw", kind="device2"),
        dict(kek=_kek(1), kind="bogus"), dict(passphrase=""),
    ]
    for kwargs in cases:
        with pytest.raises(VaultError) as e:
            gv.open_vault(vpath, **kwargs)
        _assert_uniform(e)


def test_missing_file_is_uniform(tmp_path):
    with pytest.raises(VaultError) as e:
        gv.open_vault(tmp_path / "nope.json", kek=_kek())
    _assert_uniform(e)


# ── tampering ──────────────────────────────────────────────────────────────


def _tamper_fails(vpath, mutate, **open_kwargs):
    doc = _load(vpath)
    mutate(doc)
    _dump(vpath, doc)
    with pytest.raises(VaultError) as e:
        gv.open_vault(vpath, **open_kwargs)
    _assert_uniform(e)


def test_tampered_vault_id(vpath):
    gv.create_vault(vpath, gv.device2_slot(_kek()))
    _tamper_fails(vpath, lambda d: d.update(vault_id=gv._b64u(b"\x00" * 16)), kek=_kek())


def test_tampered_slot_id(vpath):
    gv.create_vault(vpath, gv.device2_slot(_kek()))
    _tamper_fails(vpath, lambda d: d["slots"][0].update(id=gv._b64u(b"\x00" * 16)), kek=_kek())


def test_tampered_kind(vpath):
    gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.transfer_slot(_kek(9), b"cred")])

    def relabel(doc):
        slot = [s for s in doc["slots"] if s["kind"] == "transfer"][0]
        slot["kind"] = "device2"
        del slot["cred"]

    # A transfer slot relabelled device2 must not open as a reusable slot.
    _tamper_fails(vpath, relabel, kek=_kek(9))


def test_tampered_transfer_expiry(vpath):
    gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.transfer_slot(_kek(9), b"c", 1000)])
    _tamper_fails(vpath, lambda d: d["slots"][1].update(exp=2**40), kek=_kek(9), kind="transfer", now=2000)


def test_dropped_transfer_expiry(vpath):
    gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.transfer_slot(_kek(9), b"c", 1000)])
    _tamper_fails(vpath, lambda d: d["slots"][1].pop("exp"), kek=_kek(9), kind="transfer", now=2000)


def test_tampered_ciphertext_and_nonce(vpath):
    gv.create_vault(vpath, gv.device2_slot(_kek()))
    doc = _load(vpath)
    ct = bytearray(gv._unb64u(doc["slots"][0]["ct"], min_len=48, max_len=48))
    ct[0] ^= 1
    _tamper_fails(vpath, lambda d: d["slots"][0].update(ct=gv._b64u(ct)), kek=_kek())


def test_lowered_argon2_params_fail_by_aad(vpath, fast_argon2):
    gv.create_vault(vpath, gv.passphrase_slot("pw"))
    # t=2 stored; t=1 is still above the test-mode minimum, so only the AAD stops it
    _tamper_fails(vpath, lambda d: d["slots"][0].update(t=1), passphrase="pw")


def test_low_argon2_params_rejected_in_production(vpath, fast_argon2, monkeypatch):
    _vault, dek = gv.create_vault(vpath, gv.passphrase_slot("pw"))
    assert gv.open_vault(vpath, passphrase="pw") == dek  # test mode accepts
    for name, value in {"MIN_ARGON2_MEMORY_KIB": 64 * 1024, "MIN_ARGON2_ITERATIONS": 3,
                        "MIN_ARGON2_LANES": 1}.items():
        monkeypatch.setattr(gv, name, value)
    with pytest.raises(VaultError) as e:
        gv.open_vault(vpath, passphrase="pw")
    _assert_uniform(e)
    # creation below the minimum is refused too
    with pytest.raises(VaultPolicyError):
        gv.create_vault(vpath.with_name("other.json"), gv.passphrase_slot("pw"))


def test_production_constants():
    assert (gv.ARGON2_MEMORY_KIB, gv.ARGON2_ITERATIONS, gv.ARGON2_LANES) == (65536, 3, 1)
    assert (gv.MIN_ARGON2_MEMORY_KIB, gv.MIN_ARGON2_ITERATIONS, gv.MIN_ARGON2_LANES) == (65536, 3, 1)


def test_production_cost_round_trip(vpath):
    _vault, dek = gv.create_vault(vpath, gv.passphrase_slot("real cost"))
    slot = _load(vpath)["slots"][0]
    assert (slot["m"], slot["t"], slot["p"]) == (65536, 3, 1)
    assert gv.open_vault(vpath, passphrase="real cost") == dek


def test_oversized_argon2_params_rejected(vpath, fast_argon2):
    gv.create_vault(vpath, gv.passphrase_slot("pw"))
    _tamper_fails(vpath, lambda d: d["slots"][0].update(m=2**40), passphrase="pw")


# ── strict parser ──────────────────────────────────────────────────────────


@pytest.mark.parametrize("mutate", [
    lambda d: d.update(extra=1),
    lambda d: d["slots"][0].update(extra=1),
    lambda d: d.update(v=2),
    lambda d: d.update(v=True),
    lambda d: d.update(v="1"),
    lambda d: d.update({"@type": "Other"}),
    lambda d: d.pop("vault_id"),
    lambda d: d.update(vault_id=gv._b64u(b"\x00" * 15)),
    lambda d: d.update(vault_id=gv._b64u(b"\x00" * 16) + "="),
    lambda d: d.update(vault_id=123),
    lambda d: d.update(slots=[]),
    lambda d: d.update(slots={}),
    lambda d: d.update(slots=d["slots"] * 17),
    lambda d: d.update(slots=d["slots"] * 2),  # duplicate slot ids
    lambda d: d["slots"][0].update(kind="unknown"),
    lambda d: d["slots"][0].update(nonce=gv._b64u(b"\x00" * 13)),
    lambda d: d["slots"][0].update(ct="!!!!"),
    lambda d: d["slots"][0].pop("ct"),
    lambda d: d["slots"].__setitem__(0, "not a dict"),
])
def test_strict_parser_rejects(vpath, mutate):
    gv.create_vault(vpath, gv.device2_slot(_kek()))
    _tamper_fails(vpath, mutate, kek=_kek())


def test_only_transfer_slots_rejected(vpath):
    gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.transfer_slot(_kek(9), b"c")])
    _tamper_fails(vpath, lambda d: d["slots"].pop(0), kek=_kek(9), kind="transfer")


def test_truncated_and_garbage_files(vpath):
    gv.create_vault(vpath, gv.device2_slot(_kek()))
    raw = vpath.read_bytes()
    for blob in (raw[: len(raw) // 2], b"", b"\xff\xfe", b"[]", b"null", b"x" * (gv.MAX_VAULT_BYTES + 1),
                 raw.replace(b'"v": 1', b'"v": 1, "v": 1'), raw.replace(b'"v": 1', b'"v": NaN')):
        vpath.write_bytes(blob)
        with pytest.raises(VaultError) as e:
            gv.open_vault(vpath, kek=_kek())
        _assert_uniform(e)


# ── slot management ────────────────────────────────────────────────────────


def test_add_slot_requires_existing_secret(vpath):
    gv.create_vault(vpath, gv.device2_slot(_kek(1)))
    with pytest.raises(VaultError):
        gv.add_slot(vpath, gv.device2_slot(_kek(2)), kek=_kek(3))
    assert len(gv.read_vault(vpath).slots) == 1


def test_last_slot_removal_refused(vpath):
    vault, dek = gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.transfer_slot(_kek(9), b"c")])
    device_id = vault.slots[0].id
    with pytest.raises(VaultPolicyError):
        gv.remove_slot(vpath, device_id)
    with pytest.raises(VaultPolicyError):
        gv.remove_slot(vpath, "nonexistent")
    new_id = gv.add_slot(vpath, gv.device2_slot(_kek(2)), kek=_kek(1))
    gv.remove_slot(vpath, device_id)
    assert gv.open_vault(vpath, kek=_kek(2)) == dek
    with pytest.raises(VaultError):
        gv.open_vault(vpath, kek=_kek(1))
    with pytest.raises(VaultPolicyError):
        gv.remove_slot(vpath, new_id)
    gv.remove_slot(vpath, vault.slots[1].id)  # the transfer slot may go


def test_create_refuses_transfer_only_and_overwrite(vpath):
    with pytest.raises(VaultPolicyError):
        gv.create_vault(vpath, gv.transfer_slot(_kek(9), b"c"))
    with pytest.raises(VaultPolicyError):
        gv.create_vault(vpath, [])
    gv.create_vault(vpath, gv.device2_slot(_kek()))
    with pytest.raises(VaultPolicyError):
        gv.create_vault(vpath, gv.device2_slot(_kek()))


# ── rekey ──────────────────────────────────────────────────────────────────


def test_rekey(vpath, tmp_path):
    vault, old = gv.create_vault(vpath, [gv.device2_slot(_kek(1)), gv.transfer_slot(_kek(9), b"c")])
    sealed = tmp_path / "blob.sealed"
    gv.seal_file(sealed, b"old secret", old, "test")
    # wrong old dek refused, vault untouched
    before = vpath.read_bytes()
    with pytest.raises(VaultError):
        gv.rekey(vpath, bytes(32), [gv.device2_slot(_kek(1))])
    # secrets that open nothing refused
    with pytest.raises(VaultError):
        gv.rekey(vpath, old, [gv.device2_slot(_kek(5))])
    assert vpath.read_bytes() == before
    new = gv.rekey(vpath, old, [gv.device2_slot(_kek(1)), gv.device2_slot(_kek(2))])
    assert new != old and len(new) == 32
    assert gv.read_vault(vpath).vault_id == vault.vault_id
    assert gv.open_vault(vpath, kek=_kek(1)) == new
    assert gv.open_vault(vpath, kek=_kek(2)) == new
    with pytest.raises(VaultError):
        gv.open_vault(vpath, kek=_kek(9), kind="transfer")  # old transfer slot dropped
    assert gv.open_file(sealed, old, "test") == b"old secret"
    with pytest.raises(VaultError):
        gv.open_file(sealed, new, "test")


def test_rekey_with_caller_dek(vpath):
    _vault, old = gv.create_vault(vpath, gv.device2_slot(_kek(1)))
    chosen = gv.new_dek()
    assert gv.rekey(vpath, old, gv.device2_slot(_kek(1)), new_dek=chosen) == chosen
    assert gv.open_vault(vpath, kek=_kek(1)) == chosen


# ── subkeys and sealed files ───────────────────────────────────────────────


def test_subkey_separation():
    dek = gv.new_dek()
    a, b = gv.subkey(dek, "sqlcipher"), gv.subkey(dek, "file:outbox")
    assert len(a) == 32 and a != b and a != dek
    assert a == gv.subkey(bytes(dek), "sqlcipher")
    with pytest.raises(VaultPolicyError):
        gv.subkey(dek, "")
    with pytest.raises(VaultPolicyError):
        gv.subkey(b"short", "x")


def test_seal_file_label_binding(tmp_path):
    dek = gv.new_dek()
    p = tmp_path / "s.bin"
    gv.seal_file(p, b"hello", dek, "blocklist")
    raw = p.read_bytes()
    assert raw[:4] == b"PXS1" and b"hello" not in raw
    assert gv.open_file(p, dek, "blocklist") == b"hello"
    bad = [
        lambda: gv.open_file(p, dek, "outbox"),
        lambda: gv.open_file(p, gv.new_dek(), "blocklist"),
        lambda: gv.open_bytes(raw[:-1], dek, "blocklist"),
        lambda: gv.open_bytes(raw[:20], dek, "blocklist"),
        lambda: gv.open_bytes(b"PXS2" + raw[4:], dek, "blocklist"),
        lambda: gv.open_bytes(raw[:10] + bytes([raw[10] ^ 1]) + raw[11:], dek, "blocklist"),
        lambda: gv.open_bytes(raw + b"x", dek, "blocklist"),
        lambda: gv.open_file(tmp_path / "missing", dek, "blocklist"),
    ]
    for call in bad:
        with pytest.raises(VaultError) as e:
            call()
        assert str(e.value) == "sealed file cannot be opened"


def test_seal_empty_payload(tmp_path):
    dek = gv.new_dek()
    gv.seal_file(tmp_path / "e", b"", dek, "x")
    assert gv.open_file(tmp_path / "e", dek, "x") == b""


@pytest.mark.skipif(os.name == "nt", reason="POSIX permissions")
def test_posix_permissions(vpath, tmp_path):
    old = os.umask(0)
    try:
        gv.create_vault(vpath, gv.device2_slot(_kek(1)))
        assert stat.S_IMODE(vpath.stat().st_mode) == 0o600
        gv.add_slot(vpath, gv.device2_slot(_kek(2)), kek=_kek(1))
        assert stat.S_IMODE(vpath.stat().st_mode) == 0o600
        sealed = tmp_path / "s"
        gv.seal_file(sealed, b"x", gv.new_dek(), "x")
        assert stat.S_IMODE(sealed.stat().st_mode) == 0o600
    finally:
        os.umask(old)
    assert not [p for p in tmp_path.iterdir() if p.name.endswith(".tmp")]


def test_zeroize():
    buf = bytearray(b"secret")
    gv.zeroize(buf)
    assert buf == bytearray(6)
    gv.zeroize(None)
    gv.zeroize(b"immutable")  # no-op, no error


def test_slotspec_repr_hides_secrets():
    assert "\\x01" not in repr(gv.device2_slot(_kek(1)))
    assert "hunter2" not in repr(gv.passphrase_slot("hunter2"))


# ── atomic write on Windows-like sharing violations ────────────────────────


def _flaky(monkeypatch, name, failures):
    real = getattr(os, name)
    calls = {"n": 0}

    def op(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] <= failures:
            raise PermissionError(13, "sharing violation")
        return real(*args, **kwargs)

    monkeypatch.setattr(gv.os, name, op)
    return calls


def _temps(directory):
    return [p.name for p in directory.iterdir() if p.suffix == ".tmp"]


def test_atomic_write_retries_a_replace_refused_once(vpath, monkeypatch):
    vpath.write_bytes(b"old")
    monkeypatch.setattr(gv, "_SHARING_RETRY", True)
    monkeypatch.setattr(gv.time, "sleep", lambda _s: None)
    calls = _flaky(monkeypatch, "replace", 1)
    gv._atomic_write(vpath, b"new")
    assert calls["n"] == 2
    assert vpath.read_bytes() == b"new"
    assert _temps(vpath.parent) == []


def test_atomic_write_refused_replace_keeps_old_file_and_no_temp(vpath, monkeypatch):
    vpath.write_bytes(b"old")
    monkeypatch.setattr(gv, "_SHARING_RETRY", True)
    monkeypatch.setattr(gv.time, "sleep", lambda _s: None)
    _flaky(monkeypatch, "replace", 10**6)
    with pytest.raises(PermissionError):
        gv._atomic_write(vpath, b"new")
    assert vpath.read_bytes() == b"old"
    assert _temps(vpath.parent) == []


def test_atomic_write_cleans_temp_when_unlink_is_refused_once(vpath, monkeypatch):
    vpath.write_bytes(b"old")
    monkeypatch.setattr(gv, "_SHARING_RETRY", True)
    monkeypatch.setattr(gv.time, "sleep", lambda _s: None)
    _flaky(monkeypatch, "replace", 10**6)
    unlinks = _flaky(monkeypatch, "unlink", 1)
    with pytest.raises(PermissionError):
        gv._atomic_write(vpath, b"new")
    assert unlinks["n"] == 2
    assert vpath.read_bytes() == b"old"
    assert _temps(vpath.parent) == []


def test_atomic_write_posix_does_not_retry(vpath, monkeypatch):
    vpath.write_bytes(b"old")
    monkeypatch.setattr(gv, "_SHARING_RETRY", False)
    calls = _flaky(monkeypatch, "replace", 1)
    with pytest.raises(PermissionError):
        gv._atomic_write(vpath, b"new")
    assert calls["n"] == 1
    assert vpath.read_bytes() == b"old"
    assert _temps(vpath.parent) == []


def test_remove_stale_temps_only_takes_atomic_write_leftovers(tmp_path):
    left = tmp_path / f".{gv.VAULT_FILE}.0123456789abcdef.tmp"
    left.write_bytes(b"half")
    keep = [tmp_path / gv.VAULT_FILE, tmp_path / "notes.tmp", tmp_path / ".x.short.tmp"]
    for p in keep:
        p.write_bytes(b"keep")
    assert gv.remove_stale_temps(tmp_path) == [left.name]
    assert not left.exists() and all(p.exists() for p in keep)
    assert gv.remove_stale_temps(tmp_path / "missing") == []
