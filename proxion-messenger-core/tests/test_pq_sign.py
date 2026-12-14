from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
from pathlib import Path

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric import mldsa

WEB = Path(__file__).resolve().parents[2] / "web"
VECTORS = json.loads((WEB / "test-vectors" / "pq-dsa.json").read_text())


def test_ml_dsa65_keygen_matches_nist_vectors():
    for case in VECTORS["ml_dsa65_keygen"]:
        key = mldsa.MLDSA65PrivateKey.from_seed_bytes(bytes.fromhex(case["seed"]))
        assert key.public_key().public_bytes_raw().hex() == case["pk"]


def test_ml_dsa65_sigver_matches_nist_vectors():
    for case in VECTORS["ml_dsa65_sigver"]:
        public = mldsa.MLDSA65PublicKey.from_public_bytes(bytes.fromhex(case["pk"]))
        try:
            public.verify(bytes.fromhex(case["signature"]), bytes.fromhex(case["message"]), bytes.fromhex(case["context"]))
            ok = True
        except (InvalidSignature, ValueError):
            ok = False
        assert ok is case["testPassed"], case["tcId"]


SCRIPT = """
import { mldsaKeyPair, mldsaSign } from './pq-sign.js';
const seed = Uint8Array.from(process.argv[1].match(/../g).map(b => parseInt(b, 16)));
const { publicKey, secretKey } = mldsaKeyPair(seed);
const sig = mldsaSign(secretKey, new TextEncoder().encode('envelope'), 'proxion-dm-envelope-v1');
console.log(JSON.stringify({ pk: Buffer.from(publicKey).toString('hex'), sig: Buffer.from(sig).toString('hex') }));
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_browser_signature_verifies_in_the_gateway():
    seed = hashlib.sha256(b"cross-language").digest()
    out = subprocess.run(["node", "--input-type=module", "-e", SCRIPT, seed.hex()], cwd=WEB, capture_output=True, text=True, timeout=60, check=True)
    data = json.loads(out.stdout.strip().splitlines()[-1])
    key = mldsa.MLDSA65PrivateKey.from_seed_bytes(seed)
    assert key.public_key().public_bytes_raw().hex() == data["pk"]
    key.public_key().verify(bytes.fromhex(data["sig"]), b"envelope", b"proxion-dm-envelope-v1")
    with pytest.raises(InvalidSignature):
        key.public_key().verify(bytes.fromhex(data["sig"]), b"envelope", b"proxion-other-v1")


SCRIPT_87 = """
import { mldsa87KeyPair, mldsa87Sign } from './pq-sign.js';
const seed = Uint8Array.from(process.argv[1].match(/../g).map(b => parseInt(b, 16)));
const { publicKey, secretKey } = mldsa87KeyPair(seed);
const sig = mldsa87Sign(secretKey, new TextEncoder().encode('envelope'), 'proxion-dm-envelope-v2');
console.log(JSON.stringify({ pk: Buffer.from(publicKey).toString('hex'), sig: Buffer.from(sig).toString('hex') }));
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_browser_mldsa87_signature_verifies_in_the_gateway():
    seed = hashlib.sha256(b"cross-language-mldsa87").digest()
    out = subprocess.run(["node", "--input-type=module", "-e", SCRIPT_87, seed.hex()], cwd=WEB, capture_output=True, text=True, timeout=60, check=True)
    data = json.loads(out.stdout.strip().splitlines()[-1])
    key = mldsa.MLDSA87PrivateKey.from_seed_bytes(seed)
    assert len(data["pk"]) // 2 == 2592
    assert len(data["sig"]) // 2 == 4627
    assert key.public_key().public_bytes_raw().hex() == data["pk"]
    key.public_key().verify(bytes.fromhex(data["sig"]), b"envelope", b"proxion-dm-envelope-v2")
    with pytest.raises(InvalidSignature):
        key.public_key().verify(bytes.fromhex(data["sig"]), b"envelope", b"proxion-other-v1")
