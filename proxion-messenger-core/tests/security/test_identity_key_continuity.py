"""R10: Identity key continuity and rollover workflow tests."""
import uuid
import pytest

from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))


def test_record_identity_key_first_seen(store):
    store.record_identity_key_seen("https://alice.example/profile", "aabbcc" * 10 + "aa", trusted=True)
    history = store.get_identity_key_history("https://alice.example/profile")
    assert len(history) == 1
    assert history[0]["trusted"] == 1


def test_known_webid_key_change_creates_rollover_event(store):
    identity = "https://alice.example/profile"
    old_key = "aa" * 32
    new_key = "bb" * 32
    store.record_identity_key_seen(identity, old_key, trusted=True)
    # Simulate seeing new key
    store.record_identity_key_seen(identity, new_key, trusted=False)
    event_id = str(uuid.uuid4())
    store.open_identity_rollover_event(
        id=event_id,
        identity=identity,
        old_pubkey_hex=old_key,
        new_pubkey_hex=new_key,
    )
    pending = store.get_pending_rollover_for_identity(identity)
    assert pending is not None
    assert pending["old_pubkey_hex"] == old_key
    assert pending["new_pubkey_hex"] == new_key






def test_is_trusted_returns_none_for_unseen_key(store):
    result = store.is_trusted_identity_key("https://unknown.example", "aa" * 32)
    assert result is None
