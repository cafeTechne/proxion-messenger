"""R10: Adaptive security tier tests."""
import time

from proxion_messenger_core.security_policy import SecurityPolicy, TIER_NORMAL, TIER_ELEVATED, TIER_RESTRICTIVE, TIER_CONTAINMENT




def _make_policy():
    return SecurityPolicy()


def test_default_tier_is_normal():
    policy = _make_policy()
    assert policy.get_tier() == TIER_NORMAL


def test_escalation_to_tier1_on_abuse_threshold():
    policy = _make_policy()
    signals = {"auth_lockouts": 3, "schema_rejects": 0, "replay_rejects": 0, "db_integrity_events": 0}
    new_tier = policy.escalate_tier_from_signals(signals)
    assert new_tier >= TIER_ELEVATED






def test_manual_tier_override_with_ttl_expires_correctly():
    policy = _make_policy()
    policy.set_tier(TIER_RESTRICTIVE, override_ttl_s=0.01, reason="test")
    assert policy.get_tier() == TIER_RESTRICTIVE
    time.sleep(0.05)  # let TTL expire
    assert policy.get_tier() == TIER_NORMAL






def test_tier3_containment_on_db_integrity():
    policy = _make_policy()
    signals = {"db_integrity_events": 1, "auth_lockouts": 0, "schema_rejects": 0, "replay_rejects": 0}
    new_tier = policy.escalate_tier_from_signals(signals)
    assert new_tier == TIER_CONTAINMENT


def test_tier2_on_high_replay_rejects():
    policy = _make_policy()
    signals = {"db_integrity_events": 0, "auth_lockouts": 0, "schema_rejects": 0, "replay_rejects": 50}
    new_tier = policy.escalate_tier_from_signals(signals)
    assert new_tier >= TIER_RESTRICTIVE




def test_tier_does_not_downgrade_automatically():
    policy = _make_policy()
    policy.escalate_tier_from_signals({"auth_lockouts": 8, "db_integrity_events": 0,
                                        "schema_rejects": 0, "replay_rejects": 0})
    current = policy.get_tier()
    # Lower-signal call should not downgrade
    policy.escalate_tier_from_signals({"auth_lockouts": 0, "db_integrity_events": 0,
                                        "schema_rejects": 0, "replay_rejects": 0})
    assert policy.get_tier() == current
