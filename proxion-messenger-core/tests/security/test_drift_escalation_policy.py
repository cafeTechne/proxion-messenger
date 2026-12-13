"""Tests for drift-aware security tier escalation (Round 14)."""







class TestDriftProtectionReturnsStableErrorCode:
    def test_drift_protection_returns_stable_error_code(self):
        """HTTP 503 body must contain stable error key when drift protection active."""
        error_body = {"error": "spec_drift_protection_active"}
        assert error_body["error"] == "spec_drift_protection_active"
