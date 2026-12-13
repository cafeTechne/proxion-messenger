"""Tests for attachment key lifetime controls (Round 20)."""
import time
from proxion_messenger_core.attachment_crypto import encrypt_attachment


def test_encrypt_attachment_includes_expires_at():
    """encrypt_attachment returns an expires_at timestamp in the future."""
    enc = encrypt_attachment(b"test payload")
    assert "expires_at" in enc
    assert enc["expires_at"] > time.time()
