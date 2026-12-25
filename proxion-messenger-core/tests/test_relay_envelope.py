"""PXE1 relay envelope, inbound key descriptors and the gateway ML-DSA-87 key."""
from __future__ import annotations

import copy
import json
import random
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from proxion_messenger_core import locked_front as lf
from proxion_messenger_core import relay_envelope as re_
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.pq_kem import kem1024_keypair
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.relay_envelope import EnvelopeError

VECTORS = json.loads((Path(__file__).parent / "vectors" / "relay_envelope.json").read_text("utf-8"))

ED_SEED = bytes(range(32))
ED = Ed25519PrivateKey.from_private_bytes(ED_SEED)
DID = pub_key_to_did(ED.public_key().public_bytes_raw())
PQ = re_.derive_mldsa87_key(ED_SEED)
PQ_PUB = PQ.public_key().public_bytes_raw()
SEED7 = bytes(range(0x40, 0x60))
PUB7, _ = kem1024_keypair(SEED7)
SEED8 = bytes(range(0x60, 0x80))
PUB8, _ = kem1024_keypair(SEED8)
KEYS = {7: (SEED7, PUB7), 8: (SEED8, PUB8)}
INNER = {"type": "dm", "from_did": "did:key:z6MkSender", "text": "hi"}
NOW = 1_800_000_000


def _seal(inner=INNER, route="/relay", epoch=7, **kw):
    return re_.seal(inner, route, DID, epoch, KEYS[epoch][1], **kw)


def _box(outer) -> bytearray:
    return bytearray(re_.unb64u(outer["box"], re_.MAX_BOX_CHARS))


def _with_box(outer, box) -> dict:
    o = dict(outer)
    o["box"] = re_.b64u(bytes(box))
    return o


def _refused(outer, did=DID, keys=KEYS):
    with pytest.raises(EnvelopeError):
        re_.open_envelope(outer, did, keys)


# ── the gateway ML-DSA-87 key (F1) ─────────────────────────────────────────


def test_mldsa_seed_is_deterministic_and_bound_to_the_identity():
    assert re_.derive_mldsa87_seed(ED_SEED) == re_.derive_mldsa87_seed(ED_SEED)
    assert re_.derive_mldsa87_seed(ED_SEED) != re_.derive_mldsa87_seed(bytes(32))
    assert re_.derive_mldsa87_key(ED_SEED).public_key().public_bytes_raw() == PQ_PUB
    v = VECTORS["identity"]
    assert v["did"] == DID
    assert re_.derive_mldsa87_seed(ED_SEED).hex() == v["mldsa87_seed"]
    assert re_.b64u(PQ_PUB) == v["pq_sig_pub"]
    with pytest.raises(ValueError):
        re_.derive_mldsa87_seed(b"short")


def test_binding_verifies_and_tampering_fails():
    bind = re_.build_pq_sig_binding(DID, ED, PQ)
    pub = re_.b64u(PQ_PUB)
    assert re_.verify_pq_sig_binding(DID, pub, bind)
    # The vector: Ed25519 is deterministic, ML-DSA is checked by verification.
    v = VECTORS["identity"]
    assert re_._bind_message(DID, PQ_PUB).hex() == v["bind_message"]
    assert bind["ed25519"] == v["pq_sig_bind"]["ed25519"]
    assert re_.verify_pq_sig_binding(DID, v["pq_sig_pub"], v["pq_sig_bind"])

    other_ed = Ed25519PrivateKey.from_private_bytes(bytes(32))
    other_did = pub_key_to_did(other_ed.public_key().public_bytes_raw())
    other_pq = re_.derive_mldsa87_key(bytes(32))
    assert not re_.verify_pq_sig_binding(other_did, pub, bind)
    # Someone else's ML-DSA key cannot be passed off as this identity's.
    swapped = re_.build_pq_sig_binding(DID, other_ed, other_pq)
    assert not re_.verify_pq_sig_binding(DID, re_.b64u(other_pq.public_key().public_bytes_raw()), swapped)
    half = {**bind, "mldsa87": re_.build_pq_sig_binding(DID, ED, other_pq)["mldsa87"]}
    assert not re_.verify_pq_sig_binding(DID, pub, half)
    for field in ("ed25519", "mldsa87"):
        raw = bytearray(re_.unb64u(bind[field], 10_000))
        raw[5] ^= 1
        assert not re_.verify_pq_sig_binding(DID, pub, {**bind, field: re_.b64u(bytes(raw))})
    flipped = bytearray(PQ_PUB)
    flipped[0] ^= 1
    assert not re_.verify_pq_sig_binding(DID, re_.b64u(bytes(flipped)), bind)
    assert not re_.verify_pq_sig_binding(DID, pub, {**bind, "x": 1})
    assert not re_.verify_pq_sig_binding(DID, pub + "=", bind)
    assert not re_.verify_pq_sig_binding(DID, pub, None)
    for v in (1, 3, True, "2", None):
        assert not re_.verify_pq_sig_binding(DID, pub, {**bind, "v": v})
    assert not re_.verify_pq_sig_binding(DID, pub, {k: bind[k] for k in ("ed25519", "mldsa87")})


def test_binding_and_descriptor_sign_with_the_empty_context():
    """Version 2 signs with the empty ML-DSA context (the FIPS module allows no
    other); the domain is the message prefix. The version 1 forms, signed with
    the domain as the context, are refused."""
    pq_pub = PQ.public_key()
    msg = re_._bind_message(DID, PQ_PUB)
    assert msg.startswith(b"proxion-pq-sig-bind-v2\x00")
    pq_pub.verify(re_.unb64u(re_.build_pq_sig_binding(DID, ED, PQ)["mldsa87"], 10_000), msg)
    # A signature over the right message but with a context does not verify.
    with_ctx = {"v": 2, "ed25519": re_.b64u(ED.sign(msg)),
                "mldsa87": re_.b64u(PQ.sign(msg, re_.BIND_DOMAIN.encode()))}
    assert not re_.verify_pq_sig_binding(DID, re_.b64u(PQ_PUB), with_ctx)
    # The version 1 binding as it was written.
    old_msg = b"proxion-pq-sig-bind-v1\x00" + DID.encode() + b"\x00" + PQ_PUB
    old = {"ed25519": re_.b64u(ED.sign(old_msg)), "mldsa87": re_.b64u(PQ.sign(old_msg, b"proxion-pq-sig-bind-v1"))}
    assert not re_.verify_pq_sig_binding(DID, re_.b64u(PQ_PUB), old)
    assert not re_.verify_pq_sig_binding(DID, re_.b64u(PQ_PUB), {**old, "v": 2})
    assert not re_.is_current_binding(old)

    d = _desc()
    body = {k: d[k] for k in d if k not in ("sig", "pq_sig")}
    dmsg = re_._descriptor_message(body)
    assert dmsg.startswith(b"proxion-inbound-key-v2\x00")
    pq_pub.verify(re_.unb64u(d["pq_sig"], 10_000), dmsg)
    with pytest.raises(EnvelopeError):
        _verify({**d, "pq_sig": re_.b64u(PQ.sign(dmsg, re_.DESCRIPTOR_DOMAIN.encode()))})
    # The version 1 descriptor as it was written.
    old_body = {**body, "v": 1}
    old_msg = b"proxion-inbound-key-v1\x00" + re_.canonical_json(old_body)
    old_desc = {**old_body, "sig": re_.b64u(ED.sign(old_msg)),
                "pq_sig": re_.b64u(PQ.sign(old_msg, b"proxion-inbound-key-v1"))}
    with pytest.raises(EnvelopeError):
        _verify(old_desc)


def _gateway(agent):
    return ProxionGateway(agent, {}, {}, GatewayConfig(public_url="wss://gw.example:7474"), ReadState())


def test_discovery_publishes_the_bound_pq_sig_key_and_snapshot_matches():
    agent = AgentState.generate()
    gw = _gateway(agent)
    disc = gw._build_discovery_data()
    did = pub_key_to_did(agent.identity_pub_bytes)
    assert re_.verify_pq_sig_binding(did, disc["pq_sig_pub"], disc["pq_sig_bind"])
    # Derived from the identity: a second gateway on the same identity agrees.
    assert _gateway(agent)._build_discovery_data()["pq_sig_pub"] == disc["pq_sig_pub"]
    assert _gateway(AgentState.generate())._build_discovery_data()["pq_sig_pub"] != disc["pq_sig_pub"]
    # Signed once: repeated discovery is identical, so the locked snapshot is too.
    assert gw._build_discovery_data() == disc
    snap = lf.build_snapshot(gw)
    assert snap["discovery"] == disc
    face = lf.LockedGatewayFace(None, GatewayConfig(public_url="wss://gw.example:7474"), snap)
    assert face._build_discovery_data() == disc
    # /restore swaps the identity: the key follows.
    gw.agent = AgentState.generate()
    gw._identity_replaced()
    new = gw._build_discovery_data()
    assert new["pq_sig_pub"] != disc["pq_sig_pub"]
    assert re_.verify_pq_sig_binding(pub_key_to_did(gw.agent.identity_pub_bytes),
                                     new["pq_sig_pub"], new["pq_sig_bind"])


# ── envelope round trips ───────────────────────────────────────────────────


@pytest.mark.parametrize("size", [0, 900, 1023 - 60, 3000, 15000, 60000, 120000])
def test_round_trip_per_bucket(size):
    inner = {"type": "dm", "text": "a" * size}
    outer = _seal(inner)
    box = _box(outer)
    inner_len = len(json.dumps({**inner, "route": "/relay"}, separators=(",", ":")))
    assert len(box) - re_._BOX_FIXED == re_._bucket_for(inner_len)
    assert re_.open_envelope(outer, DID, KEYS) == ("/relay", inner)


def test_every_bucket_reached_and_largest_fits():
    seen = set()
    for size in (0, 2000, 10000, 40000, re_.MAX_INNER_BYTES - 40):
        inner = {"t": "b" * size}
        while len(re_._encode_inner(inner, "/relay")) > re_.MAX_INNER_BYTES:
            inner["t"] = inner["t"][:-1]
        o = _seal(inner)
        seen.add(len(_box(o)) - re_._BOX_FIXED)
        assert re_.open_envelope(o, DID, KEYS)[1] == inner
    assert seen == set(re_.BUCKETS)


@pytest.mark.parametrize("route", sorted(re_.ROUTES))
def test_every_route_round_trips(route):
    assert re_.open_envelope(_seal(route=route), DID, KEYS) == (route, INNER)


def test_eph_and_adm_round_trip_and_unicode():
    inner = {"text": "\u00e9\u4e2d\U0001f600", "n": 3, "nested": {"a": [1, None, True]}}
    outer = _seal(inner, eph=1, adm=b"\x01" * 16)
    assert outer["eph"] == 1 and "adm" in outer
    assert re_.open_envelope(outer, DID, KEYS) == ("/relay", inner)
    assert re_.parse_outer(outer)[:3] == (7, 1, b"\x01" * 16)


def test_seal_refuses_bad_input():
    with pytest.raises(EnvelopeError):
        _seal(route="/other")
    with pytest.raises(EnvelopeError):
        _seal({"route": "/relay"})
    with pytest.raises(EnvelopeError):
        _seal({"pxe": 1, "box": "x"})
    with pytest.raises(EnvelopeError):
        _seal({"type": "dm", "content_type": "sealed_dm"})
    with pytest.raises(EnvelopeError):
        _seal({"t": "a" * re_.MAX_INNER_BYTES})
    with pytest.raises(EnvelopeError):
        _seal({"f": 1.5e400})
    with pytest.raises(EnvelopeError):
        _seal(eph=2)
    with pytest.raises(EnvelopeError):
        _seal(eph=True)
    with pytest.raises(EnvelopeError):
        _seal(adm=b"")
    with pytest.raises(EnvelopeError):
        _seal(adm=b"x" * 15)
    with pytest.raises(EnvelopeError):
        _seal(adm=b"x" * 17)
    with pytest.raises(EnvelopeError):
        re_.seal(INNER, "/relay", DID, 2**32, PUB7)
    with pytest.raises(EnvelopeError):
        re_.seal(INNER, "/relay", "did:web:x", 7, PUB7)
    with pytest.raises(EnvelopeError):
        re_.seal(INNER, "/relay", DID, 7, PUB7[:-1])


# ── envelope tampering ─────────────────────────────────────────────────────


def test_every_box_byte_region_tampered_is_refused():
    outer = _seal()
    box = _box(outer)
    # magic, epoch, KEM ciphertext (ML-KEM and P-384 parts), nonce, body, tag
    for i in (0, 3, 4, 7, 8, 100, 8 + 1568, 8 + 1664, 8 + 1665, 8 + 1665 + 11,
              8 + 1665 + 12, len(box) - 17, len(box) - 1):
        b = bytearray(box)
        b[i] ^= 0x01
        _refused(_with_box(outer, b))


def test_outer_field_tampering_is_refused():
    outer = _seal(adm=b"\x02" * 16)
    for change in (
        {"pxe": 2}, {"pxe": True}, {"pxe": "1"}, {"epoch": 8}, {"epoch": -1}, {"epoch": 2**32},
        {"epoch": 7.0}, {"epoch": True}, {"eph": 1}, {"eph": 2}, {"eph": True}, {"eph": None},
        {"box": outer["box"] + "A"}, {"box": outer["box"][:-1]}, {"box": outer["box"] + "="},
        {"box": outer["box"].replace("-", "+").replace("_", "/")}, {"box": ""}, {"box": 1},
        {"adm": ""}, {"adm": "AA=="}, {"adm": "A" * 200}, {"adm": re_.b64u(b"x" * 15)}, {"adm": re_.b64u(b"x" * 17)}, {"adm": 5}, {"extra": 1},
    ):
        _refused({**outer, **change})
    for drop in ("pxe", "epoch", "eph", "box"):
        _refused({k: v for k, v in outer.items() if k != drop})
    _refused([outer])
    _refused(None)
    _refused(json.dumps(outer))


def test_adm_is_outside_the_box():
    outer = _seal(adm=b"\x02" * 16)
    other = {**outer, "adm": re_.b64u(b"\x03" * 16)}
    assert re_.open_envelope(other, DID, KEYS) == ("/relay", INNER)
    assert re_.open_envelope({k: v for k, v in outer.items() if k != "adm"}, DID, KEYS)[1] == INNER


def test_wrong_did_and_wrong_epoch_key_are_refused():
    outer = _seal()
    other = pub_key_to_did(Ed25519PrivateKey.generate().public_key().public_bytes_raw())
    _refused(outer, did=other)
    _refused(outer, keys={8: KEYS[8]})
    _refused(outer, keys={7: KEYS[8]})
    _refused(outer, keys={7: (SEED8, PUB7)})  # right pub, wrong seed
    _refused(outer, keys={7: (SEED7, PUB8)})  # right seed, wrong pub in the key schedule
    _refused(outer, keys={7: (SEED7[:-1], PUB7)})
    _refused(outer, keys={})
    # The box's own epoch must equal the outer epoch even when that key exists.
    b = _box(outer)
    b[4:8] = (8).to_bytes(4, "big")
    _refused({**_with_box(outer, b), "epoch": 8})


def test_truncated_and_extended_are_refused():
    outer = _seal()
    box = _box(outer)
    for n in (0, 4, 8, 100, 1677, 1689, len(box) - 1, len(box) - 16):
        _refused(_with_box(outer, box[:n]))
    for extra in (b"\x00", b"\x00" * 16, b"\x00" * (re_.BUCKETS[1] - re_.BUCKETS[0])):
        _refused(_with_box(outer, box + extra))


def _forge(plain: bytes, epoch=7, eph=0, did=DID, pub=PUB7) -> dict:
    """A correctly encrypted box around arbitrary plaintext (padding included)."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    from proxion_messenger_core.pq_kem import kem1024_encapsulate
    kem_ct, ss = kem1024_encapsulate(pub)
    key = re_._derive_key(ss, kem_ct, pub)
    nonce = bytes(12)
    ct = AESGCM(key).encrypt(nonce, plain, re_._aad(did, epoch, eph, kem_ct, len(plain)))
    box = re_.MAGIC + epoch.to_bytes(4, "big") + kem_ct + nonce + ct
    return {"pxe": 1, "epoch": epoch, "eph": eph, "box": re_.b64u(box)}


def _pad(body: bytes, bucket: int, marker=b"\x80", fill=b"\x00") -> bytes:
    return body + marker + fill * (bucket - len(body) - 1)


def test_forge_helper_matches_real_envelopes():
    body = json.dumps({**INNER, "route": "/relay"}, separators=(",", ":")).encode()
    assert re_.open_envelope(_forge(_pad(body, 1024)), DID, KEYS) == ("/relay", INNER)


def test_bad_padding_is_refused():
    body = json.dumps({**INNER, "route": "/relay"}, separators=(",", ":")).encode()
    _refused(_forge(_pad(body, 1024, marker=b"\x81")))
    _refused(_forge(_pad(body, 1024, marker=b"\x00")))
    _refused(_forge(_pad(body, 1024, fill=b"\x01")))
    bad = bytearray(_pad(body, 1024))
    bad[-1] = 0x80
    _refused(_forge(bytes(bad)))
    _refused(_forge(b"\x00" * 1024))
    _refused(_forge(b"\x80" + b"\x00" * 1023))  # empty inner
    # Padded into a bigger bucket than needed.
    _refused(_forge(_pad(body, 4096)))
    # A bucket size that is not one of the five.
    _refused(_forge(_pad(body, 2048)))


@pytest.mark.parametrize("inner", [
    {"type": "dm"},                                            # no route
    {"type": "dm", "route": "/elsewhere"},
    {"type": "dm", "route": 1},
    {"type": "dm", "route": "/relay", "pxe": 1},
    {"type": "dm", "route": "/relay", "content_type": "sealed_dm"},
])
def test_bad_inner_is_refused(inner):
    body = json.dumps(inner, separators=(",", ":")).encode()
    _refused(_forge(_pad(body, 1024)))


@pytest.mark.parametrize("body", [
    b'["/relay"]', b'"x"', b"1", b"null", b"{", b'{"route":"/relay","a":NaN}',
    b'{"route":"/relay","a":Infinity}', b'{"route":"/relay","route":"/invite"}',
    b'{"route":"/relay","t":"\xff"}', b'{"route":"/relay","d":' + b"[" * 5000 + b"]" * 5000 + b"}",
])
def test_malformed_inner_json_is_refused(body):
    _refused(_forge(_pad(body, re_._bucket_for(len(body)))))


def test_nesting_depth_limit():
    def nest(n):
        v: object = 1
        for _ in range(n - 1):
            v = [v]
        return v
    ok = {"d": nest(re_.MAX_INNER_DEPTH)}  # the object plus 31 lists
    assert re_.open_envelope(_seal(ok), DID, KEYS)[1] == ok
    with pytest.raises(EnvelopeError):
        _seal({"d": nest(re_.MAX_INNER_DEPTH + 1)})
    body = json.dumps({"route": "/relay", "d": nest(re_.MAX_INNER_DEPTH + 1)}).encode()
    _refused(_forge(_pad(body, 1024)))


def test_oversize_is_refused():
    big = "A" * (re_.MAX_BOX_CHARS + 4)
    _refused({"pxe": 1, "epoch": 7, "eph": 0, "box": big})
    body = json.dumps({"route": "/relay", "t": "a" * (re_.BUCKETS[-1] - 30)}).encode()[: re_.BUCKETS[-1]]
    _refused(_forge(body + b"\x00" * (re_.BUCKETS[-1] - len(body))))


def test_vectors_reproduce():
    for v in VECTORS["envelopes"]:
        seed = bytes.fromhex(v["inbound_seed"])
        pub, _ = kem1024_keypair(seed)
        assert re_.b64u(pub) == v["inbound_pub"]
        kem_ct = re_.unb64u(v["kem_ct"], 10_000)
        ss = bytes.fromhex(v["shared_secret"])
        inner_json = re_._encode_inner(v["inner"], v["route"])
        assert inner_json.decode() == v["inner_json"]
        assert re_._bucket_for(len(inner_json)) == v["bucket"]
        assert re_._derive_key(ss, kem_ct, pub).hex() == v["key"]
        assert re_._aad(v["recipient_did"], v["epoch"], v["eph"], kem_ct, v["bucket"]).hex() == v["aad"]
        box = re_._seal_with(inner_json, v["recipient_did"], v["epoch"], v["eph"], pub, kem_ct, ss,
                             bytes.fromhex(v["nonce"]))
        assert re_.b64u(box) == v["outer"]["box"]
        route, inner = re_.open_envelope(v["outer"], v["recipient_did"], {v["epoch"]: (seed, pub)})
        assert (route, inner) == (v["route"], v["inner"])
    d = VECTORS["descriptor"]
    body = {k: d["descriptor"][k] for k in re_._DESCRIPTOR_FIELDS}
    assert re_.canonical_json(body).decode() == d["canonical_json"]
    assert re_._descriptor_message(body).hex() == d["signed_message"]
    assert re_.b64u(ED.sign(bytes.fromhex(d["signed_message"]))) == d["descriptor"]["sig"]
    pq_pub = re_.unb64u(VECTORS["identity"]["pq_sig_pub"], 10_000)
    epoch, pub = re_.verify_descriptor(d["descriptor"], VECTORS["identity"]["did"], pq_pub, d["now"])
    assert epoch == d["descriptor"]["epoch"] and re_.b64u(pub) == d["descriptor"]["pub"]


def test_fuzz_random_outer_and_boxes_never_escape():
    rng = random.Random(649)
    valid = _seal()
    vbox = _box(valid)
    for _ in range(400):
        kind = rng.randrange(4)
        if kind == 0:
            box = bytes(rng.getrandbits(8) for _ in range(rng.choice([0, 10, 1700, len(vbox)])))
        elif kind == 1:
            box = bytearray(vbox)
            for _ in range(rng.randrange(1, 6)):
                box[rng.randrange(len(box))] ^= rng.randrange(1, 256)  # always a change
            if bytes(box) == vbox:  # two flips of one byte can cancel out
                box[0] ^= 1
        elif kind == 2:
            box = re_.MAGIC + (7).to_bytes(4, "big") + bytes(rng.getrandbits(8) for _ in range(len(vbox) - 8))
        else:
            box = vbox[: rng.randrange(len(vbox))]
        _refused(_with_box(valid, box))
    for _ in range(200):
        junk = {rng.choice(["pxe", "epoch", "eph", "box", "adm", "x"]):
                rng.choice([0, 1, -1, 2**40, "", "AAAA", None, [], {}, 1.0, True])
                for _ in range(rng.randrange(6))}
        _refused(junk)
    assert re_.open_envelope(valid, DID, KEYS) == ("/relay", INNER)


# ── inbound key descriptors ────────────────────────────────────────────────


def _desc(epoch=7, nb=NOW - 3600, na=NOW + 86400, pub=PUB7, ed=ED, pq=PQ, did=DID):
    return re_.build_descriptor(did, epoch, nb, na, pub, ed, pq)


def _verify(desc, did=DID, pq_pub=PQ_PUB, now=NOW, last=None):
    return re_.verify_descriptor(desc, did, pq_pub, now, last)


def test_descriptor_round_trip_and_feeds_seal():
    d = _desc()
    epoch, pub = _verify(d)
    assert (epoch, pub) == (7, PUB7)
    assert _verify(d, last=7) == (7, PUB7)
    assert _verify(d, last=3) == (7, PUB7)
    assert re_.open_envelope(re_.seal(INNER, "/relay", DID, epoch, pub), DID, KEYS)[1] == INNER
    assert set(d) == {"v", "did", "alg", "epoch", "not_before", "not_after", "pub", "caps", "sig", "pq_sig"}


@pytest.mark.parametrize("field,value", [
    ("v", 1), ("v", 3), ("v", True), ("did", "did:key:z6MkOther"), ("alg", "X25519"), ("epoch", 8), ("epoch", -1),
    ("not_before", NOW - 3599), ("not_after", NOW + 86401), ("pub", re_.b64u(PUB8)),
    ("pub", re_.b64u(PUB7) + "="), ("caps", {"pxe": 0}), ("caps", {}), ("caps", {"pxe": 1, "x": 1}),
    ("caps", {"pxe": True}), ("caps", {"pxe": 1, "x": "y"}), ("caps", [1]),
])
def test_descriptor_field_tamper_is_refused(field, value):
    d = _desc()
    d[field] = value
    with pytest.raises(EnvelopeError):
        _verify(d)


def test_descriptor_sig_tamper_and_shape():
    d = _desc()
    for field in ("sig", "pq_sig"):
        raw = bytearray(re_.unb64u(d[field], 10_000))
        raw[3] ^= 1
        with pytest.raises(EnvelopeError):
            _verify({**d, field: re_.b64u(bytes(raw))})
        with pytest.raises(EnvelopeError):
            _verify({k: v for k, v in d.items() if k != field})
    with pytest.raises(EnvelopeError):
        _verify({**d, "extra": 1})
    with pytest.raises(EnvelopeError):
        _verify(None)
    other_pq = re_.derive_mldsa87_key(bytes(32))
    # One signature swapped in from another, otherwise valid, descriptor.
    good_other = _desc(pq=other_pq)
    with pytest.raises(EnvelopeError):
        _verify({**d, "pq_sig": good_other["pq_sig"]})


def test_descriptor_wrong_signer_is_refused():
    other_ed = Ed25519PrivateKey.from_private_bytes(bytes(32))
    other_did = pub_key_to_did(other_ed.public_key().public_bytes_raw())
    other_pq = re_.derive_mldsa87_key(bytes(32))
    with pytest.raises(EnvelopeError):
        _verify(_desc(ed=other_ed))                      # Ed25519 from someone else
    with pytest.raises(EnvelopeError):
        _verify(_desc(pq=other_pq))                      # ML-DSA from someone else
    with pytest.raises(EnvelopeError):
        _verify(_desc(), pq_pub=other_pq.public_key().public_bytes_raw())  # pinned another key
    with pytest.raises(EnvelopeError):
        _verify(_desc(ed=other_ed, pq=other_pq, did=other_did))  # valid, but not the pinned did
    with pytest.raises(EnvelopeError):
        _verify(_desc(), pq_pub=b"short")


def test_descriptor_window_and_epoch_rollback():
    d = _desc(nb=NOW, na=NOW + 86400)
    skew = re_.DESCRIPTOR_SKEW
    assert _verify(d, now=NOW - skew)
    assert _verify(d, now=NOW + 86400 + skew - 1)
    for now in (NOW - skew - 1, NOW + 86400 + skew, 0):
        with pytest.raises(EnvelopeError):
            _verify(d, now=now)
    with pytest.raises(EnvelopeError):
        _verify(d, last=8)  # rollback to an older epoch


def test_build_descriptor_refuses_bad_windows():
    for nb, na in ((NOW, NOW), (NOW, NOW - 1), (NOW, NOW + re_.MAX_DESCRIPTOR_VALIDITY + 1), (-1, NOW)):
        with pytest.raises(EnvelopeError):
            _desc(nb=nb, na=na)
    with pytest.raises(EnvelopeError):
        _desc(pub=PUB7[:-1])
    with pytest.raises(EnvelopeError):
        _desc(epoch=2**32)


def test_canonical_json_rules():
    assert re_.canonical_json({"b": 1, "a": {"d": "x", "c": 2}}) == b'{"a":{"c":2,"d":"x"},"b":1}'
    assert re_.canonical_json({"q": 'a"b\\c'}) == b'{"q":"a\\"b\\\\c"}'
    for bad in ({"a": 1.0}, {"a": "\u00e9"}, {"a": "x\ny"}, {"\t": 1}, {"a": [1]}, {"a": None}, {"a": True}, {"a": 2**53}):
        with pytest.raises(EnvelopeError):
            re_.canonical_json(bad)


def test_vectors_are_not_stale():
    """The ML-DSA-87 vector signature still verifies after a tamper of the copy fails."""
    d = copy.deepcopy(VECTORS["descriptor"]["descriptor"])
    pq_pub = re_.unb64u(VECTORS["identity"]["pq_sig_pub"], 10_000)
    d["epoch"] += 1
    with pytest.raises(EnvelopeError):
        re_.verify_descriptor(d, VECTORS["identity"]["did"], pq_pub, VECTORS["descriptor"]["now"])
