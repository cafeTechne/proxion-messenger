"""Tests for run_bidirectional_handshake helper."""

import uuid

from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from proxion_messenger_core.store import MemoryStore
from proxion_messenger_core.handshake import run_local_handshake
from proxion_messenger_core.certtoken import issue_from_certificate
from proxion_messenger_core.federation import Capability
from proxion_messenger_core.persist import AgentState


def _pub_hex(agent: AgentState) -> str:
    return agent.identity_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()












def test_run_local_handshake_uses_precomputed_certificate_id():
    alice = AgentState.generate()
    bob = AgentState.generate()
    cert_id = str(uuid.uuid4())
    caps = [Capability(can="read", with_=f"stash://messages/thread/{cert_id}/")]
    store = MemoryStore()

    cert, valid = run_local_handshake(
        alice_identity_priv=alice.identity_key,
        alice_store_priv=alice.store_key,
        bob_identity_priv=bob.identity_key,
        bob_store_priv=bob.store_key,
        alice_capabilities=caps,
        bob_capabilities=caps,
        store=store,
        certificate_id=cert_id,
    )
    assert valid
    assert cert.certificate_id == cert_id




def test_precomputed_cert_id_supports_invite_time_thread_scoped_caps():
    alice = AgentState.generate()
    bob = AgentState.generate()
    cert_id = str(uuid.uuid4())
    allowed_path = f"stash://messages/thread/{cert_id}/"
    caps = [Capability(can="read", with_=allowed_path)]
    store = MemoryStore()

    cert, valid = run_local_handshake(
        alice_identity_priv=alice.identity_key,
        alice_store_priv=alice.store_key,
        bob_identity_priv=bob.identity_key,
        bob_store_priv=bob.store_key,
        alice_capabilities=caps,
        bob_capabilities=caps,
        store=store,
        certificate_id=cert_id,
    )
    assert valid
    token = issue_from_certificate(
        cert=cert,
        requested_permissions=[("read", allowed_path)],
        holder_pub_key=bob.identity_key.public_key(),
        signing_key=alice.signing_key_bytes,
    )
    assert ("read", allowed_path) in token.permissions
