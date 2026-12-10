from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric import mlkem

from proxion_messenger_core import pq_kem

WEB = Path(__file__).resolve().parents[2] / "web"
VECTORS = json.loads((WEB / "test-vectors" / "pq-kem.json").read_text())


def test_ml_kem768_keygen_matches_nist_vectors():
    assert VECTORS["ml_kem768_keygen"]
    for case in VECTORS["ml_kem768_keygen"]:
        key = mlkem.MLKEM768PrivateKey.from_seed_bytes(bytes.fromhex(case["d"] + case["z"]))
        assert key.public_key().public_bytes_raw().hex() == case["ek"]


def test_xwing_matches_ietf_vectors():
    assert len(VECTORS["xwing"]) == 3
    for case in VECTORS["xwing"]:
        secret, public = pq_kem.keypair(bytes.fromhex(case["seed"]))
        assert public.hex() == case["pk"]
        assert pq_kem.decapsulate(bytes.fromhex(case["ct"]), secret).hex() == case["ss"]


def test_xwing_round_trip_and_tampering():
    secret, public = pq_kem.keypair()
    assert len(public) == pq_kem.PUBLIC_KEY_BYTES
    ciphertext, shared = pq_kem.encapsulate(public)
    assert len(ciphertext) == pq_kem.CIPHERTEXT_BYTES and len(shared) == pq_kem.SHARED_SECRET_BYTES
    assert pq_kem.decapsulate(ciphertext, secret) == shared
    for index in (0, 1087, 1088, 1119):
        tampered = bytearray(ciphertext)
        tampered[index] ^= 1
        assert pq_kem.decapsulate(bytes(tampered), secret) != shared
    other, _ = pq_kem.keypair()
    assert pq_kem.decapsulate(ciphertext, other) != shared


def test_xwing_rejects_wrong_lengths():
    secret, public = pq_kem.keypair()
    with pytest.raises(ValueError):
        pq_kem.keypair(b"\x00" * 31)
    with pytest.raises(ValueError):
        pq_kem.encapsulate(public[1:])
    with pytest.raises(ValueError):
        pq_kem.decapsulate(b"\x00" * 1119, secret)
    with pytest.raises(ValueError):
        pq_kem.decapsulate(b"\x00" * 1120, b"\x00" * 64)


NODE_SCRIPT = """
import { xwingKeyPair, xwingEncapsulate, xwingDecapsulate } from './pq-kem.js';
const input = JSON.parse(process.argv[1]);
const hex = v => Uint8Array.from(v.match(/../g).map(b => parseInt(b, 16)));
const out = b => Buffer.from(b).toString('hex');
const keys = xwingKeyPair(hex(input.seed));
const toPython = xwingEncapsulate(hex(input.pythonPublic));
console.log(JSON.stringify({
  fromPython: out(xwingDecapsulate(hex(input.ct), keys.secretKey)),
  ct: out(toPython.cipherText), ss: out(toPython.sharedSecret),
}));
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_browser_and_gateway_agree_in_both_directions():
    seed = bytes(range(32))
    _, browser_public = pq_kem.keypair(seed)  # the browser derives the same pair from the seed
    ct, shared = pq_kem.encapsulate(browser_public)
    python_secret, python_public = pq_kem.keypair()
    payload = json.dumps({"seed": seed.hex(), "ct": ct.hex(), "pythonPublic": python_public.hex()})
    result = subprocess.run(
        ["node", "--input-type=module", "-e", NODE_SCRIPT, payload],
        cwd=WEB, capture_output=True, text=True, timeout=60, check=True,
    )
    answer = json.loads(result.stdout.strip().splitlines()[-1])
    assert answer["fromPython"] == shared.hex()
    assert pq_kem.decapsulate(bytes.fromhex(answer["ct"]), python_secret).hex() == answer["ss"]
