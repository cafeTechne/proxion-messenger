"""Which request origins and peers the gateway trusts."""

from __future__ import annotations

from proxion_messenger_core.gateway import ProxionGateway


class TestBackupAuth:
    def test_is_trusted_origin_no_origin_loopback(self):
        """No-Origin request from loopback is trusted even without token."""
        assert ProxionGateway._is_trusted_origin(b"", 8080, "127.0.0.1") is True

    def test_is_trusted_origin_no_origin_loopback_ipv6(self):
        assert ProxionGateway._is_trusted_origin(b"", 8080, "::1") is True

    def test_is_trusted_origin_no_origin_nonloopback(self):
        """No-Origin from a non-loopback IP is NOT trusted."""
        assert ProxionGateway._is_trusted_origin(b"", 8080, "10.0.0.5") is False

    def test_is_trusted_origin_no_origin_empty_peer(self):
        """Empty peer string is treated as local (in-process / test scenario)."""
        assert ProxionGateway._is_trusted_origin(b"", 8080, "") is True

    def test_is_trusted_origin_localhost_origin(self):
        origin = b"http://localhost:8080"
        assert ProxionGateway._is_trusted_origin(origin, 8080, "127.0.0.1") is True

    def test_local_origin_from_remote_peer_is_forged(self):
        # The gateway's page and the desktop webview connect from loopback, so a
        # local Origin arriving from a LAN or proxied peer was set by the caller.
        origin = b"http://localhost:8080"
        assert ProxionGateway._is_trusted_origin(origin, 8080, "10.0.0.5") is False
        assert ProxionGateway._is_trusted_origin(origin, 8080, "proxied") is False

    def test_is_trusted_origin_wrong_port(self):
        origin = b"http://localhost:9999"
        assert ProxionGateway._is_trusted_origin(origin, 8080, "") is False

    def test_is_trusted_origin_tauri(self):
        assert ProxionGateway._is_trusted_origin(b"tauri://localhost", 8080, "127.0.0.1") is True
        assert ProxionGateway._is_trusted_origin(b"tauri://localhost", 8080, "1.2.3.4") is False

    def test_is_trusted_origin_external(self):
        assert ProxionGateway._is_trusted_origin(b"https://evil.com", 8080, "") is False

def test_null_origin_not_trusted():
    """b'null' origin must NOT be trusted (sandboxed-iframe bypass)."""
    assert not ProxionGateway._is_trusted_origin(b"null", 8080)

def test_empty_bytes_origin_not_trusted():
    """b'' (explicit empty) is falsy and handled the same as absent — trusted."""
    # Empty bytes is falsy so `not origin` is True → trusted (same as no header)
    assert ProxionGateway._is_trusted_origin(b"", 8080)

def test_absent_origin_trusted():
    """No Origin header (b'' or None) is trusted — cannot be spoofed cross-origin."""
    assert ProxionGateway._is_trusted_origin(b"", 8080)
    assert ProxionGateway._is_trusted_origin(None, 8080)

def test_tauri_origin_trusted():
    """tauri://localhost must remain trusted for the desktop app."""
    assert ProxionGateway._is_trusted_origin(b"tauri://localhost", 8080)

def test_localhost_origin_trusted():
    """http://localhost:{port} must remain trusted."""
    assert ProxionGateway._is_trusted_origin(b"http://localhost:8080", 8080)

def test_foreign_origin_not_trusted():
    """An arbitrary remote origin must be rejected."""
    assert not ProxionGateway._is_trusted_origin(b"https://evil.example.com", 8080)

def test_is_trusted_origin_null_string_rejected():
    """The string 'null' (as bytes) must not be trusted, even without leading/trailing spaces."""
    for variant in (b"null", b"NULL", b"Null"):
        assert not ProxionGateway._is_trusted_origin(variant, 8080), (
            f"Origin {variant!r} should not be trusted"
        )
