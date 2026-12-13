"""Tests for AgentState key rotation."""


import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.sealed import mailbox_id_for, seal, open_sealed

PASSPHRASE = b"rotation-test"


@pytest.fixture
def agent():
    return AgentState.generate()


# ---------------------------------------------------------------------------
# rotate_store_key
# ---------------------------------------------------------------------------

def test_rotate_store_key_returns_old_key(agent):
    old_key = agent.store_key
    returned = agent.rotate_store_key()
    assert returned is old_key


def test_rotate_store_key_changes_store_key(agent):
    old_pub = agent.store_pub_bytes
    agent.rotate_store_key()
    assert agent.store_pub_bytes != old_pub


def test_rotate_store_key_new_key_is_x25519(agent):
    agent.rotate_store_key()
    assert isinstance(agent.store_key, X25519PrivateKey)


def test_rotate_store_key_old_key_decrypts_old_messages(agent):
    """Messages sealed to the old key can still be decrypted after rotation."""
    old_pub = agent.store_pub_bytes
    envelope = seal(b"old message", old_pub)

    old_key = agent.rotate_store_key()
    plaintext = open_sealed(envelope, old_key)
    assert plaintext == b"old message"


def test_rotate_store_key_new_key_decrypts_new_messages(agent):
    """Messages sealed to the new key can be decrypted with the new key."""
    agent.rotate_store_key()
    new_pub = agent.store_pub_bytes
    envelope = seal(b"new message", new_pub)
    plaintext = open_sealed(envelope, agent.store_key)
    assert plaintext == b"new message"


def test_rotate_store_key_new_key_cannot_decrypt_old_messages(agent):
    """The new key must NOT be able to decrypt messages sealed to the old key."""
    from proxion_messenger_core.errors import CipherError
    old_pub = agent.store_pub_bytes
    envelope = seal(b"old message", old_pub)
    agent.rotate_store_key()
    with pytest.raises(CipherError):
        open_sealed(envelope, agent.store_key)


def test_rotate_store_key_changes_mailbox_id(agent):
    old_mailbox = mailbox_id_for(agent.store_pub_bytes)
    agent.rotate_store_key()
    new_mailbox = mailbox_id_for(agent.store_pub_bytes)
    assert old_mailbox != new_mailbox


def test_rotate_store_key_persisted(tmp_path, agent):
    agent.rotate_store_key()
    new_pub = agent.store_pub_bytes
    p = tmp_path / "agent.json"
    agent.save(p, PASSPHRASE)
    loaded = AgentState.load(p, PASSPHRASE)
    assert loaded.store_pub_bytes == new_pub


# ---------------------------------------------------------------------------
# rotate_identity_key
# ---------------------------------------------------------------------------















# ---------------------------------------------------------------------------
# Multiple rotations
# ---------------------------------------------------------------------------

def test_multiple_store_rotations(agent):
    pubs = set()
    pubs.add(agent.store_pub_bytes)
    for _ in range(5):
        agent.rotate_store_key()
        pubs.add(agent.store_pub_bytes)
    assert len(pubs) == 6   # all distinct




# ---------------------------------------------------------------------------
# Integration — token signed by old key still validates after rotation
# ---------------------------------------------------------------------------
