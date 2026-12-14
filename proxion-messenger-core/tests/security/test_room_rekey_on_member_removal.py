"""R17: Room re-key on member removal."""
import base64
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, PrivateFormat, NoEncryption

from proxion_messenger_core.room_rekey import rotate_room_key, build_room_key_update_event


def _x25519_keypair():
    priv = X25519PrivateKey.generate()
    pub = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    priv_bytes = priv.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    return priv_bytes, pub


def test_kick_member_triggers_room_rekey():
    result = rotate_room_key("room-001", ["did:key:alice", "did:key:bob"])
    assert result["room_id"] == "room-001"
    assert "new_key_b64" in result
    raw = base64.b64decode(result["new_key_b64"])
    assert len(raw) == 32
    assert "sealed_keys" in result
    assert "rekey_event_id" in result




def test_remaining_members_receive_new_room_key_event():
    result = rotate_room_key("room-002", ["did:key:alice"])
    event = build_room_key_update_event(result)
    assert event["type"] == "room_key_update"
    assert event["room_id"] == "room-002"
    assert "sealed_keys" in event
    assert "rekey_event_id" in event


def test_cnsa2_room_rekey_seal_and_open():
    import os
    from proxion_messenger_core.pq_kem import kem1024_keypair
    from proxion_messenger_core.room_rekey import seal_room_key_for_member, open_room_key_for_member
    seed = os.urandom(32)
    pub, _ = kem1024_keypair(seed)
    key = os.urandom(32)
    sealed = seal_room_key_for_member(key, pub)
    assert open_room_key_for_member(sealed, seed) == key
