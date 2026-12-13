"""Tests for cross-device contact verification sync (Round 20)."""
import pytest
from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))


def test_list_contact_verifications_returns_all_for_owner(store):
    """list_contact_verifications returns all records where verified_by matches."""
    store.save_contact_verification("bob@example.org", "SN-BOB-123", "alice@example.org")
    store.save_contact_verification("carol@example.org", "SN-CAROL-456", "alice@example.org")
    store.save_contact_verification("dave@example.org", "SN-DAVE-789", "bob@example.org")

    alice_records = store.list_contact_verifications("alice@example.org")
    bob_records = store.list_contact_verifications("bob@example.org")

    assert len(alice_records) == 2
    peers = {r["peer_webid"] for r in alice_records}
    assert peers == {"bob@example.org", "carol@example.org"}
    assert len(bob_records) == 1
    assert bob_records[0]["peer_webid"] == "dave@example.org"
