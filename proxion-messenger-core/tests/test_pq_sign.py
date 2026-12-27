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


def test_ml_dsa87_keygen_matches_nist_vectors():
    for case in VECTORS["ml_dsa87_keygen"]:
        key = mldsa.MLDSA87PrivateKey.from_seed_bytes(bytes.fromhex(case["seed"]))
        assert key.public_key().public_bytes_raw().hex() == case["pk"]


def test_ml_dsa87_sigver_matches_nist_vectors():
    for case in VECTORS["ml_dsa87_sigver"]:
        public = mldsa.MLDSA87PublicKey.from_public_bytes(bytes.fromhex(case["pk"]))
        try:
            public.verify(bytes.fromhex(case["signature"]), bytes.fromhex(case["message"]), bytes.fromhex(case["context"]))
            ok = True
        except (InvalidSignature, ValueError):
            ok = False
        assert ok is case["testPassed"], case["tcId"]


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
    out = subprocess.run(["node", "--input-type=module", "-e", SCRIPT_87, seed.hex()], cwd=WEB, capture_output=True, encoding="utf-8", timeout=60, check=True)
    data = json.loads(out.stdout.strip().splitlines()[-1])
    key = mldsa.MLDSA87PrivateKey.from_seed_bytes(seed)
    assert len(data["pk"]) // 2 == 2592
    assert len(data["sig"]) // 2 == 4627
    assert key.public_key().public_bytes_raw().hex() == data["pk"]
    key.public_key().verify(bytes.fromhex(data["sig"]), b"envelope", b"proxion-dm-envelope-v2")
    with pytest.raises(InvalidSignature):
        key.public_key().verify(bytes.fromhex(data["sig"]), b"envelope", b"proxion-other-v1")


# The same through the web client's wasm (pq.wasm in pq-worker.js's engine).
WASM_SCRIPT_87 = """
import { readFileSync } from 'node:fs';
import * as noble from './pq.bundle.js';
import { createPqEngine } from './pq-worker.js';
const hex = s => Uint8Array.from(s.match(/../g).map(b => parseInt(b, 16)));
const toHex = u => Buffer.from(u).toString('hex');
const engine = await createPqEngine(readFileSync('./pq.wasm'), { p384: noble.p384 });
const [seed, pk, sig] = process.argv.slice(1);
const { handle, publicKey } = await engine.run('dsa.load', { seed: hex(seed) });
const out = {};
for (const ctx of ['', 'proxion-device-cert-v1', 'proxion-dm-envelope-v1', 'proxion-room-keys-v1']) {
    out[ctx] = toHex(await engine.run('dsa.sign', { handle, message: new TextEncoder().encode('envelope'), ctx }));
}
const ok = await engine.run('dsa.verify', { publicKey: hex(pk), message: new TextEncoder().encode('gateway'), signature: hex(sig), ctx: 'proxion-room-keys-v1' });
console.log(JSON.stringify({ pk: toHex(publicKey), sigs: out, ok }));
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_wasm_mldsa87_signatures_verify_in_the_gateway_and_back():
    seed = hashlib.sha256(b"cross-language-mldsa87-wasm").digest()
    key = mldsa.MLDSA87PrivateKey.from_seed_bytes(seed)
    py_sig = key.sign(b"gateway", b"proxion-room-keys-v1")
    out = subprocess.run(["node", "--input-type=module", "-e", WASM_SCRIPT_87, seed.hex(),
                          key.public_key().public_bytes_raw().hex(), py_sig.hex()],
                         cwd=WEB, capture_output=True, encoding="utf-8", timeout=60, check=True)
    data = json.loads(out.stdout.strip().splitlines()[-1])
    assert key.public_key().public_bytes_raw().hex() == data["pk"]
    assert data["ok"] is True
    for ctx, sig in data["sigs"].items():
        key.public_key().verify(bytes.fromhex(sig), b"envelope", ctx.encode())
        with pytest.raises(InvalidSignature):
            key.public_key().verify(bytes.fromhex(sig), b"envelope", b"proxion-other-v1")
