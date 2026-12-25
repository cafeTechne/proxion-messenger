"""Cross-check the Rust security core (crates/proxion-core) against this package.

Runs only when PROXION_RUST_COMPAT names the built helper:

    cd crates/proxion-core && cargo build --release --example compat
    PROXION_RUST_COMPAT=crates/proxion-core/target/release/examples/compat pytest tests/test_rust_core_compat.py

Everything sealed by one side must open on the other, keys and encodings must
match byte for byte, and both sides must refuse the same malformed input.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import random
import shutil
import subprocess
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core import relay_envelope as re_
from proxion_messenger_core.data_seal import DataSealer
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.pq_kem import kem1024_decapsulate, kem1024_encapsulate, kem1024_keypair

_HELPER = os.environ.get("PROXION_RUST_COMPAT", "")

pytestmark = pytest.mark.skipif(
    not _HELPER or not Path(_HELPER).is_file(),
    reason="set PROXION_RUST_COMPAT to the built crates/proxion-core compat example",
)

ED_SEED = bytes(range(32))
ED = Ed25519PrivateKey.from_private_bytes(ED_SEED)
DID = pub_key_to_did(ED.public_key().public_bytes_raw())
PQ = re_.derive_mldsa87_key(ED_SEED)
PQ_PUB = PQ.public_key().public_bytes_raw()
SEED = bytes(range(0x40, 0x60))
PUB, _ = kem1024_keypair(SEED)
NOW = 1_800_000_000


class _Rust:
    def __init__(self, path: str):
        self.proc = subprocess.Popen([path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                     encoding="utf-8")

    def __call__(self, op: str, **kw) -> dict:
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps({"op": op, **kw}, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        return json.loads(self.proc.stdout.readline())

    def close(self) -> None:
        if self.proc.stdin:
            self.proc.stdin.close()
        self.proc.wait(timeout=10)


@pytest.fixture(scope="module")
def rust():
    r = _Rust(_HELPER)
    yield r
    r.close()


def _refused(reply: dict) -> bool:
    return reply == {"error": True}


# ── vault keys and PXS1 ────────────────────────────────────────────────────


def test_subkeys_match(rust):
    rng = random.Random(1)
    for label in ["sqlcipher", "localstore-wrap-v1", "file:outbox", "x", "~" * 128]:
        dek = rng.randbytes(32)
        assert rust("subkey", dek=dek.hex(), label=label)["key"] == bytes(gv.subkey(dek, label)).hex()


def test_pxs1_both_ways(rust):
    rng = random.Random(2)
    for n in [0, 1, 15, 16, 17, 1000, 70_000]:
        dek, data = rng.randbytes(32), rng.randbytes(n)
        label = f"kind-{n}"
        blob = bytes.fromhex(rust("seal_pxs1", dek=dek.hex(), label=label, data=data.hex())["blob"])
        assert blob[:4] == b"PXS1" and len(blob) == 4 + 12 + n + 16
        assert gv.open_bytes(blob, dek, label) == data
        py_blob = gv.seal_bytes(data, dek, label)
        assert rust("open_pxs1", dek=dek.hex(), label=label, blob=py_blob.hex())["data"] == data.hex()
        # wrong label, wrong key, tampering: refused on both sides
        assert _refused(rust("open_pxs1", dek=dek.hex(), label=label + "x", blob=py_blob.hex()))
        assert _refused(rust("open_pxs1", dek=bytes(32).hex(), label=label, blob=py_blob.hex()))
        bad = bytearray(py_blob)
        bad[-1] ^= 1
        assert _refused(rust("open_pxs1", dek=dek.hex(), label=label, blob=bytes(bad).hex()))
        with pytest.raises(gv.VaultError):
            gv.open_bytes(blob, dek, label + "x")


def test_bound_files_both_ways(rust):
    dek = bytes(range(32))
    sealer = DataSealer(dek)
    for bind in ["outbox.json", "é.json", ""]:
        blob = bytes.fromhex(rust("seal_bound", dek=dek.hex(), label="outbox", bind=bind, data="0102")["blob"])
        assert sealer.open(blob, "outbox", bind) == b"\x01\x02"
        py_blob = sealer.seal(b"\x03", "outbox", bind)
        assert rust("open_bound", dek=dek.hex(), label="outbox", bind=bind, blob=py_blob.hex())["data"] == "03"
        assert _refused(rust("open_bound", dek=dek.hex(), label="outbox", bind=bind + "x", blob=py_blob.hex()))


def test_label_rules_match(rust):
    for label in ["", "a b", "é", "x" * 123, "x" * 124, "\x7f"]:
        try:
            gv.seal_bytes(b"x", bytes(32), label)
            py_ok = True
        except gv.VaultPolicyError:
            py_ok = False
        assert (not _refused(rust("seal_pxs1", dek=bytes(32).hex(), label=label, data=""))) == py_ok, label


# ── the hybrid KEM ─────────────────────────────────────────────────────────


def test_kem_both_ways(rust):
    rng = random.Random(3)
    for _ in range(8):
        seed = rng.randbytes(32)
        pub, _ = kem1024_keypair(seed)
        assert rust("kem_keypair", seed=seed.hex())["pub"] == pub.hex()
        ct, ss = kem1024_encapsulate(pub)
        assert rust("kem_decap", ct=ct.hex(), seed=seed.hex())["ss"] == ss.hex()
        r = rust("kem_encap", pub=pub.hex())
        assert kem1024_decapsulate(bytes.fromhex(r["ct"]), seed).hex() == r["ss"]


def test_kem_refuses_what_python_refuses(rust):
    bad_point = bytearray(PUB)
    bad_point[1568] = 0x05
    off_curve = bytearray(PUB)
    off_curve[-1] ^= 1
    # an ML-KEM public key with a coefficient >= q (12 one-bits = 4095)
    bad_mlkem = bytearray(PUB)
    bad_mlkem[0], bad_mlkem[1] = 0xFF, 0x0F
    for pub in [bytes(bad_point), bytes(off_curve), bytes(bad_mlkem), PUB[:-1]]:
        with pytest.raises(ValueError):
            kem1024_encapsulate(pub)
        assert _refused(rust("kem_encap", pub=pub.hex()))


# ── PXE1 envelopes ─────────────────────────────────────────────────────────

INNERS = [
    {"type": "dm", "from_did": "did:key:z6MkSender", "text": "hello é ☃ 😀"},
    {"type": "dm", "ts": 1767225600.123, "f": [0.1, 1e16, 1.5e-05, -0.0, 1e100, 2**53 + 1, -7],
     "esc": "\"\\\n\r\t\b\f\x01\x7f\u2028", "nested": {"a": [[{"b": None, "c": True, "d": False}]]}},
    {"type": "invite", "note": "x" * 5000},
    {"type": "big", "blob": "y" * 100_000},
    {},
]


def test_inner_encoding_is_byte_identical(rust):
    for inner in INNERS:
        for route in sorted(re_.ROUTES):
            assert rust("dumps", value={**inner, "route": route})["text"].encode() == re_._encode_inner(inner, route)


def test_pxe1_python_to_rust(rust):
    for i, inner in enumerate(INNERS):
        adm = bytes(range(16)) if i % 2 else None
        outer = re_.seal(inner, "/relay", DID, 7, PUB, eph=i % 2, adm=adm)
        r = rust("open_pxe1", outer=outer, did=DID, seed=SEED.hex(), pub=PUB.hex(), epoch=7)
        assert r == {"route": "/relay", "inner": inner}
        assert _refused(rust("open_pxe1", outer=outer, did=DID + "x", seed=SEED.hex(), pub=PUB.hex(), epoch=7))


def test_pxe1_rust_to_python(rust):
    for i, inner in enumerate(INNERS):
        adm = bytes(range(16)).hex() if i % 2 else None
        r = rust("seal_pxe1", inner=inner, route="/invite", did=DID, epoch=9, pub=PUB.hex(), eph=i % 2, adm=adm)
        outer = r["outer"]
        assert list(outer) == (["pxe", "epoch", "eph", "adm", "box"] if adm else ["pxe", "epoch", "eph", "box"])
        assert re_.parse_outer(outer)[:2] == (9, i % 2)
        route, got = re_.open_envelope(outer, DID, {9: (SEED, PUB)})
        assert (route, got) == ("/invite", inner)
        box = re_.unb64u(outer["box"], re_.MAX_BOX_CHARS)
        bucket = re_._bucket_for(len(re_._encode_inner(inner, "/invite")))
        assert len(box) == re_._BOX_FIXED + bucket


def test_pxe1_seal_refusals_match(rust):
    cases = [
        ({"route": "/x"}, "/relay"), ({"pxe": 1}, "/relay"), ({"content_type": "sealed_dm"}, "/relay"),
        ({"a": 1}, "/nope"), ({"t": "z" * re_.MAX_INNER_BYTES}, "/relay"),
    ]
    nest: object = 1
    for _ in range(re_.MAX_INNER_DEPTH):
        nest = [nest]
    cases.append(({"d": nest}, "/relay"))
    for inner, route in cases:
        with pytest.raises(re_.EnvelopeError):
            re_.seal(inner, route, DID, 7, PUB)
        assert _refused(rust("seal_pxe1", inner=inner, route=route, did=DID, epoch=7, pub=PUB.hex(), eph=0))
    ok_nest: object = 1
    for _ in range(re_.MAX_INNER_DEPTH - 1):
        ok_nest = [ok_nest]
    re_.seal({"d": ok_nest}, "/relay", DID, 7, PUB)
    assert not _refused(rust("seal_pxe1", inner={"d": ok_nest}, route="/relay", did=DID, epoch=7,
                             pub=PUB.hex(), eph=0))


def _forge(plain: bytes, epoch: int = 7, eph: int = 0) -> dict:
    """A box with a chosen plaintext (padding included), sealed correctly."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    kem_ct, ss = kem1024_encapsulate(PUB)
    key = re_._derive_key(ss, kem_ct, PUB)
    nonce = os.urandom(12)
    ct = AESGCM(key).encrypt(nonce, plain, re_._aad(DID, epoch, eph, kem_ct, len(plain)))
    box = re_.MAGIC + epoch.to_bytes(4, "big") + kem_ct + nonce + ct
    return {"pxe": 1, "epoch": epoch, "eph": eph, "box": re_.b64u(box)}


def _pad(body: bytes, bucket: int) -> bytes:
    return body + b"\x80" + b"\x00" * (bucket - len(body) - 1)


def _both(rust, outer) -> tuple[bool, bool]:
    try:
        re_.open_envelope(outer, DID, {7: (SEED, PUB)})
        py = True
    except re_.EnvelopeError:
        py = False
    rs = not _refused(rust("open_pxe1", outer=outer, did=DID, seed=SEED.hex(), pub=PUB.hex(), epoch=7))
    return py, rs



def test_pxe1_open_parity_on_forged_plaintexts(rust):
    ok = b'{"route":"/relay","t":1}'
    cases = {
        "valid": _pad(ok, 1024),
        "no marker": ok + b"\x00" * (1024 - len(ok)),
        "padded past smallest bucket": _pad(ok, 4096),
        "duplicate key": _pad(b'{"route":"/relay","t":1,"t":2}', 1024),
        "NaN": _pad(b'{"route":"/relay","t":NaN}', 1024),
        "not an object": _pad(b'["/relay"]', 1024),
        "unknown route": _pad(b'{"route":"/x"}', 1024),
        "route not a string": _pad(b'{"route":1}', 1024),
        "nested pxe": _pad(b'{"route":"/relay","pxe":1}', 1024),
        "sealed_dm": _pad(b'{"route":"/relay","content_type":"sealed_dm"}', 1024),
        "bad utf-8": _pad(b'{"route":"/relay","t":"\xff"}', 1024),
        "BOM": _pad(b'\xef\xbb\xbf{"route":"/relay"}', 1024),
        "whitespace": _pad(b' {"route" : "/relay"} ', 1024),
        "too deep": _pad(b'{"route":"/relay","d":' + b"[" * 32 + b"]" * 32 + b"}", 1024),
        "deep ok": _pad(b'{"route":"/relay","d":' + b"[" * 31 + b"]" * 31 + b"}", 1024),
        "garbage after marker": ok + b"\x80\x01" + b"\x00" * (1024 - len(ok) - 2),
        "negative zero": _pad(b'{"route":"/relay","t":-0}', 1024),
        "big int": _pad(b'{"route":"/relay","t":123456789012345678901234567890}', 1024),
    }
    for name, plain in cases.items():
        py, rs = _both(rust, _forge(plain))
        assert py == rs, name
        assert py == (name in {"valid", "whitespace", "deep ok", "negative zero", "big int"}), name


def test_pxe1_outer_parity_on_junk(rust):
    valid = re_.seal({"t": 1}, "/relay", DID, 7, PUB, adm=bytes(16))
    rng = random.Random(649)
    values = [0, 1, -1, 2**32, 2**40, "", "AAAA", None, [], {}, 1.0, True, "-0"]
    for _ in range(300):
        o = copy.deepcopy(valid)
        for _ in range(rng.randrange(1, 3)):
            k = rng.choice(["pxe", "epoch", "eph", "box", "adm", "x"])
            if rng.random() < 0.2:
                o.pop(k, None)
            else:
                o[k] = rng.choice(values)
        py, rs = _both(rust, o)
        assert py == rs, o
    box = bytearray(re_.unb64u(valid["box"], re_.MAX_BOX_CHARS))
    for _ in range(200):
        b = bytearray(box)
        b[rng.randrange(len(b))] ^= 1 << rng.randrange(8)
        o = dict(valid, box=re_.b64u(bytes(b)))
        assert _both(rust, o) == (False, False)
    for s in [valid["box"] + "=", valid["box"][:-1], valid["box"].replace("A", "+", 1), " " + valid["box"]]:
        assert _both(rust, dict(valid, box=s)) == (False, False)


# ── descriptors and the ML-DSA binding ─────────────────────────────────────


def test_identity_matches(rust):
    r = rust("identity", ed_seed=ED_SEED.hex())
    assert r["did"] == DID
    assert r["pq_sig_pub"] == re_.b64u(PQ_PUB)
    assert re_.verify_pq_sig_binding(DID, r["pq_sig_pub"], r["pq_sig_bind"])
    py_bind = re_.build_pq_sig_binding(DID, ED, PQ)
    assert rust("verify_binding", did=DID, pq_sig_pub=re_.b64u(PQ_PUB), pq_sig_bind=py_bind)["ok"] is True
    assert r["pq_sig_bind"]["ed25519"] == py_bind["ed25519"]
    swapped = {**py_bind, "mldsa87": r["pq_sig_bind"]["mldsa87"][:-2] + "AA"}
    assert rust("verify_binding", did=DID, pq_sig_pub=re_.b64u(PQ_PUB), pq_sig_bind=swapped)["ok"] is False
    assert re_.verify_pq_sig_binding(DID, re_.b64u(PQ_PUB), swapped) is False
    # Both refuse any binding version other than 2, and a binding without one.
    for v in (1, 3, True, 2.0):
        bad = {**py_bind, "v": v}
        assert rust("verify_binding", did=DID, pq_sig_pub=re_.b64u(PQ_PUB), pq_sig_bind=bad)["ok"] is False
        assert re_.verify_pq_sig_binding(DID, re_.b64u(PQ_PUB), bad) is False
    no_v = {k: py_bind[k] for k in ("ed25519", "mldsa87")}
    assert rust("verify_binding", did=DID, pq_sig_pub=re_.b64u(PQ_PUB), pq_sig_bind=no_v)["ok"] is False


def test_admission_tags_match(rust):
    rng = random.Random(11)
    for n in (0, 1, 48, 1105, 4177):
        key, box = rng.randbytes(32), rng.randbytes(n)
        epoch = rng.choice((0, 1, 8, 2**32 - 1))
        assert rust("admission_tag", key=key.hex(), epoch=epoch, box=box.hex())["adm"] == \
            re_.admission_tag(key, epoch, box).hex()


def test_descriptors_both_ways(rust):
    nb, na = NOW - 3600, NOW + 86400
    r = rust("build_descriptor", ed_seed=ED_SEED.hex(), epoch=7, not_before=nb, not_after=na, pub=PUB.hex())
    d = r["descriptor"]
    assert re_.verify_descriptor(d, DID, PQ_PUB, NOW) == (7, PUB)
    py_d = re_.build_descriptor(DID, 7, nb, na, PUB, ED, PQ)
    assert d["sig"] == py_d["sig"]
    assert {k: v for k, v in d.items() if k != "pq_sig"} == {k: v for k, v in py_d.items() if k != "pq_sig"}
    v = rust("verify_descriptor", descriptor=py_d, did=DID, pq_sig_pub=PQ_PUB.hex(), now=NOW)
    assert v == {"epoch": 7, "pub": PUB.hex()}


@pytest.mark.parametrize("field,value", [
    ("v", 1), ("v", 3), ("v", True), ("v", 2.0), ("did", "did:key:z6MkOther"), ("alg", "X25519"), ("epoch", 8),
    ("epoch", -1), ("not_before", NOW - 3599), ("not_after", NOW + 86401), ("pub", "AAAA"),
    ("caps", {"pxe": 0}), ("caps", {}), ("caps", {"pxe": 1, "x": 1}), ("caps", {"pxe": True}),
    ("caps", {"pxe": 1, "x": "y"}), ("caps", [1]), ("sig", "AAAA"), ("pq_sig", 1), ("extra", 1),
])
def test_descriptor_refusals_match(rust, field, value):
    d = re_.build_descriptor(DID, 7, NOW - 3600, NOW + 86400, PUB, ED, PQ)
    d[field] = value
    with pytest.raises(re_.EnvelopeError):
        re_.verify_descriptor(d, DID, PQ_PUB, NOW)
    assert _refused(rust("verify_descriptor", descriptor=d, did=DID, pq_sig_pub=PQ_PUB.hex(), now=NOW))


def test_descriptor_window_and_epoch_match(rust):
    nb, na = NOW - 3600, NOW + 86400
    d = re_.build_descriptor(DID, 7, nb, na, PUB, ED, PQ)
    for now, last in [(nb - 300, None), (nb - 301, None), (na + 299, None), (na + 300, None),
                      (NOW, 7), (NOW, 8), (NOW, 0)]:
        try:
            re_.verify_descriptor(d, DID, PQ_PUB, now, last)
            py = True
        except re_.EnvelopeError:
            py = False
        rs = not _refused(rust("verify_descriptor", descriptor=d, did=DID, pq_sig_pub=PQ_PUB.hex(), now=now,
                               last_epoch=last))
        assert py == rs, (now, last)


# ── the web client's wasm (pq.wasm in pq-worker.js's engine) ───────────────

_WASM_JS = """
import { readFileSync } from 'node:fs';
import * as noble from './pq.bundle.js';
import { createPqEngine } from './pq-worker.js';
const hex = s => Uint8Array.from(s.match(/../g).map(b => parseInt(b, 16)));
const toHex = u => Buffer.from(u).toString('hex');
const engine = await createPqEngine(readFileSync('./pq.wasm'), { p384: noble.p384 });
const [dsaSeed, msg, kemPub, kemSeed, ct, seeds] = process.argv.slice(1);
const { handle } = await engine.run('dsa.load', { seed: hex(dsaSeed) });
const sig = await engine.run('dsa.sign', { handle, message: hex(msg), ctx: '' });
const enc = await engine.run('kem.encaps', { publicKey: hex(kemPub) });
const dec = await engine.run('kem.decaps', { seed: hex(kemSeed), cipherText: hex(ct) });
const pubs = [];
for (const s of seeds.split(',')) pubs.push(toHex(await engine.run('kem.keygen', { seed: hex(s) })));
console.log(JSON.stringify({ sig: toHex(sig), ct: toHex(enc.cipherText), ss: toHex(enc.sharedSecret), dec: toHex(dec), pubs }));
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_wasm_signatures_and_kem_cross_the_native_core(rust):
    # Deterministic ML-DSA-87 from the wasm verifies natively (empty context,
    # as the gateway signs), the hybrid KEM crosses both ways, and hybrid keys
    # from a seed (the wasm derives the P-384 point too) match the native ones.
    web = Path(__file__).resolve().parents[2] / "web"
    seed = re_.derive_mldsa87_seed(ED_SEED)
    msg = re_._bind_message(DID, PQ_PUB)
    r = rust("kem_encap", pub=PUB.hex())
    native_ct, native_ss = r["ct"], r["ss"]
    seeds = [SEED] + [hashlib.sha256(b"wasm-keygen-%d" % i).digest() for i in range(8)]
    out = subprocess.run(["node", "--input-type=module", "-e", _WASM_JS, seed.hex(), msg.hex(), PUB.hex(), SEED.hex(), native_ct,
                          ",".join(s.hex() for s in seeds)],
                         cwd=web, capture_output=True, text=True, timeout=60, check=True)
    data = json.loads(out.stdout.strip().splitlines()[-1])
    binding = {**re_.build_pq_sig_binding(DID, ED, PQ), "mldsa87": re_.b64u(bytes.fromhex(data["sig"]))}
    assert rust("verify_binding", did=DID, pq_sig_pub=re_.b64u(PQ_PUB), pq_sig_bind=binding)["ok"] is True
    assert re_.verify_pq_sig_binding(DID, re_.b64u(PQ_PUB), binding) is True
    assert data["dec"] == native_ss
    assert rust("kem_decap", ct=data["ct"], seed=SEED.hex())["ss"] == data["ss"]
    assert data["pubs"] == [rust("kem_keypair", seed=s.hex())["pub"] for s in seeds]
    assert data["pubs"][0] == PUB.hex()
