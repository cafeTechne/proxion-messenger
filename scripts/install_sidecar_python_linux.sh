#!/usr/bin/env bash
# Install the Python that builds the Linux gateway sidecar.
#
# The sidecar must carry OpenSSL 3.5 or later for hybrid post-quantum TLS
# (X25519MLKEM768; run_gateway.py --self-test-tls checks it). actions/setup-python
# builds on Linux link the runner's system OpenSSL, which is 3.0 on ubuntu-22.04,
# the image the release builds on for glibc reach. python-build-standalone links
# its own OpenSSL statically and needs only glibc 2.17, so the frozen binary
# gets OpenSSL 3.5 whatever image builds it. Release and CI both run this.
set -euo pipefail

PBS_RELEASE=20261215
PYTHON_VERSION=3.14.11
PBS_SHA256=af8720bd1e0d71d84f3da6cbf0d8ac93fc1bc381e868f173c880a3f134bd0b19

work="${RUNNER_TEMP:-$(mktemp -d)}"
name="cpython-$PYTHON_VERSION+$PBS_RELEASE-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"
curl -sSLo "$work/python.tar.gz" \
    "https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_RELEASE/${name//+/%2B}"
echo "$PBS_SHA256  $work/python.tar.gz" | sha256sum -c -
tar xzf "$work/python.tar.gz" -C "$work"
pybin="$work/python/bin"
"$pybin/python3" -c 'import ssl, sys; print(sys.version); print(ssl.OPENSSL_VERSION)'

if [ -n "${GITHUB_PATH:-}" ]; then
    echo "$pybin" >> "$GITHUB_PATH"
fi
