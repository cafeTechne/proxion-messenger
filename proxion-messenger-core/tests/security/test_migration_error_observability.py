"""Tests for Solid SDK migration error observability."""
import pytest
from unittest.mock import patch

from proxion_messenger_core.solid_migration import (
    MigrationErrorStore,
    SOLID_AUTH_FAILED, SOLID_NOT_FOUND, MODE_LEGACY, MODE_BRIDGE,
)


@pytest.fixture(autouse=True)
def fresh_store():
    """Provide a fresh MigrationErrorStore for each test."""
    return MigrationErrorStore()




class TestErrorGroupingByNormalizedCode:
    def test_record_groups_by_code_and_mode(self):
        store = MigrationErrorStore()
        store.record(SOLID_AUTH_FAILED, MODE_LEGACY)
        store.record(SOLID_AUTH_FAILED, MODE_LEGACY)
        store.record(SOLID_NOT_FOUND, MODE_BRIDGE)
        snap = store.snapshot()
        assert snap["by_code"][SOLID_AUTH_FAILED][MODE_LEGACY] == 2
        assert snap["by_code"][SOLID_NOT_FOUND][MODE_BRIDGE] == 1

    def test_all_known_codes_are_importable(self):
        from proxion_messenger_core.solid_migration import (
            SOLID_AUTH_REQUIRED, SOLID_AUTH_FAILED, SOLID_FORBIDDEN,
            SOLID_NOT_FOUND, SOLID_CONFLICT, SOLID_PRECONDITION_FAILED,
            SOLID_NETWORK_UNAVAILABLE, SOLID_NOT_SUPPORTED,
        )
        for code in (
            SOLID_AUTH_REQUIRED, SOLID_AUTH_FAILED, SOLID_FORBIDDEN,
            SOLID_NOT_FOUND, SOLID_CONFLICT, SOLID_PRECONDITION_FAILED,
            SOLID_NETWORK_UNAVAILABLE, SOLID_NOT_SUPPORTED,
        ):
            assert isinstance(code, str) and code.startswith("SOLID_")


class TestModeBreakdownPresentInErrorMetrics:
    def test_snapshot_includes_auth_mode_fields(self):
        store = MigrationErrorStore()
        store.set_auth_mode(MODE_BRIDGE)
        store.record_auth_fallback(SOLID_AUTH_FAILED)
        snap = store.snapshot()
        assert snap["auth_mode_active"] == MODE_BRIDGE
        assert snap["auth_mode_fallback_count"] == 1
        assert snap["auth_mode_last_failure_code"] == SOLID_AUTH_FAILED

    def test_snapshot_includes_cutover_stage(self):
        import os
        with patch.dict(os.environ, {"PROXION_SOLID_CUTOVER_STAGE": "2"}):
            store = MigrationErrorStore()
            snap = store.snapshot()
        assert snap["cutover_stage"] == 2

    def test_snapshot_includes_dual_read_mismatch_count(self):
        store = MigrationErrorStore()
        store.record_dual_read_mismatch()
        store.record_dual_read_mismatch()
        snap = store.snapshot()
        assert snap["dual_read_mismatch_count"] == 2
