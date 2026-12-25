"""Inbound keys (inbound_keys.py): the date-driven schedule, descriptors signed
once and stored, pruning, the horizon, and discovery that does not change at a
restart or an unlock."""
from __future__ import annotations

import json
import os

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from proxion_messenger_core import inbound_keys as ik
from proxion_messenger_core import locked_front as lf
from proxion_messenger_core import relay_envelope as rel
from proxion_messenger_core._store import _sqlcipher
from proxion_messenger_core.data_seal import DataSealer
from proxion_messenger_core.didkey import pub_key_to_did

DAY = ik.EPOCH_SECONDS
E0 = 20000
T0 = E0 * DAY + 3600  # an hour into epoch E0


def _identity(seed: bytes = bytes(range(32))):
    ed = Ed25519PrivateKey.from_private_bytes(seed)
    pq = rel.derive_mldsa87_key(seed)
    return ed, pq, pub_key_to_did(ed.public_key().public_bytes_raw())


@pytest.fixture
def clock(monkeypatch):
    now = {"t": T0}
    monkeypatch.setattr(ik, "clock", lambda: now["t"])
    return now


@pytest.fixture
def sealer():
    s = DataSealer(os.urandom(32))
    yield s
    s.close()


def _open(tmp_path, sealer, seed=bytes(range(32))):
    ed, pq, did = _identity(seed)
    return ik.InboundKeys.open(tmp_path, sealer, did, ed, pq), did, pq


def test_schedule_follows_the_date_and_descriptors_verify(tmp_path, sealer, clock):
    ks, did, pq = _open(tmp_path, sealer)
    assert ks.reset and ks.ensure()
    assert ks.epochs() == list(range(E0, E0 + ik.HORIZON + 1))
    pq_pub = pq.public_key().public_bytes_raw()
    keys = ks.keys_by_epoch()
    for d in ks.descriptors():
        e = d["epoch"]
        assert (d["not_before"], d["not_after"]) == (e * DAY, (e + 1) * DAY)
        assert list(d) == sorted(d)
        got_e, pub = rel.verify_descriptor(d, did, pq_pub, d["not_before"] + 1)
        assert got_e == e and keys[e][1] == pub
    assert [d["epoch"] for d in ks.published()] == [E0, E0 + 1]
    assert rel.verify_pq_sig_binding(did, rel.b64u(pq_pub), ks.bind)
    # The current key opens what a sender seals to it.
    cur = ks.published()[0]
    epoch, pub = rel.verify_descriptor(cur, did, pq_pub, ik.now())
    outer = rel.seal({"content_type": "text", "content": "hi"}, "/relay", did, epoch, pub)
    assert rel.open_envelope(outer, did, keys) == ("/relay", {"content_type": "text", "content": "hi"})
    # The seeds are sealed under the data key, not written in the clear.
    raw = (tmp_path / ik.KEYS_FILE).read_bytes()
    assert raw[:4] == b"PXS1" and rel.b64u(keys[E0][0]).encode() not in raw


def test_restart_and_later_unlock_change_nothing(tmp_path, sealer, clock):
    ks, _did, _pq = _open(tmp_path, sealer)
    ks.ensure()
    first = (ks.descriptors(), ks.bind, ks.published())
    blob = (tmp_path / ik.KEYS_FILE).read_bytes()
    ks.close()
    clock["t"] = T0 + 10 * 3600  # unlocked again later the same day
    again, _did, _pq = _open(tmp_path, sealer)
    assert not again.reset
    assert again.ensure() is False  # nothing to add or prune: no new signatures
    assert (again.descriptors(), again.bind, again.published()) == first
    assert json.dumps(again.published()) == json.dumps(first[2])
    assert (tmp_path / ik.KEYS_FILE).read_bytes() == blob


def test_top_up_adds_far_future_epochs_and_prunes_old_keys(tmp_path, sealer, clock):
    ks, _did, _pq = _open(tmp_path, sealer)
    ks.ensure()
    kept = {e: ks._keys[e][1] for e in ks.epochs()}
    seed_e0 = ks._keys[E0][0]
    clock["t"] = T0 + DAY  # next day: one new far-future epoch, nothing pruned yet
    assert ks.ensure()
    assert ks.epochs() == list(range(E0, E0 + ik.HORIZON + 2))
    assert all(ks._keys[e][1] is kept[e] for e in kept)  # existing ones not re-signed
    assert [d["epoch"] for d in ks.published()] == [E0 + 1, E0 + 2]
    # A key is kept until 2 days after its epoch ends.
    clock["t"] = (E0 + 1) * DAY + ik.KEEP_AFTER_END - 1
    ks.ensure()
    assert E0 in ks.epochs()
    clock["t"] += 1
    ks.ensure()
    assert E0 not in ks.epochs() and E0 + 1 in ks.epochs()
    assert seed_e0 == bytearray(32)  # zeroized
    clock["t"] = T0 + 5 * DAY
    ks.ensure()
    assert ks.epochs() == list(range(E0 + 3, E0 + 5 + ik.HORIZON + 1))
    reopened, _did, _pq = _open(tmp_path, sealer)
    assert reopened.epochs() == ks.epochs()


def test_published_is_a_function_of_the_set_and_the_date():
    descs = [{"epoch": e} for e in range(10, 15)]
    assert ik.published(descs, 12 * DAY + 5) == [{"epoch": 12}, {"epoch": 13}]
    assert ik.published(descs, 14 * DAY) == [{"epoch": 14}]
    # Locked past the horizon: the last key stays current.
    assert ik.published(descs, 400 * DAY) == [{"epoch": 14}]
    # A clock behind the stored set: the first one.
    assert ik.published(descs, 3 * DAY) == [{"epoch": 10}, {"epoch": 11}]
    assert ik.published([], 12 * DAY) == []
    assert ik.published(list(reversed(descs)), 11 * DAY) == [{"epoch": 11}, {"epoch": 12}]


def test_another_identity_or_a_bad_file_starts_over(tmp_path, sealer, clock):
    ks, _did, _pq = _open(tmp_path, sealer)
    ks.ensure()
    other, did2, _pq2 = _open(tmp_path, sealer, seed=bytes(range(1, 33)))
    assert other.reset
    other.ensure()
    assert {d["did"] for d in other.descriptors()} == {did2}
    (tmp_path / ik.KEYS_FILE).write_bytes(b"PXS1" + os.urandom(80))
    bad, _did, _pq = _open(tmp_path, sealer)
    assert bad.reset and bad.epochs() == []
    with pytest.raises(Exception):
        DataSealer(os.urandom(32)).read(tmp_path / ik.KEYS_FILE, ik.LABEL)


def _v1_file(path, sealer, did, ed, pq):
    """Rewrite *path* as a dev gateway wrote it before version 2: the binding
    and the descriptors signed with ML-DSA contexts."""
    doc = json.loads(sealer.read(path, ik.LABEL))
    pq_pub = pq.public_key().public_bytes_raw()
    bmsg = b"proxion-pq-sig-bind-v1\x00" + did.encode() + b"\x00" + pq_pub
    doc["bind"] = {"ed25519": rel.b64u(ed.sign(bmsg)), "mldsa87": rel.b64u(pq.sign(bmsg, b"proxion-pq-sig-bind-v1"))}
    for k in doc["keys"]:
        body = {f: v for f, v in k["desc"].items() if f not in ("sig", "pq_sig")}
        body["v"] = 1
        msg = b"proxion-inbound-key-v1\x00" + rel.canonical_json(body)
        k["desc"] = {**body, "sig": rel.b64u(ed.sign(msg)),
                     "pq_sig": rel.b64u(pq.sign(msg, b"proxion-inbound-key-v1"))}
    sealer.write(path, json.dumps(doc, sort_keys=True, separators=(",", ":")).encode(), ik.LABEL)


def test_a_version_1_file_is_signed_again_once_over_the_same_keys(tmp_path, sealer, clock):
    ks, did, pq = _open(tmp_path, sealer)
    ks.ensure()
    keys = ks.keys_by_epoch()
    ks.close()
    ed, _pq, _did = _identity()
    _v1_file(tmp_path / ik.KEYS_FILE, sealer, did, ed, pq)
    pq_pub = pq.public_key().public_bytes_raw()
    old = json.loads(sealer.read(tmp_path / ik.KEYS_FILE, ik.LABEL))
    assert not rel.verify_pq_sig_binding(did, rel.b64u(pq_pub), old["bind"])

    again, _did, _pq = _open(tmp_path, sealer)
    assert not again.reset
    assert again.bind["v"] == rel.BIND_VERSION
    assert rel.verify_pq_sig_binding(did, rel.b64u(pq_pub), again.bind)
    assert again.keys_by_epoch() == keys  # the same seeds and public keys
    for d in again.descriptors():
        assert d["v"] == rel.DESCRIPTOR_VERSION and list(d) == sorted(d)
        assert rel.verify_descriptor(d, did, pq_pub, d["not_before"])[1] == keys[d["epoch"]][1]
    assert again.ensure() is False
    # Stored: the next start reads the new signatures and signs nothing.
    blob = (tmp_path / ik.KEYS_FILE).read_bytes()
    first = (again.descriptors(), again.bind)
    again.close()
    third, _did, _pq = _open(tmp_path, sealer)
    assert (third.descriptors(), third.bind) == first
    assert (tmp_path / ik.KEYS_FILE).read_bytes() == blob


# ── in the gateway ─────────────────────────────────────────────────────────


@pytest.mark.skipif(not _sqlcipher.available(), reason="sqlcipher3 driver not installed")
def test_gateway_discovery_is_stable_across_restart_unlock_and_lock(tmp_path, clock):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState

    data = tmp_path / "d"
    data.mkdir()
    dek = os.urandom(32)
    agent = AgentState.generate()

    def cfg(**kw):
        return GatewayConfig(host="127.0.0.1", port=1, http_port=2, db_path=str(data / "proxion.db"),
                             vault_dek=dek, **kw)

    gw = ProxionGateway(agent, {}, {}, cfg(), ReadState())
    disc = gw._build_discovery_data()
    snap = json.loads(json.dumps(lf.build_snapshot(gw)))
    gw._store.close()
    did = disc["did"]
    assert rel.verify_pq_sig_binding(did, disc["pq_sig_pub"], disc["pq_sig_bind"])
    pq_pub = rel.unb64u(disc["pq_sig_pub"], 4 * rel.MLDSA87_PUB_BYTES)
    assert [d["epoch"] for d in disc["inbound_keys"]] == [E0, E0 + 1]
    for d in disc["inbound_keys"]:
        rel.verify_descriptor(d, did, pq_pub, d["not_before"])
    assert len(snap["inbound_keys"]) == ik.HORIZON + 1

    # A restart (the next unlock), later the same day: the same bytes.
    clock["t"] = T0 + 7200
    gw2 = ProxionGateway(agent, {}, {}, cfg(), ReadState())
    try:
        assert json.dumps(gw2._build_discovery_data()) == json.dumps(disc)
        # The locked gateway serves the same document from public.json.
        face = lf.LockedGatewayFace(None, GatewayConfig(host="127.0.0.1", port=1, http_port=2), snap)
        assert json.dumps(face._build_discovery_data()) == json.dumps(disc)
        # Next day, before any top-up: both move to [E0+1, E0+2] together.
        clock["t"] = T0 + DAY
        moved = gw2._build_discovery_data()
        assert [d["epoch"] for d in moved["inbound_keys"]] == [E0 + 1, E0 + 2]
        assert json.dumps(face._build_discovery_data()) == json.dumps(moved)
        # Topping up adds a far-future epoch only; what is published stays.
        assert gw2._top_up_inbound_keys()
        assert json.dumps(gw2._build_discovery_data()) == json.dumps(moved)
        # Locked past the horizon: the last key stays current, alone.
        clock["t"] = T0 + 60 * DAY
        late = face._build_discovery_data()["inbound_keys"]
        assert [d["epoch"] for d in late] == [E0 + ik.HORIZON]
    finally:
        gw2._store.close()


def test_snapshot_with_bad_inbound_keys_is_refused(tmp_path):
    snap = {"v": 1, "discovery": {"did": "did:key:z6Mkabc"}, "ws_url": "ws://x", "inbound_keys": "nope"}
    (tmp_path / lf.SNAPSHOT_FILE).write_text(json.dumps(snap))
    assert lf.read_snapshot(tmp_path) is None
    snap["inbound_keys"] = [{"epoch": 1}]
    (tmp_path / lf.SNAPSHOT_FILE).write_text(json.dumps(snap))
    assert lf.read_snapshot(tmp_path) is not None
