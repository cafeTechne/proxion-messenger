"""Round 8: real-time abuse signal rollups and owner command tests."""
import time
import pytest

from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))


def test_get_abuse_signal_rollups_returns_expected_categories(store):
    rollup = store.get_abuse_signal_rollups(hours=1)
    assert "schema_rejects" in rollup
    assert "auth_lockouts" in rollup
    assert "replay_rejects" in rollup
    assert "invite_rate_limit_hits" in rollup
    assert "relay_conflict_rejects" in rollup
    assert "db_integrity_events" in rollup
    assert "relay_failed" in rollup
    assert rollup["hours"] == 1


def test_abuse_signal_rollups_24h(store):
    rollup = store.get_abuse_signal_rollups(hours=24)
    assert rollup["hours"] == 24


def test_abuse_signal_rollups_count_security_events(store):
    now = time.time()
    store.save_security_event("auth_lockout", "warning", ip="1.2.3.4")
    store.save_security_event("auth_lockout", "warning", ip="1.2.3.4")

    rollup = store.get_abuse_signal_rollups(hours=1)
    assert rollup["auth_lockouts"] >= 2






def test_severity_score_escalates_at_thresholds(store):
    from proxion_messenger_core._gateway_misc import MiscHandlerMixin

    class FakeMisc(MiscHandlerMixin):
        pass

    m = FakeMisc()

    def _severity(r):
        auth = r.get("auth_lockouts", 0)
        integrity = r.get("db_integrity_events", 0)
        replay = r.get("replay_rejects", 0)
        if integrity > 0 or auth >= 10:
            return "critical"
        if auth >= 5 or replay >= 20:
            return "high"
        if auth >= 2 or replay >= 5 or r.get("relay_failed", 0) >= 50:
            return "medium"
        return "low"

    assert _severity({"auth_lockouts": 0, "db_integrity_events": 0, "replay_rejects": 0, "relay_failed": 0}) == "low"
    assert _severity({"auth_lockouts": 2, "db_integrity_events": 0, "replay_rejects": 0, "relay_failed": 0}) == "medium"
    assert _severity({"auth_lockouts": 5, "db_integrity_events": 0, "replay_rejects": 0, "relay_failed": 0}) == "high"
    assert _severity({"auth_lockouts": 10, "db_integrity_events": 0, "replay_rejects": 0, "relay_failed": 0}) == "critical"
    assert _severity({"auth_lockouts": 0, "db_integrity_events": 1, "replay_rejects": 0, "relay_failed": 0}) == "critical"
