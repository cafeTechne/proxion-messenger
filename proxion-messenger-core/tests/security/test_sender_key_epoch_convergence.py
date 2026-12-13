"""Tests for group sender key epoch convergence (Round 20)."""
import pytest
from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))


def test_epoch_starts_at_one(store):
    """Default epoch for a newly saved sender key is 1."""
    store.save_sender_key("room-x", "alice@example.org", "ck==", 0)
    assert store.get_sender_key_epoch("room-x", "alice@example.org") == 1


def test_sender_key_rotation_bumps_epoch(store):
    """bump_sender_key_epoch increments the epoch and returns the new value."""
    store.save_sender_key("room-y", "bob@example.org", "ck==", 0)
    assert store.get_sender_key_epoch("room-y", "bob@example.org") == 1

    new_epoch = store.bump_sender_key_epoch("room-y", "bob@example.org")
    assert new_epoch == 2
    assert store.get_sender_key_epoch("room-y", "bob@example.org") == 2

