"""Store/crypto-level tests for MVP-critical flows.

No live WebSocket server required — exercises LocalStore and crypto primitives
directly to verify the state invariants backing each critical user journey.
"""
import pytest

from proxion_messenger_core._store import _sqlite
from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    db = tmp_path / "test.db"
    return LocalStore(str(db))


def _insert_message_with_seq(store, thread_id, message_id, content="hello", seq=None):
    conn = _sqlite.connect(store.db_path)
    conn.execute(
        """INSERT INTO messages
           (message_id, thread_id, thread_type, from_webid, content, timestamp, seq)
           VALUES (?, ?, 'dm', 'did:web:alice.example', ?, datetime('now'), ?)""",
        (message_id, thread_id, content, seq),
    )
    conn.commit()
    conn.close()


def test_onboarding_and_contact_bootstrap_flow(store):
    """Onboarding: register a device and upsert a contact — state persists correctly."""
    store.register_device("device-abc", "did:web:alice.example", "Ed25519PublicKeyB64==", "alice-laptop")
    devices = store.list_devices("did:web:alice.example")
    assert any(d["device_id"] == "device-abc" for d in devices)

    store.upsert_contact("did:web:bob.example", "Bob", source="invite")
    contacts = store.get_all_contacts()
    assert any(c["webid"] == "did:web:bob.example" for c in contacts)
