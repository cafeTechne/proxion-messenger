"""Everything the gateway writes under its data dir is sealed when it has a vault DEK.

Covers the key files and the restore protocol, the side files (outbox,
blocklist, stash, pod credentials, read state, revocations, legacy copies),
chunked partial downloads, the sealed log, and a whole-session scan for
plaintext. Without a DEK the plaintext behaviour is unchanged.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import types
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat

from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core import keyfiles
from proxion_messenger_core.blocklist import Blocklist
from proxion_messenger_core.data_seal import (
    DataSealer, is_sealed_file, localstore_wrap_key, sqlcipher_key,
)
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.keyfiles import (
    UnsealedKeyFileError, load_or_create_agent_keys, persist_restored_keys,
)
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.logging_config import (
    SEALED_LOG_FILE, SealedLogHandler, configure_logging, read_sealed_log,
)
from proxion_messenger_core.messaging import Message
from proxion_messenger_core.outbox import Outbox
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.revocation import RevocationList
from proxion_messenger_core.sealed_part import CHUNK, SealedPartError, SealedPartFile
from proxion_messenger_core.stash import SimpleStash, migrate_plaintext_stash
from proxion_messenger_core.stream_sink import NativeStreamSink, hash_stream_block

MARK = "PLAINTEXT-MARKER-7f3c9a"
MARK_B = MARK.encode()


def _dek() -> bytearray:
    return gv.new_dek()


def _raw(key) -> bytes:
    return key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())


def _scan_for_marker(root: Path) -> list[str]:
    hits = []
    for p in root.rglob("*"):
        if p.is_file() and MARK_B in p.read_bytes():
            hits.append(p.relative_to(root).as_posix())
    return hits


def _msg(mid: str = "m-1") -> Message:
    return Message(message_id=mid, cert_id="cert-1", from_pub_hex="00" * 32,
                   content=MARK, timestamp=1, signature="sig")


# ── key files ──────────────────────────────────────────────────────────────


def test_key_files_sealed_round_trip(tmp_path):
    dek = _dek()
    ident, store = load_or_create_agent_keys(tmp_path, vault_dek=dek)
    for name in ("identity.key", "store.key"):
        assert is_sealed_file(tmp_path / name)
        assert _raw(ident) not in (tmp_path / name).read_bytes()
    ident2, store2 = load_or_create_agent_keys(tmp_path, vault_dek=dek)
    assert _raw(ident2) == _raw(ident) and _raw(store2) == _raw(store)


def test_key_files_wrong_dek_fails_closed(tmp_path):
    load_or_create_agent_keys(tmp_path, vault_dek=_dek())
    before = (tmp_path / "identity.key").read_bytes()
    with pytest.raises(gv.VaultError):
        load_or_create_agent_keys(tmp_path, vault_dek=_dek())
    assert (tmp_path / "identity.key").read_bytes() == before


def test_plaintext_key_file_refused_when_sealed(tmp_path):
    load_or_create_agent_keys(tmp_path)  # unsealed: raw 32-byte keys
    assert len((tmp_path / "identity.key").read_bytes()) == 32
    with pytest.raises(UnsealedKeyFileError):
        load_or_create_agent_keys(tmp_path, vault_dek=_dek())


def test_unsealed_key_files_unchanged(tmp_path):
    ident, store = load_or_create_agent_keys(tmp_path)
    assert (tmp_path / "identity.key").read_bytes() == _raw(ident)
    assert (tmp_path / "store.key").read_bytes() == _raw(store)


def test_vault_dek_derives_sqlcipher_key(tmp_path):
    dek = _dek()
    assert sqlcipher_key(dek) == bytes(gv.subkey(dek, "sqlcipher"))
    assert localstore_wrap_key(dek) != sqlcipher_key(dek)


# ── sealed restore protocol ────────────────────────────────────────────────


def _seed_sealed(tmp_path, dek):
    ident, store = load_or_create_agent_keys(tmp_path, vault_dek=dek)
    db = LocalStore(str(tmp_path / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                    db_key=sqlcipher_key(dek))
    db.add_owner_device("did:key:zowner", "local")
    return (_raw(ident), _raw(store)), db


def _loaded(tmp_path, dek):
    ident, store = load_or_create_agent_keys(tmp_path, vault_dek=dek)
    return _raw(ident), _raw(store)


def _no_leftovers(tmp_path):
    return not [p.name for p in tmp_path.iterdir()
                if ".restore" in p.name or p.name == "restore.commit" or p.name.endswith(".tmp")]


def test_sealed_restore_completes_and_keeps_store_readable(tmp_path):
    dek = _dek()
    _old, db = _seed_sealed(tmp_path, dek)
    new = AgentState.generate()
    persist_restored_keys(tmp_path, new, db, vault_dek=dek)
    assert _loaded(tmp_path, dek) == (_raw(new.identity_key), _raw(new.store_key))
    assert _no_leftovers(tmp_path)
    reopened = LocalStore(str(tmp_path / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                          db_key=sqlcipher_key(dek))
    assert [d["did"] for d in reopened.list_owner_devices()] == ["did:key:zowner"]


@pytest.mark.parametrize("fail_at", ["pend_store", "marker", "rename_id", "rename_store", "marker_unlink"])
def test_sealed_restore_crash_at_each_step_recovers(tmp_path, monkeypatch, fail_at):
    dek = _dek()
    old, db = _seed_sealed(tmp_path, dek)
    new = AgentState.generate()
    new_pair = (_raw(new.identity_key), _raw(new.store_key))

    class Crash(BaseException):
        pass

    real_seal, real_replace, real_unlink = gv.seal_file, os.replace, keyfiles._unlink_quiet
    replaces = []

    def seal(path, data, key, label):
        if (fail_at == "pend_store" and Path(path).name == "store.key.restore") or \
           (fail_at == "marker" and label == "restore-commit"):
            raise Crash()
        return real_seal(path, data, key, label)

    def replace(src, dst):
        replaces.append(Path(src).name)
        if (fail_at == "rename_id" and Path(src).name == "identity.key.restore") or \
           (fail_at == "rename_store" and Path(src).name == "store.key.restore"):
            raise Crash()
        return real_replace(src, dst)

    def unlink_quiet(*paths):
        if fail_at == "marker_unlink" and any(Path(p).name == "restore.commit" for p in paths):
            raise Crash()
        return real_unlink(*paths)

    monkeypatch.setattr(gv, "seal_file", seal)
    monkeypatch.setattr(keyfiles.os, "replace", replace)
    monkeypatch.setattr(keyfiles, "_unlink_quiet", unlink_quiet)
    with pytest.raises(Crash):
        persist_restored_keys(tmp_path, new, db, vault_dek=dek)
    monkeypatch.undo()

    expected = old if fail_at in ("pend_store", "marker") else new_pair
    assert _loaded(tmp_path, dek) == expected
    assert _no_leftovers(tmp_path)
    for name in ("identity.key", "store.key"):
        assert is_sealed_file(tmp_path / name)


def test_sealed_restore_lone_store_pending_without_marker_is_discarded(tmp_path):
    dek = _dek()
    old, _db = _seed_sealed(tmp_path, dek)
    new = AgentState.generate()
    gv.seal_file(tmp_path / "store.key.restore", _raw(new.store_key), dek, "store")
    assert _loaded(tmp_path, dek) == old
    assert _no_leftovers(tmp_path)


def test_sealed_restore_marker_for_other_identity_is_discarded(tmp_path):
    dek = _dek()
    old, _db = _seed_sealed(tmp_path, dek)
    new, other = AgentState.generate(), AgentState.generate()
    gv.seal_file(tmp_path / "identity.key.restore", _raw(new.identity_key), dek, "identity")
    gv.seal_file(tmp_path / "store.key.restore", _raw(new.store_key), dek, "store")
    gv.seal_file(tmp_path / "restore.commit", other.identity_pub_bytes, dek, "restore-commit")
    assert _loaded(tmp_path, dek) == old
    assert _no_leftovers(tmp_path)


def test_sealed_restore_wrong_dek_touches_nothing(tmp_path):
    dek = _dek()
    _seed_sealed(tmp_path, dek)
    new = AgentState.generate()
    gv.seal_file(tmp_path / "identity.key.restore", _raw(new.identity_key), dek, "identity")
    gv.seal_file(tmp_path / "store.key.restore", _raw(new.store_key), dek, "store")
    gv.seal_file(tmp_path / "restore.commit", new.identity_pub_bytes, dek, "restore-commit")
    with pytest.raises(gv.VaultError):
        load_or_create_agent_keys(tmp_path, vault_dek=_dek())
    assert (tmp_path / "identity.key.restore").exists() and (tmp_path / "restore.commit").exists()
    assert _loaded(tmp_path, dek) == (_raw(new.identity_key), _raw(new.store_key))


def test_unsealed_discard_removes_store_pending_first(tmp_path, monkeypatch):
    """An interrupted discard must never leave a lone store.key.restore,
    which the next start would adopt as committed."""
    agent, new = AgentState.generate(), AgentState.generate()
    (tmp_path / "identity.key").write_bytes(_raw(agent.identity_key))
    (tmp_path / "store.key").write_bytes(_raw(agent.store_key))
    (tmp_path / "identity.key.restore").write_bytes(_raw(new.identity_key))
    calls = []
    real = keyfiles._unlink_quiet
    monkeypatch.setattr(keyfiles, "_unlink_quiet", lambda *p: (calls.append([x.name for x in p]), real(*p)))
    keyfiles.finish_pending_restore(tmp_path, tmp_path / "missing.db")
    assert calls == [["store.key.restore", "identity.key.restore"]]
    assert (tmp_path / "identity.key").read_bytes() == _raw(agent.identity_key)


# ── side files ─────────────────────────────────────────────────────────────


def test_outbox_sealed_round_trip_and_refuses_plaintext_or_swapped(tmp_path):
    sealer = DataSealer(_dek())
    ob = Outbox(str(tmp_path / "outbox"), sealer=sealer)
    ob.enqueue(_msg("m-1"), target_cert_id="c1")
    ob.enqueue(_msg("m-2"), target_cert_id="c2")
    assert not _scan_for_marker(tmp_path)
    items = {i.item_id: i for i in ob.get_items()}
    assert items["m-1"].message.content == MARK and items["m-2"].target_cert_id == "c2"
    # Swapping two sealed items is detected: each is bound to its file name.
    a, b = tmp_path / "outbox" / "m-1.json", tmp_path / "outbox" / "m-2.json"
    da, db = a.read_bytes(), b.read_bytes()
    a.write_bytes(db)
    b.write_bytes(da)
    assert ob.get_items() == []
    # A planted plaintext item is not sent.
    (tmp_path / "outbox" / "m-3.json").write_text(json.dumps(
        {"target_cert_id": "x", "room_id": None, "message": _msg("m-3").to_dict()}))
    assert ob.get_items() == []
    # Wrong DEK: nothing opens.
    ob.enqueue(_msg("m-4"))
    assert Outbox(str(tmp_path / "outbox"), sealer=DataSealer(_dek())).get_items() == []


def test_outbox_unsealed_unchanged(tmp_path):
    ob = Outbox(str(tmp_path / "outbox"))
    ob.enqueue(_msg())
    assert MARK_B in (tmp_path / "outbox" / "m-1.json").read_bytes()
    assert [i.message.content for i in ob.get_items()] == [MARK]


def test_blocklist_sealed_round_trip_and_plaintext_migrates(tmp_path):
    sealer = DataSealer(_dek())
    path = tmp_path / "blocklist.json"
    bl = Blocklist(str(path), sealer=sealer)
    bl.block(MARK)
    bl.block("did:key:zother")
    assert is_sealed_file(path) and not _scan_for_marker(tmp_path)
    assert Blocklist(str(path), sealer=sealer).blocked_webids == {MARK, "did:key:zother"}
    # A plaintext list is honoured (more blocks only), then sealed.
    path.write_text(json.dumps([MARK]))
    assert Blocklist(str(path), sealer=sealer).blocked_webids == {MARK}
    assert is_sealed_file(path) and not _scan_for_marker(tmp_path)
    # Wrong DEK: moved aside, never overwritten.
    sealed = path.read_bytes()
    assert Blocklist(str(path), sealer=DataSealer(_dek())).blocked_webids == set()
    assert (tmp_path / "blocklist.unreadable").read_bytes() == sealed


def test_stash_sealed_round_trip_binding_and_wrong_dek(tmp_path):
    import asyncio
    sealer = DataSealer(_dek())
    st = SimpleStash(tmp_path / "stash", sealer=sealer)
    asyncio.run(st.put("invites/a.json", MARK_B))
    asyncio.run(st.put("notifications/b.json", b"other"))
    assert not _scan_for_marker(tmp_path)
    assert st.get_sync("invites/a.json") == MARK_B
    assert sorted(asyncio.run(st.list())) == ["invites/a.json", "notifications/b.json"]
    # Moved to another key: reads as missing.
    (tmp_path / "stash" / "notifications" / "b.json").write_bytes(
        (tmp_path / "stash" / "invites" / "a.json").read_bytes())
    assert st.get_sync("notifications/b.json") is None
    assert SimpleStash(tmp_path / "stash", sealer=DataSealer(_dek())).get_sync("invites/a.json") is None
    (tmp_path / "stash" / "plain").write_bytes(b"x")
    assert st.get_sync("plain") is None


def test_legacy_stash_migrated_sealed_and_plaintext_removed(tmp_path):
    sealer = DataSealer(_dek())
    legacy = tmp_path / "legacy"
    (legacy / "invites").mkdir(parents=True)
    (legacy / "invites" / "i1.json").write_bytes(MARK_B)
    assert migrate_plaintext_stash(legacy, tmp_path / "stash", sealer) == 1
    assert not legacy.exists() and not _scan_for_marker(tmp_path)
    assert SimpleStash(tmp_path / "stash", sealer=sealer).get_sync("invites/i1.json") == MARK_B


def test_gateway_migrates_legacy_copies_sealed(tmp_path, monkeypatch):
    home = tmp_path / "home"
    (home / ".proxion" / "stash").mkdir(parents=True)
    (home / ".proxion" / "stash" / "inv.json").write_bytes(MARK_B)
    (home / ".proxion" / "blocklist.json").write_text(json.dumps([MARK]))
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("PROXION_SKIP_LEGACY_MIGRATION", "0")
    data = tmp_path / "data"
    data.mkdir()
    dek = _dek()
    gw = ProxionGateway(AgentState.generate(), [], [], config=GatewayConfig(
        db_path=str(data / "proxion.db"), vault_dek=bytes(dek)))
    assert gw.blocklist.is_blocked(MARK)
    assert gw.stash.get_sync("inv.json") == MARK_B
    assert not (home / ".proxion" / "blocklist.json").exists()
    assert not (home / ".proxion" / "stash").exists()
    assert not _scan_for_marker(tmp_path)
    gw._store.close()


def test_readstate_and_revocation_sealed(tmp_path):
    from datetime import datetime, timedelta, timezone
    sealer = DataSealer(_dek())
    rs = ReadState()
    rs.mark_read(MARK, "m1")
    rs.save(tmp_path / "readstate.json", sealer=sealer)
    assert ReadState.load(tmp_path / "readstate.json", sealer=sealer).last_read(MARK) == "m1"
    rl = RevocationList()
    rl.revoke_until(MARK, datetime.now(timezone.utc) + timedelta(days=1))
    rl.save(str(tmp_path / "revocation.json"), sealer=sealer)
    assert RevocationList.load(str(tmp_path / "revocation.json"), sealer=sealer).is_revoked(MARK, datetime.now(timezone.utc))
    assert not _scan_for_marker(tmp_path)
    with pytest.raises(gv.VaultError):
        ReadState.load(tmp_path / "readstate.json", sealer=DataSealer(_dek()))
    with pytest.raises(gv.VaultError):
        RevocationList.load(str(tmp_path / "revocation.json"), sealer=DataSealer(_dek()))


def test_pod_creds_sealed_and_plaintext_refused(tmp_path):
    from proxion_messenger_core._gateway_pod import PodSyncMixin, _encrypt_creds
    agent = AgentState.generate()
    sealer = DataSealer(_dek())
    fake = types.SimpleNamespace(_sealer=sealer, agent=agent,
                                 config=types.SimpleNamespace(db_path=str(tmp_path / "proxion.db")))
    fake._write_pod_creds = lambda p, b: PodSyncMixin._write_pod_creds(fake, p, b)
    creds = {"css_url": "https://pod.example", "client_id": "id", "client_secret": MARK,
             "pod_url": "https://pod.example/u/", "webid": "https://pod.example/u/#me"}
    path = tmp_path / "pod_creds.json"
    PodSyncMixin._write_pod_creds(fake, path, json.dumps(creds).encode())
    assert is_sealed_file(path) and not _scan_for_marker(tmp_path)
    assert json.loads(sealer.read(path, "pod-creds")) == creds
    # A v2 file (identity-derived key) is accepted once and resealed under the DEK.
    path.write_text(json.dumps({"v": 2, "enc": _encrypt_creds(agent.identity_key, json.dumps(creds).encode())}))
    try:
        PodSyncMixin._reconnect_stored_pod_sync(fake)
    except Exception:
        pass  # building a pod client needs the network; the file is resealed first
    assert is_sealed_file(path)
    # v1 plaintext is refused in sealed mode.
    path.write_text(json.dumps(creds))
    with pytest.raises(ValueError):
        PodSyncMixin._reconnect_stored_pod_sync(fake)


# ── partial downloads ──────────────────────────────────────────────────────


def _payload(n: int) -> bytes:
    unit = MARK_B + b"-"
    return (unit * (n // len(unit) + 1))[:n]


def test_sealed_part_round_trip_resume_and_finalize(tmp_path):
    dek = _dek()
    dl = tmp_path / "downloads"
    dl.mkdir()
    data = _payload(3 * CHUNK + 1234)
    tid = "abcdef12-0000-4000-8000-000000000001"
    sink = NativeStreamSink(dl, "file.bin", tid, len(data), dek=dek)
    sink.write(0, data[:100_000])
    assert sink.size() == 100_000
    sink.suspend()
    assert not _scan_for_marker(dl)
    sink = NativeStreamSink(dl, "file.bin", tid, len(data), dek=dek)
    assert sink.size() == 100_000
    assert sink.read(50_000, 1000) == data[50_000:51_000]
    with pytest.raises(ValueError):
        sink.write(150_000, data[150_000:150_010])  # gaps are refused
    sink.write(90_000, data[90_000:])  # overlap re-encrypts the shared chunk
    out = sink.finalize()
    assert out == dl / "file.bin" and out.read_bytes() == data  # delivered plaintext
    assert [p.name for p in dl.iterdir()] == ["file.bin"]


def test_sealed_part_torn_tail_recovers(tmp_path):
    dek = _dek()
    path = tmp_path / ".x.part"
    data = _payload(2 * CHUNK + 10)
    pf = SealedPartFile(path, dek, len(data))
    pf.write(0, data)
    pf.close()
    with open(path, "r+b") as fh:
        fh.truncate(os.path.getsize(path) - 5)
    pf = SealedPartFile(path, dek, len(data))
    assert pf.size() == 2 * CHUNK
    pf.write(pf.size(), data[pf.size():])
    assert pf.read(0, len(data)) == data


def test_sealed_part_wrong_dek_and_tamper_fail_closed(tmp_path):
    dek = _dek()
    path = tmp_path / ".x.part"
    data = _payload(2 * CHUNK)
    pf = SealedPartFile(path, dek, len(data))
    pf.write(0, data)
    pf.close()
    before = path.read_bytes()
    with pytest.raises(SealedPartError):
        SealedPartFile(path, _dek(), len(data))
    assert path.read_bytes() == before  # nothing truncated
    # Swap chunk 0 and chunk 1 records: both fail (index is in the AAD).
    from proxion_messenger_core.sealed_part import HEADER_LEN, RECORD_LEN
    head, r0, r1 = before[:HEADER_LEN], before[HEADER_LEN:HEADER_LEN + RECORD_LEN], before[HEADER_LEN + RECORD_LEN:]
    path.write_bytes(head + r1 + r0)
    with pytest.raises(SealedPartError):
        SealedPartFile(path, dek, len(data))
    assert path.read_bytes() == head + r1 + r0
    # A swapped middle chunk under an intact tail fails on read.
    data3 = _payload(3 * CHUNK)
    path.unlink()
    pf = SealedPartFile(path, dek, len(data3))
    pf.write(0, data3)
    pf.close()
    raw = path.read_bytes()
    c = [raw[HEADER_LEN + k * RECORD_LEN:HEADER_LEN + (k + 1) * RECORD_LEN] for k in range(3)]
    path.write_bytes(raw[:HEADER_LEN] + c[1] + c[0] + c[2])
    pf = SealedPartFile(path, dek, len(data3))
    with pytest.raises(SealedPartError):
        pf.read(0, 10)
    pf.close()


def test_gateway_stream_sink_sealed_when_vault_dek(tmp_path):
    import asyncio

    class Sock:
        def __init__(self):
            self.sent = []

        async def send(self, text):
            self.sent.append(json.loads(text))

    dek = _dek()
    gw = ProxionGateway(AgentState.generate(), [], [], config=GatewayConfig(
        db_path=str(tmp_path / "proxion.db"), vault_dek=bytes(dek)))
    ws = Sock()
    gw._client_webids[ws] = pub_key_to_did(gw.agent.identity_pub_bytes)
    gw._session_meta[ws] = {"ip_addr": "127.0.0.1"}
    gw._proven_sockets.add(ws)
    data = _payload(70_000)
    tid = "abcdef12-0000-4000-8000-000000000002"

    async def run():
        await gw._handle_stream_sink_open(ws, {"req_id": "1", "transfer_id": tid, "filename": "f.txt",
                                               "expected_size": len(data)})
        await gw._handle_stream_sink_write(ws, {"req_id": "2", "transfer_id": tid, "offset": 0,
                                                "data_b64": base64.b64encode(data[:40_000]).decode(),
                                                "block_digest": hash_stream_block(data[:40_000])})
        await gw._handle_stream_sink_suspend(ws, {"req_id": "3", "transfer_id": tid})

    asyncio.run(run())
    assert [m["type"] for m in ws.sent] == ["stream_sink_opened", "stream_sink_written", "stream_sink_suspended"]
    assert not _scan_for_marker(tmp_path)
    gw._store.close()


# ── logs ───────────────────────────────────────────────────────────────────


def test_sealed_log_round_trip_tamper_and_torn_tail(tmp_path):
    dek = _dek()
    path = tmp_path / SEALED_LOG_FILE
    h = SealedLogHandler(path, dek)
    h.setFormatter(logging.Formatter("%(message)s"))
    log = logging.getLogger("sealed-log-test")
    log.propagate = False
    log.addHandler(h)
    try:
        for i in range(3):
            log.warning("%s %d", MARK, i)
    finally:
        log.removeHandler(h)
        h.close()
    assert MARK_B not in path.read_bytes()
    assert read_sealed_log(path, dek) == [f"{MARK} {i}" for i in range(3)]
    with pytest.raises(gv.VaultError):
        read_sealed_log(path, _dek())
    # Drop a middle record: detected.
    raw = path.read_bytes()
    n0 = int.from_bytes(raw[:4], "big")
    first, rest = raw[:4 + n0], raw[4 + n0:]
    n1 = int.from_bytes(rest[:4], "big")
    path.write_bytes(first + rest[4 + n1:])
    with pytest.raises(gv.VaultError):
        read_sealed_log(path, dek)
    # A torn tail is cut off when the log is reopened; appends stay readable.
    path.write_bytes(raw + b"\x00\x00\x01\x00abc")
    h2 = SealedLogHandler(path, dek)
    h2.setFormatter(logging.Formatter("%(message)s"))
    h2.emit(logging.LogRecord("x", logging.INFO, __file__, 1, "after", None, None))
    h2.close()
    assert read_sealed_log(path, dek)[-1] == "after"


def test_sealed_log_rotates(tmp_path):
    dek = _dek()
    path = tmp_path / SEALED_LOG_FILE
    h = SealedLogHandler(path, dek, max_bytes=600, backup_count=2)
    h.setFormatter(logging.Formatter("%(message)s"))
    for i in range(30):
        h.emit(logging.LogRecord("x", logging.INFO, __file__, 1, "line %d", (i,), None))
    h.close()
    assert path.with_name(SEALED_LOG_FILE + ".1").exists()
    for p in (path, path.with_name(SEALED_LOG_FILE + ".1"), path.with_name(SEALED_LOG_FILE + ".2")):
        assert read_sealed_log(p, dek)
    assert read_sealed_log(path, dek)[-1] == "line 29"


def test_configure_logging_sealed_keeps_redaction(tmp_path, monkeypatch):
    monkeypatch.delenv("PROXION_LOG_IDENTIFIERS", raising=False)
    root = logging.getLogger()
    saved = (root.handlers[:], root.level)
    dek = _dek()
    did = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"
    try:
        configure_logging(log_dir=str(tmp_path / "logs"), log_dek=bytes(dek))
        logging.getLogger("proxion.test").warning("%s from %s", MARK, did)
        for hd in root.handlers:
            hd.flush()
    finally:
        for hd in root.handlers:
            if isinstance(hd, SealedLogHandler):
                hd.close()
        root.handlers[:] = saved[0]
        root.setLevel(saved[1])
    logs = tmp_path / "logs"
    assert [p.name for p in logs.iterdir()] == [SEALED_LOG_FILE]
    lines = read_sealed_log(logs / SEALED_LOG_FILE, dek)
    assert any(MARK in ln for ln in lines)
    assert not any(did in ln for ln in lines)
    assert not _scan_for_marker(tmp_path)


# ── whole session ──────────────────────────────────────────────────────────


def test_no_plaintext_under_data_dir_after_a_session(tmp_path):
    """A session that writes a message, an outbox entry, a blocklist entry, a
    stash item, a partial download, pod credentials and log lines leaves no
    plaintext marker anywhere under the data dir."""
    import asyncio
    root = logging.getLogger()
    saved = (root.handlers[:], root.level)
    data = tmp_path / "data"
    data.mkdir()
    dek = _dek()
    try:
        configure_logging(log_dir=str(data / "logs"), log_dek=bytes(dek))
        ident, store_key = load_or_create_agent_keys(data, vault_dek=dek)
        agent = AgentState(identity_key=ident, store_key=store_key)
        gw = ProxionGateway(agent, [], [], config=GatewayConfig(
            db_path=str(data / "proxion.db"), vault_dek=bytes(dek)))
        gw._store.save_message("msg-1", "room-1", "room", "did:key:zsender", "Sender", MARK,
                               "2026-12-25T00:00:00Z")
        gw._store.add_owner_device("did:key:z" + "1" * 40, MARK)
        gw.outbox.enqueue(_msg("ob-1"), target_cert_id="c1")
        gw.blocklist.block(MARK)
        asyncio.run(gw.stash.put("invites/inv-1.json", MARK_B))
        gw._write_pod_creds(data / "pod_creds.json", json.dumps({"client_secret": MARK}).encode())
        payload = _payload(2 * CHUNK + 77)
        sink = NativeStreamSink(gw._stream_downloads_dir(), "big.bin",
                                "abcdef12-0000-4000-8000-000000000003", len(payload), dek=gw._sealer.dek)
        sink.write(0, payload[:CHUNK + 5])
        sink.suspend()
        logging.getLogger("proxion.test").warning("log line %s", MARK)
        assert gw._store.get_messages_by_ids(["msg-1"])[0]["content"] == MARK
        gw._store.close()
    finally:
        for hd in root.handlers:
            if isinstance(hd, SealedLogHandler):
                hd.close()
        root.handlers[:] = saved[0]
        root.setLevel(saved[1])
    names = {p.relative_to(data).as_posix() for p in data.rglob("*") if p.is_file()}
    assert "proxion.db" in names and "outbox/ob-1.json" in names and "logs/" + SEALED_LOG_FILE in names
    assert _scan_for_marker(data) == []
    for rel in ("identity.key", "store.key", "blocklist.json", "outbox/ob-1.json",
                "stash/invites/inv-1.json", "pod_creds.json"):
        assert is_sealed_file(data / rel), rel
    # The database itself is SQLCipher, not SQLite.
    assert not (data / "proxion.db").read_bytes().startswith(b"SQLite format 3")
    # And it reopens with the DEK-derived keys.
    reopened = LocalStore(str(data / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                          db_key=sqlcipher_key(dek))
    assert reopened.get_messages_by_ids(["msg-1"])[0]["content"] == MARK
    reopened.close()
