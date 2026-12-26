"""Malformed and hostile POST /relay bodies get a bounded answer.

Every body here goes through the real HTTP listener. The gateway must answer
each one with a status line (no dropped connection, no traceback), change no
state, and keep delivering ordinary relays afterwards.
"""
import http.client
import json
import secrets
import uuid
from datetime import datetime, timedelta, timezone

import pytest

pytest.importorskip("websockets")
from gwharness import free_port, start_gateway

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    for k in ("PROXION_CSS_URL", "PROXION_CSS_EMAIL", "PROXION_CSS_PASSWORD"):
        monkeypatch.setenv(k, "")


def _key_did():
    from proxion_messenger_core.didkey import pub_key_to_did
    k = Ed25519PrivateKey.generate()
    return k, pub_key_to_did(k.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))


@pytest.fixture
def gw(tmp_path):
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    ws_port, http_port = free_port(), free_port()
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                        public_url=f"ws://127.0.0.1:{ws_port}", db_path=str(tmp_path / "gw.db"))
    g = ProxionGateway(AgentState.generate(), {}, {}, cfg, ReadState())
    start_gateway(g, ws_port, http_port)
    g._test_http_port = http_port
    return g


def _post(gw, body: bytes, timeout=10.0):
    """POST body to /relay. Returns (status, json-or-text). Raises if the
    gateway drops the connection without answering."""
    c = http.client.HTTPConnection("127.0.0.1", gw._test_http_port, timeout=timeout)
    try:
        c.request("POST", "/relay", body=body, headers={"Content-Type": "application/json"})
        r = c.getresponse()
        data = r.read()
        try:
            return r.status, json.loads(data)
        except ValueError:
            return r.status, data
    finally:
        c.close()


def _state(gw):
    with gw._store._conn() as c:
        return tuple(c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                     for t in ("messages", "relay_seen_ids", "relay_seen_nonces"))


def _signed_dm(gw, key=None, did=None, *, message_id=None, content="hello", ts=None, nonce=None):
    from proxion_messenger_core.relay import sign_relay_message
    if key is None:
        key, did = _key_did()
    to = gw._own_gateway_did()
    message_id = message_id or str(uuid.uuid4())
    ts = ts or datetime.now(timezone.utc).isoformat()
    nonce = nonce or secrets.token_hex(8)
    return {
        "from_webid": did, "to_webid": to, "message_id": message_id, "content": content,
        "timestamp": ts, "relay_nonce": nonce,
        "signature": sign_relay_message(key, did, to, message_id, content, ts, nonce),
    }


_TS = "2026-01-01T00:00:00+00:00"
_BASE = {"from_webid": "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
         "to_webid": "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH",
         "message_id": "m1", "content": "c", "timestamp": _TS, "signature": "AAAA"}

HOSTILE = {
    "json_array": b"[1,2,3]",
    "json_string": b'"relay"',
    "json_null": b"null",
    "json_number": b"5",
    "truncated": b'{"from_webid": "did:key:z6Mk',
    "invalid_utf8": b"\xff\xfe\x00",
    "deep_nesting": b"[" * 50000 + b"]" * 50000,
    "message_id_int": json.dumps({**_BASE, "message_id": 5}).encode(),
    "content_int": json.dumps({**_BASE, "content": 7}).encode(),
    "content_huge_array": json.dumps({**_BASE, "content": list(range(20000))}).encode(),
    "display_name_int": json.dumps({**_BASE, "display_name": 7}).encode(),
    "from_webid_list": json.dumps({**_BASE, "from_webid": ["did:key:z6Mk"]}).encode(),
    "from_webid_dict": json.dumps({**_BASE, "from_webid": {"a": 1}}).encode(),
    "origin_gateway_list": json.dumps({**_BASE, "origin_gateway_url": ["http://x"]}).encode(),
    "relay_nonce_int": json.dumps({**_BASE, "relay_nonce": 12345678}).encode(),
    "timestamp_int": json.dumps({**_BASE, "timestamp": 5}).encode(),
    "signature_int": json.dumps({**_BASE, "signature": 5}).encode(),
    "file_list": json.dumps({**_BASE, "file": [1]}).encode(),
    "file_data_int": json.dumps({**_BASE, "file": {"data_b64": 5}}).encode(),
    "content_type_list": json.dumps({**_BASE, "content_type": ["room_message"]}).encode(),
    "unknown_field": json.dumps({**_BASE, "evil": "x"}).encode(),
    "pxe_garbage": json.dumps({"pxe": "1", "epoch": [1], "ct": 5}).encode(),
    "sealed_bad_base64": json.dumps({"content_type": "sealed_dm", "sealed_payload": "!!!"}).encode(),
    "sealed_payload_int": json.dumps({"content_type": "sealed_dm", "sealed_payload": 5}).encode(),
    "envelope_wrong_types": json.dumps({"content_type": "room_message", "relay_sig_did": 5,
                                        "relay_ts": [1], "from_webid": "did:key:z6Mk"}).encode(),
}


@pytest.mark.parametrize("name", sorted(HOSTILE))
def test_hostile_relay_body_gets_a_bounded_answer_and_changes_nothing(gw, name):
    before = _state(gw)
    status, _ = _post(gw, HOSTILE[name])
    assert status < 500, f"{name}: {status}"
    assert _state(gw) == before, f"{name} changed stored state"
    # The listener still works: a real signed relay is accepted afterwards.
    status, body = _post(gw, json.dumps(_signed_dm(gw)).encode())
    assert status in (200, 202) and body.get("status") != "duplicate", (name, status, body)


def test_oversized_relay_is_refused_before_reading(gw):
    before = _state(gw)
    big = json.dumps({**_BASE, "content": "x" * (300 * 1024)}).encode()
    status, _ = _post(gw, big)
    assert status == 413
    assert _state(gw) == before


def test_signature_by_another_key_is_refused_and_burns_no_message_id(gw):
    key, did = _key_did()
    other_key, _ = _key_did()
    forged = _signed_dm(gw, other_key, did)   # claims did, signed by another key
    before = _state(gw)
    status, body = _post(gw, json.dumps(forged).encode())
    assert status in (400, 401), body
    assert _state(gw) == before
    # The real sender's message with that id still goes through.
    real = _signed_dm(gw, key, did, message_id=forged["message_id"])
    status, body = _post(gw, json.dumps(real).encode())
    assert status in (200, 202) and body.get("status") != "duplicate", body


def test_replayed_relay_is_delivered_once(gw):
    key, did = _key_did()
    dm = _signed_dm(gw, key, did)
    status, first = _post(gw, json.dumps(dm).encode())
    assert status in (200, 202) and first.get("status") != "duplicate", first
    after_first = _state(gw)
    for _ in range(3):
        status, again = _post(gw, json.dumps(dm).encode())
        assert status == 200 and again.get("status") == "duplicate", again
    # Same message, re-signed with a fresh nonce (a retry): still a duplicate.
    retry = _signed_dm(gw, key, did, message_id=dm["message_id"])
    status, again = _post(gw, json.dumps(retry).encode())
    assert again.get("status") == "duplicate", again
    assert _state(gw)[0] == after_first[0]


@pytest.mark.parametrize("skew", [timedelta(days=3), timedelta(hours=-2)])
def test_relay_with_skewed_clock_is_refused(gw, skew):
    ts = (datetime.now(timezone.utc) - skew).isoformat()
    before = _state(gw)
    status, body = _post(gw, json.dumps(_signed_dm(gw, ts=ts)).encode())
    assert status == 400, body
    assert _state(gw) == before


def test_room_relay_from_a_non_member_stores_nothing(gw):
    from proxion_messenger_core.relay import sign_relay_envelope
    import asyncio
    gw_key, gw_did = _key_did()
    _, member = _key_did()
    room_id = "room-" + secrets.token_hex(6)
    gw._local_rooms[room_id] = {"name": "r", "members": set(), "creator_webid": member,
                                "federated_members": {}}
    payload = {
        "content_type": "room_message", "room_id": room_id, "from_webid": gw_did,
        "message_id": "intruder-1", "content": "let me in",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "relay_nonce": secrets.token_hex(8), "relay_sig_did": gw_did,
        "relay_ts": datetime.now(timezone.utc).isoformat(),
    }
    payload["signature"] = sign_relay_envelope(gw_key, payload)
    status, _ = _post(gw, json.dumps(payload).encode())
    assert status in (200, 403)
    assert gw._store.get_message("intruder-1") is None
    assert not gw._store.get_identity_key_history("relaygw:" + gw_did), "a stranger seeded a binding"
