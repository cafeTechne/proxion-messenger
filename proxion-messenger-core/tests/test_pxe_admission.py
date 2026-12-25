"""Admission tags and quotas for PXE1 envelopes (docs/RELAY_ENVELOPE.md "Admission"),
and the store tables behind the sealed relay state (migration 82)."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sys

import pytest

from gwharness import free_port, start_gateway
from proxion_messenger_core import admission as adm
from proxion_messenger_core import inbound_keys as ik
from proxion_messenger_core import locked_front as lf
from proxion_messenger_core import locked_spool as ls
from proxion_messenger_core import relay_envelope as rel
from proxion_messenger_core._store import _sqlcipher, _sqlite
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState

from test_locked_front import _exchange, _normalise, _req, _vault
from test_relay_envelope import VECTORS

EPOCH = 20000


def _junk_box(epoch: int = EPOCH) -> bytes:
    """A box of the right shape that opens nowhere (distinct each call)."""
    return b"PXE1" + epoch.to_bytes(4, "big") + os.urandom(2725 - 8)


def _outer(box: bytes, *, key: bytes | None = None, eph: int = 0, epoch: int = EPOCH) -> dict:
    o = {"pxe": 1, "epoch": epoch, "eph": eph}
    if key is not None:
        o["adm"] = rel.b64u(rel.admission_tag(key, epoch, box))
    o["box"] = rel.b64u(box)
    return o


# ── the tag ────────────────────────────────────────────────────────────────


def test_admission_tag_vector():
    v = VECTORS["admission"]
    env = next(e for e in VECTORS["envelopes"] if e["name"] == v["envelope"])
    box = rel.unb64u(env["outer"]["box"], 10**6)
    key = bytes.fromhex(v["key"])
    assert hashlib.sha384(box).hexdigest() == v["box_sha384"]
    assert rel.ADM_LABEL + v["epoch"].to_bytes(4, "big") + hashlib.sha384(box).digest() == bytes.fromhex(v["message"])
    assert rel.b64u(rel.admission_tag(key, v["epoch"], box)) == v["adm"]
    # The tag covers the exact box and the epoch.
    assert rel.admission_tag(key, v["epoch"], box[:-1] + b"\x00") != rel.admission_tag(key, v["epoch"], box)
    assert rel.admission_tag(key, v["epoch"] + 1, box) != rel.admission_tag(key, v["epoch"], box)
    with pytest.raises(rel.EnvelopeError):
        rel.admission_tag(key[:31], 1, box)


# ── the slot list and admission.keys ───────────────────────────────────────


def test_slots_hide_which_keys_are_real(tmp_path):
    real = [adm.new_key() for _ in range(3)]
    slots = adm.update_slots([], real)
    assert len(slots) == adm.MIN_SLOTS and set(real) <= set(slots)
    # A new key takes a decoy's place; the size stays.
    k4 = adm.new_key()
    slots2 = adm.update_slots(slots, real + [k4])
    assert len(slots2) == adm.MIN_SLOTS and len(set(slots) - set(slots2)) == 1 and k4 in slots2
    # A withdrawn key is replaced by a fresh decoy: again one leaves, one arrives.
    slots3 = adm.update_slots(adm.withdraw(slots2, real[0]), real[1:] + [k4])
    assert real[0] not in slots3 and len(set(slots2) - set(slots3)) == 1 and len(slots3) == adm.MIN_SLOTS
    # Outgrowing the list doubles it.
    many = [adm.new_key() for _ in range(adm.MIN_SLOTS + 1)]
    assert len(adm.update_slots(slots3, many)) == 2 * adm.MIN_SLOTS

    # The file: magic, count, keys. Nothing else; a new order at each write.
    adm.write_file(tmp_path, slots3)
    blob = adm.file_path(tmp_path).read_bytes()
    assert len(blob) == 6 + 32 * len(slots3) and blob[:4] == b"PXA1"
    assert set(adm.read_file(tmp_path)) == set(slots3)
    if sys.platform != "win32":
        assert oct(adm.file_path(tmp_path).stat().st_mode & 0o777) == "0o600"
    orders = set()
    for _ in range(4):
        adm.write_file(tmp_path, slots3)
        orders.add(adm.file_path(tmp_path).read_bytes())
    assert len(orders) > 1
    adm.file_path(tmp_path).write_bytes(b"PXA1\x00\x05short")
    assert adm.read_file(tmp_path) == []


def test_every_key_is_tried_wherever_it_matches(monkeypatch):
    slots = [adm.new_key() for _ in range(32)]
    keys = adm.AdmissionKeys(slots)
    box = _junk_box()
    calls = []
    real_tag = adm._tag
    monkeypatch.setattr(adm, "_tag", lambda k, e, d: calls.append(k) or real_tag(k, e, d))
    for probe_key, want in ((slots[0], slots[0]), (slots[-1], slots[-1]), (adm.new_key(), None)):
        calls.clear()
        tag = rel.admission_tag(probe_key, EPOCH, box)
        assert keys.match(EPOCH, box, tag) == want
        assert calls == slots  # all of them, in order, no early exit
    calls.clear()
    assert keys.match(EPOCH, box, None) is None and calls == slots  # no tag: the same work


def test_quota_counts_per_key_and_strangers_per_day(monkeypatch):
    now = {"t": EPOCH * 86400 + 10}
    monkeypatch.setattr(ik, "clock", lambda: now["t"])
    monkeypatch.setattr(adm, "PER_KEY_ITEMS", 2)
    monkeypatch.setattr(adm, "STRANGER_ITEMS", 3)
    monkeypatch.setattr(adm, "STRANGER_BYTES", 5000)
    q = adm.AdmissionQuota()
    k1, k2 = adm.new_key(), adm.new_key()
    assert [q.reserve(k1, 10) for _ in range(3)] == [True, True, False]
    assert q.reserve(k2, 10)  # each key has its own
    assert [q.reserve(None, 2000) for _ in range(3)] == [True, True, False]  # bytes run out first
    q.release(None, 2000)
    assert q.reserve(None, 1000) and q.reserve(None, 1) and not q.reserve(None, 1)  # items run out
    now["t"] += 86400  # the next day: everything resets, by the clock alone
    assert q.reserve(k1, 10) and q.reserve(None, 2000)


# ── what senders see: unlocked and locked count the same ───────────────────


def _quota_probes(key: bytes) -> list[tuple[str, bytes]]:
    first = _junk_box()
    seq = [("stranger", first)] + [("stranger", _junk_box()) for _ in range(4)]
    out = [(n, _req("POST", "/relay", json.dumps(_outer(b)).encode())) for n, b in seq]
    out.append(("stranger_eph", _req("POST", "/relay", json.dumps(_outer(_junk_box(), eph=1)).encode())))
    for _ in range(4):
        b = _junk_box()
        out.append(("tagged", _req("POST", "/relay", json.dumps(_outer(b, key=key)).encode())))
    b = _junk_box()
    out.append(("wrong_key", _req("POST", "/relay", json.dumps(_outer(b, key=adm.new_key())).encode())))
    out.append(("again", _req("POST", "/relay", json.dumps(_outer(first)).encode())))
    return out


def test_quota_answers_match_between_unlocked_and_locked(tmp_path, monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    monkeypatch.setattr(adm, "PER_KEY_ITEMS", 3)
    monkeypatch.setattr(adm, "STRANGER_ITEMS", 4)
    monkeypatch.setattr(ik, "clock", lambda: EPOCH * 86400 + 100)
    data = tmp_path / "d"
    _dek, keys = _vault(data)
    ws_port, http_port = free_port(), free_port()
    gw = ProxionGateway(AgentState.generate(), {}, {}, GatewayConfig(
        host="127.0.0.1", port=ws_port, http_port=http_port, db_path=str(tmp_path / "u.db")), ReadState())
    key = adm.new_key()
    gw._store.issue_pxe_admission_key("did:key:z6Mkcontact", rel.b64u(key))
    gw._adm_publish(gw._store.pxe_admission_slots(), notify=False)
    slots = list(gw._adm_keys.slots)
    assert key in slots and len(slots) == adm.MIN_SLOTS

    async def run_all(port):
        return [(n, _normalise(await _exchange(port, raw))) for n, raw in _quota_probes(key)]

    handle = start_gateway(gw, ws_port, http_port)
    try:
        unlocked = asyncio.run(run_all(http_port))
    finally:
        handle.stop()

    async def locked_run():
        writer = ls.SpoolWriter(data, keys.pub)
        face = lf.LockedGatewayFace(writer, GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port),
                                    {}, admission_slots=slots)
        front = lf.LockedFrontend(face, host="127.0.0.1", http_port=http_port)
        await front.start()
        try:
            return await run_all(http_port), writer
        finally:
            await front.stop()

    locked, writer = asyncio.run(locked_run())

    def lines(results):
        return [(n, r.split(b"\r\n", 1)[0].decode() + " " + r.rsplit(b"\r\n\r\n", 1)[-1].decode())
                for n, r in results]
    assert [r for _n, r in unlocked] == [r for _n, r in locked], "\n".join(
        f"{a} | {b}" for a, b in zip(lines(unlocked), lines(locked)))
    got = lines(unlocked)
    stored = "HTTP/1.1 202 Accepted {\"status\":\"stored\"}"
    busy = "HTTP/1.1 429 Too Many Requests {\"error\":\"rate limit exceeded\"}"
    assert [r for n, r in got if n == "stranger"] == [stored] * 4 + [busy]
    assert [r for n, r in got if n == "stranger_eph"] == ["HTTP/1.1 200 OK {\"status\":\"received\"}"]
    assert [r for n, r in got if n == "tagged"] == [stored] * 3 + [busy]
    assert [r for n, r in got if n == "wrong_key"] == [busy]  # an unknown tag is a stranger
    assert [r for n, r in got if n == "again"] == ["HTTP/1.1 200 OK {\"status\":\"duplicate\"}"]
    assert writer.accepted == 7


# ── a flood while locked ───────────────────────────────────────────────────


def test_locked_flood_caps_strangers_and_keeps_contacts(tmp_path, monkeypatch):
    monkeypatch.setattr(adm, "STRANGER_ITEMS", 3)
    data = tmp_path / "d"
    _dek, keys = _vault(data)
    key = adm.new_key()
    adm.write_file(data, adm.update_slots([], [key]))  # what the unlocked gateway left

    async def run():
        writer = ls.SpoolWriter(data, keys.pub)
        face = lf.LockedGatewayFace(writer, GatewayConfig(host="127.0.0.1"), {})
        assert key in face._adm_keys.slots  # read from admission.keys
        front = lf.LockedFrontend(face, host="127.0.0.1", http_port=0)
        await front.start()
        try:
            async def post(outer):
                raw = await _exchange(front.http_port, _req("POST", "/relay", json.dumps(outer).encode()))
                return int(raw.split(b"\r\n", 1)[0].split()[1])
            flood = [await post(_outer(_junk_box())) for _ in range(10)]
            contact_boxes = [_junk_box() for _ in range(2)]
            contact = [await post(_outer(b, key=key)) for b in contact_boxes]
            return flood, contact, contact_boxes, writer
        finally:
            await front.stop()

    flood, contact, contact_boxes, writer = asyncio.run(run())
    assert flood == [202] * 3 + [429] * 7
    assert contact == [202, 202]
    assert writer.accepted == 5
    # The spool holds the boxes as posted, without their admission tags.
    bodies = []
    for p in (data / ls.SPOOL_DIR).iterdir():
        bodies.append(ls.open_item(keys.seed, p.read_bytes()).body)
    for b in contact_boxes:
        assert ls.pxe_body(0, b) in bodies
        tag = rel.admission_tag(key, EPOCH, b)
        assert not any(tag in body or rel.b64u(tag).encode() in body for body in bodies)
    assert all(len(body) == 1 + 2725 for body in bodies)


# ── the store: migration 82 ────────────────────────────────────────────────


@pytest.mark.parametrize("keyed", [False, True])
def test_migration_82_on_an_existing_database(tmp_path, keyed):
    if keyed and not _sqlcipher.available():
        pytest.skip("sqlcipher3 driver not installed")
    key = os.urandom(32) if keyed else None
    path = str(tmp_path / "old.db")
    s = LocalStore(path, db_key=key)
    s.save_display_name("did:key:z6Mkold", "old friend")
    assert s.pin_peer_pq_sig("did:key:z6Mkpeer", "KEY1") == "pinned"
    s.note_peer_inbound_key("did:key:z6Mkpeer", 9, True)
    s.close()
    # Put the file back the way schema 81 left it.
    conn = _sqlite.connect(path, key)
    for t in ("pxe_admission", "pxe_admission_slots", "peer_inbound_keys"):
        conn.execute(f"DROP TABLE {t}")
    conn.execute("ALTER TABLE peer_pq_pins DROP COLUMN pxe_inbound")
    conn.execute("UPDATE schema_version SET version = 81")
    conn.commit()
    conn.close()
    s = LocalStore(path, db_key=key)
    try:
        conn = _sqlite.connect(path, key)
        assert conn.execute("SELECT version FROM schema_version").fetchone()[0] == LocalStore._SCHEMA_VERSION == 82
        conn.close()
        assert s._integrity_ok
        assert s.get_display_name("did:key:z6Mkold") == "old friend"
        pin = s.get_peer_pq_pin("did:key:z6Mkpeer")
        assert pin["pq_sig_pub"] == "KEY1" and pin["max_epoch"] == 9 and pin["pxe_inbound"] == 0
        assert not s.peer_pxe_downgrade_guarded("did:key:z6Mkpeer")
        assert s.note_peer_pxe_inbound("did:key:z6Mkpeer") and s.peer_pxe_downgrade_guarded("did:key:z6Mkpeer")
        assert not s.note_peer_pxe_inbound("did:key:z6Mknopin")
        s.replace_peer_inbound_keys("did:key:z6Mkpeer", [(9, "PUB9", 100, 200), (10, "PUB10", 200, 300)])
        assert s.all_peer_inbound_keys(150) == {"did:key:z6Mkpeer": [(9, "PUB9", 100, 200), (10, "PUB10", 200, 300)]}
        assert s.all_peer_inbound_keys(250) == {"did:key:z6Mkpeer": [(10, "PUB10", 200, 300)]}  # 9 pruned
        s.issue_pxe_admission_key("did:key:z6Mkpeer", "K1")
        s.set_given_pxe_admission_key("did:key:z6Mkpeer", "G1")
        assert s.unsent_pxe_admission_peers() == ["did:key:z6Mkpeer"]
        s.mark_pxe_admission_sent("did:key:z6Mkpeer", "K1")
        assert s.unsent_pxe_admission_peers() == [] and s.issued_pxe_admission_keys() == ["K1"]
        assert s.given_pxe_admission_keys() == {"did:key:z6Mkpeer": "G1"}
        s.replace_pxe_admission_slots(["A", "B"])
        assert sorted(s.pxe_admission_slots()) == ["A", "B"]
        assert s.drop_pxe_admission("did:key:z6Mkpeer") == "K1"
        assert s.get_pxe_admission("did:key:z6Mkpeer") is None
    finally:
        s.close()
