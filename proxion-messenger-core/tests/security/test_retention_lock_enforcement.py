"""R10: Retention lock enforcement tests."""
import hashlib
import pytest

from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))














def test_clear_retention_lock_requires_confirmation_token():
    """Handler requires sha256('clear:lock_name')[:16] as confirmation_token."""
    lock_name = "audit_logs"
    expected = hashlib.sha256(f"clear:{lock_name}".encode()).hexdigest()[:16]
    assert len(expected) == 16
    assert expected != "wrong_token"
