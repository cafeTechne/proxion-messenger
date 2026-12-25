#!/usr/bin/env python3
"""Download the pinned sqlcipher3-wheels wheel for this platform and compare its
sha256 with scripts/sqlcipher_wheel_hashes.txt. Exits non-zero on a mismatch."""
import hashlib
import subprocess
import sys
import tempfile
from pathlib import Path

HASHES = Path(__file__).resolve().parent / "sqlcipher_wheel_hashes.txt"


def main() -> int:
    known = {}
    for line in HASHES.read_text().splitlines():
        if line and not line.startswith("#"):
            digest, name = line.split()
            known[name] = digest
    with tempfile.TemporaryDirectory() as d:
        subprocess.run(
            [sys.executable, "-m", "pip", "download", "--no-deps", "--only-binary", ":all:",
             "sqlcipher3-wheels==0.5.7", "-d", d],
            check=True, capture_output=True,
        )
        wheels = list(Path(d).glob("*.whl"))
        if len(wheels) != 1:
            print("expected one wheel, got", wheels)
            return 1
        w = wheels[0]
        got = hashlib.sha256(w.read_bytes()).hexdigest()
        want = known.get(w.name)
        if want is None:
            print(f"no recorded hash for {w.name}")
            return 1
        if got != want:
            print(f"hash mismatch for {w.name}: {got} != {want}")
            return 1
        print(f"sqlcipher wheel hash ok: {w.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
