"""The agent's E2E seeds are sealed with its identity, and its E2E state is
sealed row by row with neither values nor ids readable on disk."""
import pytest

from proxion_messenger_core.e2e_store import E2EStore, E2EStoreError
from proxion_messenger_core.persist import E2E_KEY_NAMES, AgentState

PASS = b"a long test passphrase"


def test_seeds_are_created_once_and_survive_a_reload(tmp_path):
    path = tmp_path / "agent.json"
    agent = AgentState.generate()
    agent.save(path, PASS)
    loaded = AgentState.load(path, PASS)           # a file without E2E seeds
    assert loaded.e2e_keys is None
    assert loaded.ensure_e2e_keys() is True
    assert loaded.ensure_e2e_keys() is False
    loaded.save(path, PASS)
    again = AgentState.load(path, PASS)
    assert again.e2e_keys == loaded.e2e_keys
    assert set(again.e2e_keys) == set(E2E_KEY_NAMES)
    raw = path.read_bytes()
    for seed in again.e2e_keys.values():
        assert seed.hex().encode() not in raw


def test_rows_round_trip_and_leave_nothing_readable(tmp_path):
    path = tmp_path / "agent.e2e.sqlite"
    key = bytes(range(32))
    store = E2EStore(path, key)
    store.put("ratchet", "did:key:zPeerName", {"root": "secret-chain-value"})
    store.put("ratchet", "did:key:zOther", {"root": "x"})
    store.put("keyring", "did:key:zPeerName", [1, 2])
    store.close()
    raw = path.read_bytes()
    assert b"zPeerName" not in raw and b"secret-chain-value" not in raw
    store = E2EStore(path, key)
    assert store.get("ratchet", "did:key:zPeerName") == {"root": "secret-chain-value"}
    assert [k for k, _ in store.items("ratchet")] == ["did:key:zPeerName", "did:key:zOther"]
    store.delete("ratchet", "did:key:zPeerName")
    assert store.get("ratchet", "did:key:zPeerName") is None
    assert store.get("keyring", "did:key:zPeerName") == [1, 2]
    store.close()
    with pytest.raises(E2EStoreError):
        E2EStore(path, bytes(32)).items("keyring")
