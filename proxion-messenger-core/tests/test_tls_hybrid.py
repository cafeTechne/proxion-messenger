"""The gateway's TLS offers a post-quantum hybrid key exchange when OpenSSL allows."""

from __future__ import annotations

import shutil
import socket
import ssl
import subprocess
import threading

import pytest

from proxion_messenger_core.network import hybrid_tls_available, make_server_tls_context
from proxion_messenger_core.tls import ensure_self_signed_cert


def _openssl_client_version() -> tuple[int, int]:
    exe = shutil.which("openssl")
    if not exe:
        return (0, 0)
    out = subprocess.run([exe, "version"], capture_output=True, text=True).stdout.split()
    try:
        major, minor = out[1].split(".")[:2]
        return (int(major), int(minor))
    except (IndexError, ValueError):
        return (0, 0)


@pytest.mark.skipif(not hybrid_tls_available(), reason="this Python's OpenSSL predates 3.5")
@pytest.mark.skipif(_openssl_client_version() < (3, 5), reason="no OpenSSL 3.5+ client to connect with")
def test_gateway_tls_negotiates_x25519mlkem768(tmp_path):
    cert, key = ensure_self_signed_cert(tmp_path)
    ctx = make_server_tls_context(str(cert), str(key))
    listener = socket.create_server(("127.0.0.1", 0))
    port = listener.getsockname()[1]

    def serve():
        conn, _ = listener.accept()
        try:
            with ctx.wrap_socket(conn, server_side=True) as tls:
                tls.recv(1)
        except (ssl.SSLError, OSError):
            pass

    worker = threading.Thread(target=serve, daemon=True)
    worker.start()
    try:
        # A client that offers only the hybrid group: the handshake succeeds only if
        # the server accepts it.
        result = subprocess.run(
            ["openssl", "s_client", "-connect", f"127.0.0.1:{port}", "-groups", "X25519MLKEM768", "-tls1_3", "-brief"],
            input="", capture_output=True, text=True, timeout=30,
        )
    finally:
        listener.close()
        worker.join(timeout=5)
    output = result.stdout + result.stderr
    assert "X25519MLKEM768" in output, output
    assert "Protocol version: TLSv1.3" in output, output


def test_server_context_refuses_tls_1_1(tmp_path):
    cert, key = ensure_self_signed_cert(tmp_path)
    assert make_server_tls_context(str(cert), str(key)).minimum_version == ssl.TLSVersion.TLSv1_2
