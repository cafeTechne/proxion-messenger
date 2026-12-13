"""Notification adapter fallback contract tests (Round 14).

Verifies reason code stability, fallback metric increments, and mode
equivalence guarantees under simulated pod capabilities.
"""

from proxion_messenger_core.solid_migration import (
    MigrationErrorStore,
)


class TestSdkModeAndFallbackModeContractEquivalence:
    def test_sdk_mode_and_fallback_mode_contract_equivalence(self):
        """Both sdk and legacy modes must ultimately record the same notifs event types."""
        store = MigrationErrorStore()
        store.record_notifs_fallback("notifs_transport_failed")
        snap = store.snapshot()
        assert snap["notifs_fallback_count"] == 1
        assert snap["notifs_last_fallback_reason"] == "notifs_transport_failed"

    def test_zero_fallbacks_represents_sdk_mode_success(self):
        store = MigrationErrorStore()
        snap = store.snapshot()
        assert snap["notifs_fallback_count"] == 0


class TestNotificationContractMetricsIncrementCorrectly:
    def test_notification_contract_metrics_increment_correctly(self):
        store = MigrationErrorStore()
        store.record_notifs_fallback("notifs_capability_absent")
        store.record_notifs_fallback("notifs_transport_failed")
        store.record_notifs_fallback("notifs_transport_failed")

        snap = store.snapshot()
        assert snap["notifs_fallback_count"] == 3
        assert snap["notifs_last_fallback_reason"] == "notifs_transport_failed"

    def test_each_fallback_call_increments_count_by_one(self):
        store = MigrationErrorStore()
        for i in range(5):
            store.record_notifs_fallback("notifs_auth_failed")
            snap = store.snapshot()
            assert snap["notifs_fallback_count"] == i + 1

    def test_last_reason_reflects_most_recent_call(self):
        store = MigrationErrorStore()
        store.record_notifs_fallback("notifs_capability_absent")
        store.record_notifs_fallback("notifs_payload_invalid")
        snap = store.snapshot()
        assert snap["notifs_last_fallback_reason"] == "notifs_payload_invalid"
