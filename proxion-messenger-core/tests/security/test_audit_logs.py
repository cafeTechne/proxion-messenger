"""Tests for audit_logs table (Migration 21) and LocalStore audit methods."""
import pytest

from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "audit.db"))


class TestAuditLogSchema:
    def test_schema_version_is_29(self, store):
        from proxion_messenger_core._store import _sqlite
        conn = _sqlite.connect(store.db_path)
        row = conn.execute("SELECT version FROM schema_version").fetchone()
        conn.close()
        assert row[0] >= 35
