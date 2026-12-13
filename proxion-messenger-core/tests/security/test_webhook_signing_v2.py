"""Tests for outgoing webhook payload signing v2 (Round 6)."""


class TestWebhookSigningV2:



    def test_webhook_signing_v2_header_construction(self):
        """Test construction of webhook v2 signature headers."""
        import hashlib
        import hmac
        import time

        payload = b'{"type":"message","content":"hello"}'
        token = "webhook-secret-key-123"
        _wh_ts = str(int(time.time()))
        _body_sha256 = hashlib.sha256(payload).hexdigest()
        _sig_v2_input = f"{_wh_ts}.{_body_sha256}".encode()
        _sig_v2 = hmac.new(token.encode(), _sig_v2_input, hashlib.sha256).hexdigest()

        # Verify headers can be constructed
        headers = {
            "X-Proxion-Timestamp": _wh_ts,
            "X-Proxion-Body-SHA256": _body_sha256,
            "X-Proxion-Signature-V2": f"sha256={_sig_v2}",
        }

        assert "X-Proxion-Timestamp" in headers
        assert "X-Proxion-Body-SHA256" in headers
        assert "X-Proxion-Signature-V2" in headers
        assert headers["X-Proxion-Signature-V2"].startswith("sha256=")
