"""Post-quantum ratchet fields on the gateway route.

The browser ratchet (web/e2e.js) adds an X-Wing step: a DM may advertise the
sender's key (pq_pub) and every message of a post-quantum chain carries the
ciphertext and key id (pq_ct, pq_ref). Gateways check their exact shape, forward
them on every DM and sealed path, and send the optional key advertisement to a
peer gateway only once it is known to accept it.
"""
import asyncio
import json
import time

import pytest

pytest.importorskip("websockets")
import websockets
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from gwharness import free_port, start_gateway
from gwharness import register as _gw_register

from proxion_messenger_core.command_validation import (
    SchemaError, pq_fields, sealed_fields, sealed_payload, validate_command_payload,
)
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core._store.native_media import NativeMediaStoreMixin

PQ_PUB, PQ_CT, PQ_REF = "P" * 2220, "C" * 2220, "R" * 16
HEADER = {"e2e": True, "e2e_v": 1, "content": "Y2lwaGVy", "nonce": "bm9uY2Vub25jZTEy",
          "msg_num": 0, "pn": 0, "ratchet_pub": "A" * 43}


def test_pq_fields_require_exact_shapes():
    assert pq_fields({}) == {}
    assert pq_fields({"pq_pub": PQ_PUB, "pq_ct": PQ_CT, "pq_ref": PQ_REF}) == {
        "pq_pub": PQ_PUB, "pq_ct": PQ_CT, "pq_ref": PQ_REF}
    assert pq_fields({"kem": PQ_CT}) == {"kem": PQ_CT}
    for bad in ({"pq_pub": PQ_PUB[:-1]}, {"pq_ct": PQ_CT}, {"pq_ref": PQ_REF},
                {"pq_ct": PQ_CT, "pq_ref": PQ_REF[:-1] + "="}, {"kem": 5},
                {"pq_ct": PQ_CT[:-1] + "\n", "pq_ref": PQ_REF}):
        assert pq_fields(bad) is None, bad


def test_sealed_headers_carry_the_chain_fields_and_keep_old_digests():
    assert sealed_fields(HEADER) == HEADER
    with_pq = {**HEADER, "pq_ct": PQ_CT, "pq_ref": PQ_REF}
    assert sealed_fields(with_pq) == with_pq
    assert sealed_fields({**HEADER, "pq_ct": PQ_CT}) is None
    # The key advertisement belongs to DMs only; sealed headers drop it.
    assert "pq_pub" not in sealed_fields({**HEADER, "pq_pub": PQ_PUB})
    assert sealed_payload({**with_pq, "file": {}}) == with_pq
    # A header without the fields hashes exactly as before.
    digest = NativeMediaStoreMixin._native_header_digest
    assert digest({**HEADER, "file": {}}) == digest(HEADER)
    assert digest(with_pq) != digest(HEADER)


def test_dm_commands_reject_malformed_pq_fields():
    ok = {"target_webid": "did:key:z6Mk", "content": "x", "pq_ct": PQ_CT, "pq_ref": PQ_REF}
    validate_command_payload("local_dm", dict(ok))
    with pytest.raises(SchemaError):
        validate_command_payload("local_dm", {**ok, "pq_ref": "short"})
    with pytest.raises(SchemaError):
        validate_command_payload("send_dm", {"cert_id": "c", "content": "x", "pq_pub": "x"})


@pytest.fixture
def _env(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    monkeypatch.setenv("PROXION_REQUIRE_AUTH", "0")


def _make_gw(agent, ws_port, http_port, db_path):
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                        public_url=f"ws://127.0.0.1:{ws_port}", db_path=db_path)
    return ProxionGateway(agent, {}, {}, cfg, ReadState())


async def _recv_until(ws, pred, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.3))
        except asyncio.TimeoutError:
            continue
        if pred(msg):
            return msg
    return None


async def _drain(ws):
    while True:
        try:
            await asyncio.wait_for(ws.recv(), timeout=0.15)
        except Exception:
            return


@pytest.mark.asyncio
@pytest.mark.parametrize("sealed", [False, True, "pq"])
async def test_cross_gateway_dm_forwards_pq_fields(tmp_path, sealed, _env):
    agent_a, agent_b = AgentState.generate(), AgentState.generate()
    ws_a, http_a, ws_b, http_b = free_port(), free_port(), free_port(), free_port()
    gw_a = _make_gw(agent_a, ws_a, http_a, str(tmp_path / "a.db"))
    gw_b = _make_gw(agent_b, ws_b, http_b, str(tmp_path / "b.db"))
    did_b = pub_key_to_did(agent_b.identity_pub_bytes)
    if sealed == "pq":
        gw_a._store.save_gateway_seal_key(did_b, gw_b._own_pq_seal_pub_b64)
    elif sealed:
        gw_a._store.save_gateway_seal_key(did_b, gw_b._own_x25519_pub_b64)
    start_gateway(gw_a, ws_a, http_a)
    start_gateway(gw_b, ws_b, http_b)
    browser_a = pub_key_to_did(Ed25519PrivateKey.generate().public_key().public_bytes_raw())

    async with websockets.connect(f"ws://127.0.0.1:{ws_a}") as conn_a, \
            websockets.connect(f"ws://127.0.0.1:{ws_b}") as conn_b:
        registered = await _gw_register(conn_a, browser_a)
        await _gw_register(conn_b, did_b)
        assert registered.get("pq_dm_fields") == 1
        await _drain(conn_a)
        await _drain(conn_b)

        async def send(content):
            await conn_a.send(json.dumps({
                "cmd": "local_dm", "target_webid": did_b,
                "target_gateway_url": f"http://127.0.0.1:{http_b}",
                "content": content, "thread_id": "t-pq", "e2e": True, "nonce": "bm9uY2U",
                "msg_num": 0, "pn": 0, "ratchet_pub": "A" * 43,
                "pq_pub": PQ_PUB, "pq_ct": PQ_CT, "pq_ref": PQ_REF,
            }))
            got = await _recv_until(conn_b, lambda m: m.get("type") == "message" and m.get("content") == content)
            assert got is not None, content
            return got

        # A has not yet seen B's gateway forward the fields: the optional key
        # advertisement is held back, the chain fields travel.
        first = await send("first")
        assert first["pq_ct"] == PQ_CT and first["pq_ref"] == PQ_REF
        assert "pq_pub" not in first
        # The background discovery learns that B's gateway accepts them.
        for _ in range(50):
            if gw_a._peer_pq_fields(did_b):
                break
            await asyncio.sleep(0.1)
        assert gw_a._peer_pq_fields(did_b)
        second = await send("second")
        assert second["pq_pub"] == PQ_PUB and second["pq_ct"] == PQ_CT


@pytest.mark.asyncio
async def test_relay_rejects_malformed_pq_fields(tmp_path, _env):
    agent = AgentState.generate()
    gw = _make_gw(agent, free_port(), free_port(), str(tmp_path / "g.db"))
    status, _ = await gw._handle_relay_post(json.dumps({
        "from_webid": "did:key:z6MkPeer", "to_webid": "did:key:z6MkMe", "message_id": "m1",
        "content": "x", "timestamp": "2026-12-12T00:00:00Z", "relay_nonce": "n", "signature": "s",
        "pq_ct": PQ_CT,
    }).encode())
    assert status.startswith("400")
