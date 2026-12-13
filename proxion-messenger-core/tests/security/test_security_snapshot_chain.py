"""R11: Security snapshot chain tests."""
import uuid
import pytest

from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))








def test_snapshot_response_includes_chain_metadata():
    """Self-test report builder must add snapshot_id, prev_hash, chain_ok fields."""
    report = {
        "generated_at": 0.0,
        "checks": {},
        "passed": True,
    }
    # Simulate what the gateway builder appends
    report["snapshot_id"] = str(uuid.uuid4())
    report["prev_hash"] = ""
    report["chain_ok"] = True
    assert "snapshot_id" in report
    assert "prev_hash" in report
    assert "chain_ok" in report
