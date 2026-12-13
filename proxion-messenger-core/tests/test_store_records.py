"""Round trips for small LocalStore record types.

Table and column existence is covered by test_schema_snapshot.py; these check
that the store methods write and read their records.
"""
import json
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


def test_import_provenance_save_and_list(store):
    store.save_import_provenance(
        id="prov-1", source="backup-tool", body_sha256="deadbeef",
        imported_by="127.0.0.1", imported_at=time.time(), dry_run=False,
        summary_json='{"messages": 10}',
    )
    records = store.list_import_provenance()
    assert len(records) == 1
    assert records[0]["id"] == "prov-1"
    assert records[0]["source"] == "backup-tool"


def test_import_provenance_dry_run_flag(store):
    store.save_import_provenance(
        id="prov-dry", source=None, body_sha256=None, imported_by=None,
        imported_at=time.time(), dry_run=True, summary_json='{}',
    )
    assert store.list_import_provenance()[0]["dry_run"] == 1  # stored as integer


def test_import_provenance_limit(store):
    for i in range(5):
        store.save_import_provenance(
            id=f"prov-{i}", source=None, body_sha256=None, imported_by=None,
            imported_at=time.time(), dry_run=False, summary_json='{}',
        )
    assert len(store.list_import_provenance(limit=3)) == 3


def test_pod_capability_profile_crud(store):
    store.save_pod_capability_profile(
        pod_origin="https://alice.pod.example",
        notifications_supported=True,
        channel_types=["WebSocketChannel2023"],
        auth_requirements=["DPoP"],
        verification_source="runtime_probe",
    )
    profile = store.get_pod_capability_profile("https://alice.pod.example")
    assert profile is not None
    assert profile["notifications_supported"] == 1
    assert "WebSocketChannel2023" in profile["channel_types"]


def test_notification_fallback_event_crud(store):
    eid = store.record_notification_fallback(
        pod_origin="https://alice.pod.example",
        reason_code="notifs_capability_absent",
        detail="HEAD probe returned no Link header",
    )
    assert eid
    events = store.get_notification_fallback_events(pod_origin="https://alice.pod.example")
    assert len(events) == 1
    assert events[0]["reason_code"] == "notifs_capability_absent"


def test_peer_attestation_crud(store):
    attest = {"peer_did": "did:key:abc", "gateway_url": "https://gw.example",
              "expires_at": time.time() + 3600}
    store.save_peer_attestation(
        peer_did="did:key:abc", attestation_json=json.dumps(attest),
        attestation_hash="deadbeef", expires_at=attest["expires_at"], verified=True,
    )
    result = store.get_peer_attestation("did:key:abc")
    assert result is not None
    assert result["attestation_hash"] == "deadbeef"
    assert result["verified"] == 1


def test_policy_tier_transition_crud(store):
    store.save_policy_tier_transition(
        transition_id="txn-001", from_tier="normal", to_tier="elevated",
        trigger_type="auto", trigger_detail="auth_lockouts=5", actor_webid="",
    )
    transitions = store.get_recent_policy_tier_transitions(limit=10)
    assert len(transitions) >= 1
    assert transitions[0]["from_tier"] == "normal"
    assert transitions[0]["to_tier"] == "elevated"


def test_slo_snapshot_crud(store):
    now = time.time()
    store.save_slo_snapshot(
        snapshot_id="snap-001", window_start=now - 86400 * 30, window_end=now,
        metrics={"relay_replay_false_negatives": 0, "authn_bypass_incidents": 0},
        evaluated_at=now,
    )
    snaps = store.get_slo_snapshots_in_window(now - 86400 * 31, now + 1)
    assert len(snaps) >= 1
    assert snaps[0]["id"] == "snap-001"


def test_drill_result_crud(store):
    store.save_drill_result(
        drill_id="drill-001", drill_type="recovery", status="pass",
        findings={"mttr_seconds": 1800, "issues_found": 0}, duration_seconds=1800,
    )
    drills = store.get_drill_results_in_window(time.time() - 100, time.time() + 1)
    assert len(drills) >= 1
    assert drills[0]["drill_id"] == "drill-001"
    assert drills[0]["status"] == "pass"
