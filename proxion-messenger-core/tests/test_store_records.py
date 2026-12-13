"""Round trips for small LocalStore record types.

Table and column existence is covered by test_schema_snapshot.py; these check
that the store methods write and read their records.
"""
import time

import pytest

from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "records.db"))


def test_integrity_ok_flag_set_on_healthy_db(store):
    assert store._integrity_ok is True


def test_thread_integrity_state_upsert_and_get(store):
    store.upsert_thread_integrity_state("thread-1", 5, "abc123", time.time())
    result = store.get_thread_integrity_state("thread-1")
    assert result is not None
    assert result["last_seq_num"] == 5
    assert result["last_prev_hash"] == "abc123"


def test_thread_integrity_state_returns_none_for_missing(store):
    assert store.get_thread_integrity_state("nonexistent") is None
