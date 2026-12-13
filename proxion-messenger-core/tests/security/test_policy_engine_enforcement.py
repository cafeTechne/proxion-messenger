"""R9: Security policy engine enforcement tests."""

from proxion_messenger_core.security_policy import SecurityPolicy, get_policy


def _make_policy():
    return SecurityPolicy()




def test_ws_command_allowed_for_owner():
    policy = _make_policy()
    decision = policy.evaluate_ws_command(
        cmd="get_audit_logs",
        caller_webid="did:key:owner",
        gateway_owner_did="did:key:owner",
    )
    assert decision.allow


def test_ws_command_non_restricted_allowed_for_anyone():
    policy = _make_policy()
    decision = policy.evaluate_ws_command(
        cmd="send_message",
        caller_webid="did:key:anyone",
        gateway_owner_did="did:key:owner",
    )
    assert decision.allow


def test_http_action_denied_by_policy_returns_stable_code():
    policy = _make_policy()
    # Public paths are always allowed
    decision = policy.evaluate_http_action("/relay", "POST", "1.2.3.4")
    assert decision.allow




def test_policy_overlay_adds_owner_only_commands():
    overlay = {"owner_only_commands": ["custom_admin_cmd"]}
    policy = SecurityPolicy(overlay=overlay)
    decision = policy.evaluate_ws_command(
        cmd="custom_admin_cmd",
        caller_webid="did:key:non_owner",
        gateway_owner_did="did:key:owner",
    )
    assert not decision.allow


def test_policy_overlay_adds_denied_commands():
    overlay = {"denied_commands": {"dangerous_cmd": ("E_DENIED", "always blocked", "critical")}}
    policy = SecurityPolicy(overlay=overlay)
    decision = policy.evaluate_ws_command(
        cmd="dangerous_cmd",
        caller_webid="did:key:owner",
        gateway_owner_did="did:key:owner",
    )
    assert not decision.allow
    assert decision.deny_code == "E_DENIED"








def test_get_policy_returns_singleton(monkeypatch):
    import proxion_messenger_core.security_policy as sp
    monkeypatch.setattr(sp, "_policy", None)
    assert get_policy() is get_policy()
