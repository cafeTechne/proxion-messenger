#!/usr/bin/env bash
# Build the gateway sidecar for Intel Macs back to Catalina (10.15), on the
# macos-15-intel runner. Release and CI both run this, so CI catches a break
# before a tag does.
#
# Two things keep the result running on Catalina: the python.org framework
# Python (its x86_64 slice targets 10.15; actions/setup-python builds target the
# runner's macOS and would quietly produce an 11.0+-only sidecar), and
# MACOSX_DEPLOYMENT_TARGET=10.15 for everything compiled here and in later steps
# (Rust/Tauri included). Python 3.14 because its python.org build bundles
# OpenSSL 3.5, which the frozen TLS self-test requires (3.12 bundles 3.0).
#
# cryptography publishes no Intel macOS wheel after 48, so it is built from
# source against a pinned OpenSSL linked statically. A dynamic build picks up
# Homebrew's libssl at build time and Python's older bundled one at run time,
# and then fails to import.
set -euo pipefail

PYTHON_VERSION=3.14.11
PYTHON_PKG_SHA256=ce89b7aaf6567e80fb08ff2e99626c5779ebf40cba81bcae477060a4b7eefbf9
OPENSSL_VERSION=3.5.10
OPENSSL_SHA256=809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03

work="${RUNNER_TEMP:-$(mktemp -d)}"
export MACOSX_DEPLOYMENT_TARGET=10.15

curl -sSLo "$work/python.pkg" "https://www.python.org/ftp/python/$PYTHON_VERSION/python-$PYTHON_VERSION-macos11.pkg"
echo "$PYTHON_PKG_SHA256  $work/python.pkg" | shasum -a 256 -c -
sudo installer -pkg "$work/python.pkg" -target /
pybin=/Library/Frameworks/Python.framework/Versions/3.14/bin
export PATH="$pybin:$PATH"

curl -sSLo "$work/openssl.tar.gz" \
    "https://github.com/openssl/openssl/releases/download/openssl-$OPENSSL_VERSION/openssl-$OPENSSL_VERSION.tar.gz"
echo "$OPENSSL_SHA256  $work/openssl.tar.gz" | shasum -a 256 -c -
tar xzf "$work/openssl.tar.gz" -C "$work"
(
    cd "$work/openssl-$OPENSSL_VERSION"
    ./Configure darwin64-x86_64-cc no-shared no-module no-tests --prefix="$work/openssl" --libdir=lib
    make -j"$(sysctl -n hw.ncpu)" build_sw >/dev/null
    make install_sw >/dev/null
)
export OPENSSL_DIR="$work/openssl" OPENSSL_STATIC=1

# python3 -m pip: the python.org framework install ships python3/pip3 only.
python3 -m pip install "pyinstaller==6.19.0"
# sqlcipher3-wheels ships a macosx_10_15_x86_64 wheel; never build it from source.
python3 -m pip install --no-binary cryptography --only-binary sqlcipher3-wheels -e "./proxion-messenger-core[gateway]"
python3 scripts/check_sqlcipher_wheel.py
so=$(python3 -c 'import cryptography.hazmat.bindings._rust as m; print(m.__file__)')
if otool -L "$so" | grep -E 'libssl|libcrypto'; then
    echo "cryptography is linked to a shared OpenSSL" >&2
    exit 1
fi
python3 build_sidecar.py

if [ -n "${GITHUB_ENV:-}" ]; then
    echo "$pybin" >> "$GITHUB_PATH"
    echo "MACOSX_DEPLOYMENT_TARGET=10.15" >> "$GITHUB_ENV"
fi
