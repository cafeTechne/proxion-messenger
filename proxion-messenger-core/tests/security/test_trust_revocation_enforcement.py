"""R11: Trust revocation enforcement tests."""
import time
import uuid
import pytest

from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))


def _revoke(store, subject_type, subject_id, expires_at=None):
    store.create_trust_revocation(
        id=str(uuid.uuid4()),
        subject_type=subject_type,
        subject_id=subject_id,
        reason="test",
        revoked_by="owner",
        revoked_at=time.time(),
        expires_at=expires_at,
    )




def test_unrevoked_peer_did_is_not_detected(store):
    assert store.is_subject_revoked("peer_did", "did:key:notrevoked") is False
