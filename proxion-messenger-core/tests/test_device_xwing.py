"""Native devices publish X-Wing keys signed by the device itself."""
from __future__ import annotations

import base64

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from proxion_messenger_core.device_cert import issue_device_cert
from proxion_messenger_core.device_xwing import device_xwing_bytes, verify_device_xwing
from proxion_messenger_core._gateway_pod import _remote_device_entry
from test_device_e2e_keys import _did, _last, _mock_ws, _register, gateway, noauth_env  # noqa: F401

XWING = base64.urlsafe_b64encode(bytes([7]) * 1665).rstrip(b"=").decode()


def _sign(priv, device, xwing=XWING):
    sig = base64.b64encode(priv.sign(device_xwing_bytes(device, xwing))).decode()
    return f"{device}|{sig}"


async def _publish(gw, ws, **fields):
    ws.send.reset_mock()
    await gw.process_command(ws, {"cmd": "publish_device_xwing", **fields})
    return _last(ws, "device_xwing_published")["ok"]


async def _roster(gw, account_did):
    ws = _mock_ws()
    await _register(gw, ws, _did(Ed25519PrivateKey.generate()), "PEER")
    await gw.process_command(ws, {"cmd": "get_peer_device_keys", "peer_webid": account_did})
    return {d["device_id"]: d for d in _last(ws, "peer_device_keys")["devices"]}


@pytest.mark.asyncio
async def test_primary_and_linked_devices_publish_signed_keys(gateway, noauth_env):
    account, device = Ed25519PrivateKey.generate(), Ed25519PrivateKey.generate()
    a, d = _did(account), _did(device)
    cert = issue_device_cert(account, d)
    ws_a, ws_d = _mock_ws(), _mock_ws()
    await _register(gateway, ws_a, a, "KA")
    await _register(gateway, ws_d, d, "KD", cert=cert)
    assert await _publish(gateway, ws_a, xwing_pub=XWING, xwing_sig=_sign(account, a))
    assert await _publish(gateway, ws_d, xwing_pub=XWING, xwing_sig=_sign(device, d), device_cert=cert)
    roster = await _roster(gateway, a)
    assert roster[a]["xwing_pub"] == XWING and roster[a]["device_certs"] == []
    assert roster[d]["device_certs"] == [cert]
    assert verify_device_xwing(d, roster[d]["xwing_pub"], roster[d]["xwing_sig"])
    # A reconnect keeps the published key.
    await _register(gateway, _mock_ws(), a, "KA2")
    assert (await _roster(gateway, a))[a]["xwing_pub"] == XWING


@pytest.mark.asyncio
async def test_forged_or_uncertified_keys_are_refused(gateway, noauth_env):
    account, device, other = (Ed25519PrivateKey.generate() for _ in range(3))
    a, d = _did(account), _did(device)
    ws_a, ws_d = _mock_ws(), _mock_ws()
    await _register(gateway, ws_a, a, "KA")
    await _register(gateway, ws_d, d, "KD", cert=issue_device_cert(account, d))
    assert not await _publish(gateway, ws_a, xwing_pub=XWING, xwing_sig=_sign(other, a))
    assert not await _publish(gateway, ws_a, xwing_pub=XWING[:-4], xwing_sig=_sign(account, a, XWING[:-4]))
    assert not await _publish(gateway, ws_d, xwing_pub=XWING, xwing_sig=_sign(device, d))
    assert "xwing_pub" not in (await _roster(gateway, a))[a]


def test_remote_entries_keep_only_bounded_known_fields():
    entry = _remote_device_entry({"device_id": "did:key:z1", "pub_b64u": "P", "xwing_pub": XWING,
                                  "xwing_sig": "s", "device_certs": [{"a": 1}], "extra": "x"})
    assert entry == {"device_id": "did:key:z1", "pub_b64u": "P", "xwing_pub": XWING,
                     "xwing_sig": "s", "device_certs": [{"a": 1}]}
    assert "device_certs" not in _remote_device_entry({"device_id": "d", "pub_b64u": "P", "xwing_pub": XWING,
                                                       "xwing_sig": "s", "device_certs": [{}] * 4})
    assert "xwing_pub" not in _remote_device_entry({"device_id": "d", "pub_b64u": "P", "xwing_pub": "x" * 4096, "xwing_sig": "s"})


@pytest.mark.asyncio
async def test_devices_endpoint_chains_the_gateway_cert(gateway, noauth_env, monkeypatch):
    from proxion_messenger_core.device_cert import verify_device_cert
    account = Ed25519PrivateKey.generate()
    a = _did(account)
    ws = _mock_ws()
    await _register(gateway, ws, a, "KA")
    assert await _publish(gateway, ws, xwing_pub=XWING, xwing_sig=_sign(account, a))
    roster = gateway._store.list_device_e2e_keys(a)
    monkeypatch.setattr(gateway._store, "list_device_e2e_keys", lambda owner: roster if owner == a else [])
    monkeypatch.setattr(gateway._store, "get_relationship_by_did", lambda did: {"ok": 1})
    monkeypatch.setattr(gateway._store, "get_relationship_owner", lambda did: a)
    gw_did = _did(gateway.agent.identity_key)
    import json as _json
    status, body = await _devices(gateway)
    chain = _json.loads(body)["devices"][0]["device_certs"]
    assert status.startswith("200") and len(chain) == 1
    assert verify_device_cert(chain[0], expected_device_did=a, expected_account_did=gw_did) == gw_did


async def _devices(gw):
    import json as _json
    from datetime import datetime, timezone
    req = Ed25519PrivateKey.generate()
    r, target = _did(req), _did(gw.agent.identity_key)
    ts, nonce = datetime.now(timezone.utc).isoformat(), "n1"
    sig = base64.urlsafe_b64encode(req.sign(f"{r}|{target}|{ts}|{nonce}".encode())).rstrip(b"=").decode()
    return await gw._handle_devices_post(_json.dumps({"requester_did": r, "target_did": target, "ts": ts,
                                                      "nonce": nonce, "signature": sig}).encode())
