from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from proxion_messenger_core.pq_kem import (
    MLKEM1024_P384_CT_BYTES,
    MLKEM1024_P384_PUB_BYTES,
    MLKEM1024_P384_SS_BYTES,
    kem1024_decapsulate,
    kem1024_encapsulate,
    kem1024_keypair,
)

WEB = Path(__file__).resolve().parents[2] / "web"


def test_mlkem1024_p384_roundtrip_and_tamper():
    pk, sk = kem1024_keypair(hashlib.sha256(b"py-kem1024-seed").digest())
    assert len(pk) == MLKEM1024_P384_PUB_BYTES == 1665
    ct, ss = kem1024_encapsulate(pk)
    assert len(ct) == MLKEM1024_P384_CT_BYTES == 1665
    assert len(ss) == MLKEM1024_P384_SS_BYTES == 32
    assert kem1024_decapsulate(ct, sk) == ss
    # Tamper ML-KEM-1024 ciphertext byte -> unrelated shared secret
    bad_pq = bytearray(ct)
    bad_pq[0] ^= 1
    assert kem1024_decapsulate(bytes(bad_pq), sk) != ss


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_mlkem1024_p384_cross_language_interop():
    seed = hashlib.sha256(b"cross-lang-kem1024").digest()
    js_script = """
import { kem1024KeyPair, kem1024Encapsulate, kem1024Decapsulate } from './pq-kem.js';
const hex = s => Uint8Array.from(s.match(/../g).map(b => parseInt(b, 16)));
const toHex = u => Buffer.from(u).toString('hex');
const [mode, a, b] = process.argv.slice(1);
if (mode === 'encap') {
    const keys = kem1024KeyPair(hex(a));
    const { cipherText, sharedSecret } = kem1024Encapsulate(keys.publicKey);
    console.log(JSON.stringify({ pk: toHex(keys.publicKey), ct: toHex(cipherText), ss: toHex(sharedSecret) }));
} else {
    console.log(JSON.stringify({ ss: toHex(kem1024Decapsulate(hex(a), hex(b))) }));
}
"""
    # JS keygen + encapsulate -> Python decapsulate
    out = subprocess.run(
        ["node", "--input-type=module", "-e", js_script, "encap", seed.hex()],
        cwd=WEB, capture_output=True, encoding="utf-8", timeout=60, check=True,
    )
    data = json.loads(out.stdout.strip().splitlines()[-1])
    py_pk, py_sk = kem1024_keypair(seed)
    assert py_pk.hex() == data["pk"]
    assert kem1024_decapsulate(bytes.fromhex(data["ct"]), py_sk).hex() == data["ss"]

    # Python encapsulate -> JS decapsulate
    py_ct, py_ss = kem1024_encapsulate(py_pk)
    out2 = subprocess.run(
        ["node", "--input-type=module", "-e", js_script, "decap", py_ct.hex(), seed.hex()],
        cwd=WEB, capture_output=True, encoding="utf-8", timeout=60, check=True,
    )
    data2 = json.loads(out2.stdout.strip().splitlines()[-1])
    assert data2["ss"] == py_ss.hex()


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_mlkem1024_p384_wasm_interop():
    # The web client's wasm Worker engine (pq.wasm + WebCrypto P-384) both ways.
    seed = hashlib.sha256(b"cross-lang-kem1024-wasm").digest()
    js_script = """
import { readFileSync } from 'node:fs';
import * as noble from './pq.bundle.js';
import { createPqEngine } from './pq-worker.js';
const hex = s => Uint8Array.from(s.match(/../g).map(b => parseInt(b, 16)));
const toHex = u => Buffer.from(u).toString('hex');
const engine = await createPqEngine(readFileSync('./pq.wasm'), { p384: noble.p384 });
const [seed, ct] = process.argv.slice(1);
const publicKey = await engine.run('kem.keygen', { seed: hex(seed) });
const enc = await engine.run('kem.encaps', { publicKey });
const ss = await engine.run('kem.decaps', { seed: hex(seed), cipherText: hex(ct) });
console.log(JSON.stringify({ pk: toHex(publicKey), ct: toHex(enc.cipherText), ss: toHex(enc.sharedSecret), dec: toHex(ss) }));
"""
    py_pk, py_sk = kem1024_keypair(seed)
    py_ct, py_ss = kem1024_encapsulate(py_pk)
    out = subprocess.run(
        ["node", "--input-type=module", "-e", js_script, seed.hex(), py_ct.hex()],
        cwd=WEB, capture_output=True, encoding="utf-8", timeout=60, check=True,
    )
    data = json.loads(out.stdout.strip().splitlines()[-1])
    assert data["pk"] == py_pk.hex()
    assert kem1024_decapsulate(bytes.fromhex(data["ct"]), py_sk).hex() == data["ss"]
    assert data["dec"] == py_ss.hex()
