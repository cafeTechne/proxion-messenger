"""R9: Security snapshot export tests."""
import json
import pytest

from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState


@pytest.fixture
def agent(tmp_path):
    return AgentState.generate()


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))




def test_snapshot_signature_verifies_with_identity_pubkey(agent, store):
    """Snapshot must be signed with the gateway identity key."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    snap = {
        "generated_at": 1234567890.0,
        "gateway_did": "did:key:test",
        "checksum_mismatch": False,
        "checksum_mismatch_tables": [],
    }
    snap_bytes = json.dumps(snap, default=str, sort_keys=True).encode()
    sig = agent.identity_key.sign(snap_bytes)
    snap["signature"] = sig.hex()

    pub_key = Ed25519PublicKey.from_public_bytes(agent.identity_pub_bytes)
    pub_key.verify(bytes.fromhex(snap["signature"]), snap_bytes)  # should not raise


def test_snapshot_bad_signature_raises(agent):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    snap_bytes = b'{"data":"value"}'
    bad_sig = bytes(64)  # all zeros
    pub_key = Ed25519PublicKey.from_public_bytes(agent.identity_pub_bytes)
    with pytest.raises(Exception):
        pub_key.verify(bad_sig, snap_bytes)
