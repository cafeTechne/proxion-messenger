"""PXE1 sealed relay envelopes on the wire: the central sender (_send_to_peer)
and the receive path, between live gateways (docs/RELAY_ENVELOPE.md).

Each gateway's delivery handlers are wrapped to record what arrives from the
network (``Wire.plain``) and what comes out of an envelope (``Wire.inner``),
so the tests check the bytes a peer gateway actually received.
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from types import SimpleNamespace

import pytest
import websockets

from gwharness import free_port, start_gateway
from proxion_messenger_core import inbound_keys as ik
from proxion_messenger_core import relay_envelope as rel
from proxion_messenger_core._store import _sqlcipher

pytestmark = pytest.mark.skipif(not _sqlcipher.available(), reason="sqlcipher3 driver not installed")

_TIMEOUT = 15.0
OUTER_KEYS = {"pxe", "epoch", "eph", "box"}


@pytest.fixture(autouse=True)
def _local_federation(monkeypatch):
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    monkeypatch.setenv("PROXION_ALLOW_INSECURE_FEDERATION", "1")


# ── helpers ────────────────────────────────────────────────────────────────


class Wire:
    """Records deliveries reaching a gateway's handlers."""

    HANDLERS = (("_handle_relay_receipt_post", "/relay/receipt"), ("_handle_invite_post", "/invite"),
                ("_handle_invite_decline_post", "/invite/decline"),
                ("_handle_invite_withdraw_post", "/invite/withdraw"))

    def __init__(self, gw):
        self.plain: list[tuple[str, bytes]] = []
        self.inner: list[tuple[str, dict, str]] = []
        orig_relay = gw._handle_relay_post

        async def relay(body, client_ip="unknown", **kw):
            status, resp = await orig_relay(body, client_ip=client_ip, **kw)
            if kw.get("_sealed"):
                self.inner.append(("/relay", kw.get("_data"), status))
            else:
                self.plain.append(("/relay", body))
            return status, resp
        gw._handle_relay_post = relay
        for name, route in self.HANDLERS:
            gw.__dict__[name] = self._wrap(getattr(gw, name), route)

    def _wrap(self, orig, route):
        async def handler(body, **kw):
            status, resp = await orig(body, **kw)
            if kw.get("_sealed"):
                self.inner.append((route, json.loads(body), status))
            else:
                self.plain.append((route, body))
            return status, resp
        return handler

    def assert_only_pxe(self, *secrets: str) -> list[dict]:
        """Every delivery that arrived was a PXE1 outer object on /relay, and
        none of *secrets* is in any of them. Returns the outer objects."""
        outers = []
        for route, body in self.plain:
            assert route == "/relay", (route, body[:200])
            outer = json.loads(body)
            assert set(outer) - {"adm"} == OUTER_KEYS, sorted(outer)
            rel.parse_outer(outer)
            for s in secrets:
                assert s.encode() not in body
            outers.append(outer)
        return outers

    def inner_types(self) -> list:
        return [(r, d.get("content_type") or "") for r, d, _s in self.inner]


def _gw(tmp_path, name, *, vaulted=True, ws_port=0, http_port=0, agent=None, dek=None):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    d = tmp_path / name
    d.mkdir(exist_ok=True)
    agent = agent or AgentState.generate()
    dek = dek or (os.urandom(32) if vaulted else None)
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                        db_path=str(d / "proxion.db"), vault_dek=dek)
    gw = ProxionGateway(agent, {}, {}, cfg, ReadState())
    h = start_gateway(gw, ws_port, http_port)
    cfg.public_url = f"ws://127.0.0.1:{h.ws_port}"
    return SimpleNamespace(gw=gw, h=h, agent=agent, dek=dek, dir=d, ws=f"ws://127.0.0.1:{h.ws_port}",
                           http=f"http://127.0.0.1:{h.http_port}", did=gw._own_gateway_did())


async def _on(g, coro, timeout=_TIMEOUT):
    """Run *coro* on gateway *g*'s own event loop."""
    return await asyncio.wait_for(asyncio.wrap_future(asyncio.run_coroutine_threadsafe(coro, g.h.loop)),
                                  timeout)


def _client_did():
    from proxion_messenger_core.didkey import pub_key_to_did
    from proxion_messenger_core.persist import AgentState
    return pub_key_to_did(AgentState.generate().identity_pub_bytes)


async def _wait(conn, pred, timeout=_TIMEOUT):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            msg = json.loads(await asyncio.wait_for(conn.recv(), timeout=0.3))
        except asyncio.TimeoutError:
            continue
        if pred(msg):
            return msg
    return None


async def _until(cond, timeout=_TIMEOUT):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if cond():
            return True
        await asyncio.sleep(0.05)
    return False


async def _register(conn, name):
    await conn.send(json.dumps({"cmd": "register", "did": _client_did(), "display_name": name}))
    assert await _wait(conn, lambda m: m.get("type") == "registered")


async def _discover(a, b):
    """*a* fetches *b*'s discovery and verifies its inbound key descriptors."""
    assert await _on(a, a.gw._refresh_peer_pxe(b.did, b.http, force=True)) == b.did


async def _request(a, b, ca, cb):
    """*a* sends *b* a friend request. Returns b's friend_request_received."""
    await ca.send(json.dumps({"cmd": "send_friend_request", "target_address": f"{b.did}@{b.http}"}))
    sent = await _wait(ca, lambda m: m.get("type") == "friend_request_sent")
    assert sent and not sent["queued"], sent
    got = await _wait(cb, lambda m: m.get("type") == "friend_request_received")
    assert got, "the friend request did not arrive"
    return got


async def _befriend(a, b, ca, cb) -> tuple[str, str]:
    got = await _request(a, b, ca, cb)
    await cb.send(json.dumps({"cmd": "accept_friend_request", "invitation_id": got["invitation_id"]}))
    acc = await _wait(cb, lambda m: m.get("type") == "friend_request_accepted")
    added = await _wait(ca, lambda m: m.get("type") == "contact_added")
    assert acc and added
    return added["certificate"]["certificate_id"], acc["certificate"]["certificate_id"]


async def _dm(ca, cb, to_did, text):
    await ca.send(json.dumps({"cmd": "local_dm", "target_webid": to_did, "content": text,
                              "thread_id": "t-" + text}))
    return await _wait(cb, lambda m: m.get("type") == "message" and m.get("content") == text)


# ── both sides upgraded ────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_upgraded_peers_send_every_route_sealed(tmp_path):
    a, b, c = _gw(tmp_path, "a"), _gw(tmp_path, "b"), _gw(tmp_path, "c")
    for x, y in ((a, b), (b, a), (a, c), (c, a)):
        await _discover(x, y)
    assert a.gw._store.peer_pxe_capable(b.did) and b.gw._store.peer_pxe_capable(a.did)
    wa, wb, wc = Wire(a.gw), Wire(b.gw), Wire(c.gw)
    async with websockets.connect(a.ws) as ca, websockets.connect(b.ws) as cb, \
            websockets.connect(c.ws) as cc:
        await _register(ca, "alice")
        await _register(cb, "bob")
        await _register(cc, "carol")

        # Friend request (PXE), then the acceptance callback (not an envelope route).
        cert_a, cert_b = await _befriend(a, b, ca, cb)

        # DM
        got = await _dm(ca, cb, b.did, "secret-dm-text")
        assert got and got["from_webid"] == a.did

        # Read receipt, B to A
        await cb.send(json.dumps({"cmd": "mark_read", "thread_id": cert_b,
                                  "message_id": got["message_id"]}))
        rr = await _wait(ca, lambda m: m.get("type") == "read_receipt" and m.get("from_did") == b.did)
        assert rr and rr["message_id"] == got["message_id"]

        # Typing (eph)
        await ca.send(json.dumps({"cmd": "typing", "cert_id": cert_a}))
        assert await _wait(cb, lambda m: m.get("type") == "typing")

        # Per-device fanout and a voice signal (eph), through their senders
        assert await _on(a, a.gw._relay_dm_fanout_entry("fan-1", b.did, "dev-1", {"ct": "secret-fanout"}))
        assert await _on(a, a.gw._relay_voice_signal(b.did, "offer", {"session_id": "s1", "sdp": "secret-sdp"}))
        assert await _until(lambda: ("/relay", "voice_signal") in wb.inner_types())

        # Decline (C to A) and withdraw (A to C)
        got_c = await _request(a, c, ca, cc)
        await cc.send(json.dumps({"cmd": "decline_friend_request", "invitation_id": got_c["invitation_id"]}))
        assert await _until(lambda: "/invite/decline" in [r for r, _t in wa.inner_types()])
        assert a.gw._store.get_pending_invite_row(got_c["invitation_id"])["status"] == "declined"
        got_c2 = await _request(a, c, ca, cc)
        await ca.send(json.dumps({"cmd": "withdraw_friend_request", "invitation_id": got_c2["invitation_id"]}))
        assert await _wait(cc, lambda m: m.get("type") == "friend_request_dismissed" and m.get("withdrawn"))

    # On the wire: only envelopes, never a did, a message or a signal in the clear.
    secrets = ("secret-dm-text", "secret-fanout", "secret-sdp", a.did, b.did, "typing", "voice_signal")
    outers_b = wb.assert_only_pxe(*secrets)
    outers_a = wa.assert_only_pxe(*secrets)
    outers_c = wc.assert_only_pxe(*secrets)
    assert {o["eph"] for o in outers_b} == {0, 1}
    # What came out of the envelopes went through the normal handlers.
    assert ("/invite", "") in wb.inner_types()
    assert ("/relay", "") in wb.inner_types()                     # the DM
    assert ("/relay", "dm_fanout") in wb.inner_types()
    assert ("/relay", "typing") in wb.inner_types()
    assert ("/relay/receipt", "") in wa.inner_types()
    assert [r for r, _t in wc.inner_types()].count("/invite") == 2
    assert ("/invite/withdraw", "") in wc.inner_types()
    assert ("/invite/decline", "") in wa.inner_types()
    for _r, _d, status in wa.inner + wb.inner + wc.inner:
        assert status[0] == "2", (_r, _d.get("content_type"), status)
    assert outers_a and outers_c
    # Nothing was queued.
    assert a.gw._store.get_pending_relays(limit=50) == []


# ── a peer that never advertised PXE ───────────────────────────────────────


@pytest.mark.asyncio
async def test_legacy_peer_keeps_todays_paths(tmp_path):
    a = _gw(tmp_path, "a")
    b = _gw(tmp_path, "b", vaulted=False)  # no data key: no inbound keys, no caps.pxe
    assert "inbound_keys" not in b.gw._build_discovery_data()
    wb = Wire(b.gw)
    async with websockets.connect(a.ws) as ca, websockets.connect(b.ws) as cb:
        await _register(ca, "alice")
        await _register(cb, "bob")
        cert_a, _cert_b = await _befriend(a, b, ca, cb)
        # Discovery as today (it also learns b's legacy seal key).
        assert await _on(a, a.gw._discover_peer_gateway(f"{b.did}@{b.http}"))
        assert not a.gw._store.peer_pxe_capable(b.did)
        assert await _dm(ca, cb, b.did, "legacy hello")
        await ca.send(json.dumps({"cmd": "typing", "cert_id": cert_a}))
        assert await _wait(cb, lambda m: m.get("type") == "typing")
    bodies = [json.loads(body) for route, body in wb.plain if route == "/relay"]
    assert bodies and not any("pxe" in x for x in bodies)
    assert any(x.get("content_type") == "sealed_dm" for x in bodies)  # sealed as today
    assert any(x.get("content_type") == "typing" for x in bodies)
    assert wb.inner == []


# ── PXE-capable, but no descriptor can be had ──────────────────────────────


@pytest.mark.asyncio
async def test_no_descriptor_means_queued_not_cleartext(tmp_path):
    a, b = _gw(tmp_path, "a"), _gw(tmp_path, "b")
    await _discover(a, b)
    wb = Wire(b.gw)
    async with websockets.connect(a.ws) as ca, websockets.connect(b.ws) as cb:
        await _register(ca, "alice")
        await _register(cb, "bob")
        cert_a, _ = await _befriend(a, b, ca, cb)
        n_before = len(wb.plain)

        # B stops serving descriptors, and A has none cached.
        real_disc = b.gw._build_discovery_data
        b.gw._build_discovery_data = lambda: {k: v for k, v in real_disc().items() if k != "inbound_keys"}
        a.gw._peer_inbound_keys.pop(b.did, None)
        a.gw._PXE_REFRESH_MIN_INTERVAL = 0

        await ca.send(json.dumps({"cmd": "local_dm", "target_webid": b.did, "content": "held text",
                                  "thread_id": "t-held"}))
        pend = await _wait(ca, lambda m: m.get("type") == "relay_pending")
        assert pend, "the DM was not queued"
        await ca.send(json.dumps({"cmd": "typing", "cert_id": cert_a}))  # eph: dropped, not queued
        await asyncio.sleep(0.5)
        assert len(wb.plain) == n_before, "something was sent in the clear"
        rows = a.gw._store.get_pending_relays(limit=50)
        assert len(rows) == 1 and rows[0]["to_webid"] == b.did
        stored = json.loads(rows[0]["payload_json"])
        assert stored["content"] == "held text" and "pxe" not in stored  # the inner payload, not a box

        # The descriptor is back: the retry seals with it.
        b.gw._build_discovery_data = real_disc
        await _on(a, a.gw._flush_relays_to_peer(b.did, b.http))
        assert await _wait(cb, lambda m: m.get("type") == "message" and m.get("content") == "held text")
    assert a.gw._store.get_pending_relays(limit=50) == []
    wb.assert_only_pxe("held text", a.did)
    assert [t for t in wb.inner_types() if t == ("/relay", "")]


@pytest.mark.asyncio
async def test_changed_pinned_key_holds_everything(tmp_path):
    a, b = _gw(tmp_path, "a"), _gw(tmp_path, "b")
    await _discover(a, b)
    other = rel.derive_mldsa87_key(os.urandom(32))
    other_pub = rel.b64u(other.public_key().public_bytes_raw())
    assert a.gw._store.pin_peer_pq_sig(b.did, other_pub) == "changed"
    wb = Wire(b.gw)
    ok = await _on(a, a.gw._send_to_peer(b.did, b.http, "/relay", {"content_type": "typing"}, eph=True))
    assert ok is False and wb.plain == []


# ── a locked recipient ─────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_locked_recipient_spools_envelopes_and_drains_them(tmp_path, monkeypatch):
    from proxion_messenger_core import gateway_vault as gv
    from proxion_messenger_core import locked_front as lf
    from proxion_messenger_core import locked_spool as ls
    from proxion_messenger_core import vault_unlock as vu
    from proxion_messenger_core.gateway import GatewayConfig

    monkeypatch.setenv("PROXION_REQUIRE_AUTH", "0")
    a = _gw(tmp_path, "a")
    bdir = tmp_path / "b"
    bdir.mkdir()
    _v, dek = gv.create_vault(vu.vault_path(bdir), gv.device2_slot(bytes(range(32))))
    keys = ls.prepare_keys(bdir, dek)
    b_ws, b_http = free_port(), free_port()
    b = _gw(tmp_path, "b", ws_port=b_ws, http_port=b_http, dek=bytes(dek))
    await _discover(a, b)
    async with websockets.connect(a.ws) as ca, websockets.connect(b.ws) as cb:
        await _register(ca, "alice")
        await _register(cb, "bob")
        cert_a, _ = await _befriend(a, b, ca, cb)
    # Both sides found each other upgraded when the contact was made, and gave
    # each other admission keys.
    assert await _until(lambda: b.did in a.gw._adm_given and a.did in b.gw._adm_given)
    snap = lf.build_snapshot(b.gw)
    lf.SnapshotKeeper(bdir)._refresh_admission(b.gw, True)
    b.h.stop()

    # B is locked: only the face listens, on the same port.
    writer = ls.SpoolWriter(bdir, keys.pub)
    face = lf.LockedGatewayFace(writer, GatewayConfig(host="127.0.0.1", port=b_ws, http_port=b_http), snap)
    front = lf.LockedFrontend(face, host="127.0.0.1", http_port=b_http)
    wface = Wire(face)
    await front.start()
    try:
        # A stranger floods the locked gateway: capped at the stranger quota.
        from proxion_messenger_core import admission as adm
        from test_locked_front import _exchange, _req
        monkeypatch.setattr(adm, "STRANGER_ITEMS", 2)
        flood = []
        for _ in range(4):
            e = ik.epoch_at(ik.now())
            junk = {"pxe": 1, "epoch": e, "eph": 0,
                    "box": rel.b64u(b"PXE1" + e.to_bytes(4, "big") + os.urandom(2725 - 8))}
            raw = await _exchange(b_http, _req("POST", "/relay", json.dumps(junk).encode()))
            flood.append(int(raw.split(b"\r\n", 1)[0].split()[1]))
        assert flood == [202, 202, 429, 429]
        wface.plain.clear()
        # A contact still gets through.
        async with websockets.connect(a.ws) as ca:
            await _register(ca, "alice")
            await ca.send(json.dumps({"cmd": "local_dm", "target_webid": b.did,
                                      "content": "while you were locked", "thread_id": "t-locked"}))
            await ca.send(json.dumps({"cmd": "typing", "cert_id": cert_a}))
            assert await _until(lambda: len(wface.plain) >= 2)
            await asyncio.sleep(0.3)
    finally:
        await front.stop()
    outers = wface.assert_only_pxe("while you were locked", a.did)
    # The DM, then typing (and presence) as ephemeral envelopes.
    assert [o["eph"] for o in outers].count(0) == 1 and len(outers) >= 2
    assert writer.accepted == 3  # two from the flood and the DM; the typing envelope was dropped
    assert all("adm" in o for o in outers)  # tagged with the key B gave A
    assert len(face._adm_quota._per_key) == 1 and face._adm_quota._stranger_items == 2
    assert a.gw._store.get_pending_relays(limit=50) == []  # "202 stored" counts as delivered
    items = list((bdir / ls.SPOOL_DIR).iterdir())
    assert len(items) == 3 and not any(b"while you were locked" in p.read_bytes() for p in items)

    # Unlock: the gateway starts again and drains the spool.
    b2 = _gw(tmp_path, "b", ws_port=b_ws, http_port=b_http, agent=b.agent, dek=bytes(dek))
    async with websockets.connect(b2.ws) as cb:
        await _register(cb, "bob")
        res = await _on(b2, ls.drain(b2.gw, bdir, keys.seed))
        assert (res.delivered, res.dropped, res.kept) == (3, 0, 0)  # the junk does not open
        got = await _wait(cb, lambda m: m.get("type") == "message" and m.get("content") == "while you were locked")
        assert got and got["from_webid"] == a.did
    assert list((bdir / ls.SPOOL_DIR).iterdir()) == []


# ── epoch rollover ─────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_epoch_rollover_seals_to_the_next_key(tmp_path, monkeypatch):
    e0 = int(time.time()) // ik.EPOCH_SECONDS
    now = {"t": e0 * ik.EPOCH_SECONDS + 600}
    monkeypatch.setattr(ik, "clock", lambda: now["t"])
    a, b = _gw(tmp_path, "a"), _gw(tmp_path, "b")
    assert b.gw._inbound_keys.epochs()[0] == e0
    await _discover(a, b)
    a.gw._PXE_REFRESH_MIN_INTERVAL = 0
    wb = Wire(b.gw)
    async with websockets.connect(a.ws) as ca, websockets.connect(b.ws) as cb:
        await _register(ca, "alice")
        await _register(cb, "bob")
        await _befriend(a, b, ca, cb)
        assert await _dm(ca, cb, b.did, "day one")
        now["t"] += ik.EPOCH_SECONDS  # the next day, for both gateways
        assert await _dm(ca, cb, b.did, "day two")
    epochs = [o["epoch"] for o in wb.assert_only_pxe("day one", "day two")]
    assert epochs[-2:] == [e0, e0 + 1], epochs
    assert a.gw._store.get_peer_pq_pin(b.did)["max_epoch"] == e0 + 1


# ── what a prober sees: unlocked (opens boxes) and locked (cannot) ─────────


def test_envelope_answers_match_between_unlocked_and_locked(tmp_path, monkeypatch):
    from test_locked_front import _exchange, _key, _normalise, _pxe_probes, _vault
    from proxion_messenger_core import locked_front as lf
    from proxion_messenger_core import locked_spool as ls
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState

    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    data = tmp_path / "d"
    dek, keys = _vault(data)
    ws_port, http_port = free_port(), free_port()
    agent = AgentState.generate()
    gw = ProxionGateway(agent, {}, {}, GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                                                     db_path=str(data / "proxion.db"), vault_dek=bytes(dek)),
                        ReadState())
    did_gw = gw._own_gateway_did()
    cur = gw._inbound_keys.published()[0]
    epoch, pub = cur["epoch"], rel.unb64u(cur["pub"], 4 * 1665)
    priv, did = _key()
    probes = _pxe_probes(did_gw, epoch, pub, did, priv)
    probes["relay_pxe_valid_again"] = probes["relay_pxe_valid"]
    probes["relay_pxe_eph_again"] = probes["relay_pxe_eph"]
    opened = []
    real_dispatch = gw._pxe_dispatch_inner

    async def spy(route, inner, client_ip):
        out = await real_dispatch(route, inner, client_ip)
        opened.append((route, inner.get("message_id"), out[0]))
        return out
    gw._pxe_dispatch_inner = spy

    async def run_all(port):
        return {k: _normalise(await _exchange(port, raw)) for k, raw in probes.items()}

    handle = start_gateway(gw, ws_port, http_port)
    try:
        unlocked = asyncio.run(run_all(http_port))
        snap = lf.build_snapshot(gw)
    finally:
        handle.stop()
    # The unlocked gateway opened both envelopes sealed to its key; the forged
    # DM inside was refused, and the answer did not say so.
    assert sorted(opened) == [("/relay", "pxe-m1", "400 Bad Request"), ("/relay", "pxe-m2", "400 Bad Request")]

    async def locked_run():
        writer = ls.SpoolWriter(data, keys.pub)
        face = lf.LockedGatewayFace(writer, GatewayConfig(host="127.0.0.1", port=ws_port,
                                                          http_port=http_port), snap)
        front = lf.LockedFrontend(face, host="127.0.0.1", http_port=http_port)
        await front.start()
        try:
            return await run_all(http_port), writer
        finally:
            await front.stop()

    locked, writer = asyncio.run(locked_run())
    diff = {k: (unlocked[k], locked[k]) for k in unlocked if unlocked[k] != locked[k]}
    assert not diff, "\n".join(f"{k}:\n  unlocked={u[:300]}\n  locked  ={v[:300]}" for k, (u, v) in diff.items())

    def status(k):
        return unlocked[k].split(b"\r\n", 1)[0].decode()
    assert status("relay_pxe_valid").startswith("HTTP/1.1 202")
    assert status("relay_pxe_junk").startswith("HTTP/1.1 202")
    assert status("relay_pxe_eph").startswith("HTTP/1.1 200")
    assert unlocked["relay_pxe_valid_again"].endswith(b'{"status":"duplicate"}')
    assert unlocked["relay_pxe_eph_again"].endswith(b'{"status":"duplicate"}')
    assert status("relay_pxe_bad_outer").startswith("HTTP/1.1 400")
    assert status("relay_pxe_extra_member").startswith("HTTP/1.1 400")
    assert status("relay_big_plain").startswith("HTTP/1.1 413")
    assert writer.accepted == 2  # the two durable boxes, kept unopened

    # After unlock the drain opens what the locked face kept: the box sealed to
    # our key opens (its forged inner DM is refused), the junk one does not.
    gw2 = ProxionGateway(agent, {}, {}, GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                                                      db_path=str(data / "proxion.db"), vault_dek=bytes(dek)),
                         ReadState())
    seen = []
    real2 = gw2._pxe_dispatch_inner

    async def spy2(route, inner, client_ip):
        out = await real2(route, inner, client_ip)
        seen.append((route, inner.get("message_id"), out[0]))
        return out
    gw2._pxe_dispatch_inner = spy2
    try:
        res = asyncio.run(ls.drain(gw2, data, keys.seed))
    finally:
        gw2._store.close()
    assert (res.delivered, res.kept) == (2, 0)
    assert seen == [("/relay", "pxe-m1", "400 Bad Request")]
    assert gw2._pxe_unopened == 1


# ── discovery when a contact is made ───────────────────────────────────────


@pytest.mark.asyncio
async def test_new_contact_gets_sealed_from_the_first_message(tmp_path):
    a, b = _gw(tmp_path, "a"), _gw(tmp_path, "b")  # neither has discovered the other
    wb = Wire(b.gw)
    async with websockets.connect(a.ws) as ca, websockets.connect(b.ws) as cb:
        await _register(ca, "alice")
        await _register(cb, "bob")
        await _befriend(a, b, ca, cb)
        n_plain = len(wb.plain)  # the friend request went the earlier way
        got = await _dm(ca, cb, b.did, "first words")
        assert got and got["from_webid"] == a.did
        # Each gives the other an admission key; later envelopes carry the tag.
        assert await _until(lambda: b.did in a.gw._adm_given and a.did in b.gw._adm_given)
        assert await _dm(ca, cb, b.did, "tagged words")
    assert a.gw._store.peer_pxe_capable(b.did) and b.gw._store.peer_pxe_capable(a.did)
    wb.plain = wb.plain[n_plain:]
    outers = wb.assert_only_pxe("first words", "tagged words", a.did)
    assert ("/relay", "") in wb.inner_types()
    assert b.gw._adm_given[a.did] != a.gw._adm_given[b.did]
    assert a.gw._adm_given[b.did] in b.gw._adm_keys.slots
    assert "adm" in outers[-1] and b.gw._adm_quota._per_key


@pytest.mark.asyncio
async def test_removing_a_contact_withdraws_its_admission_key(tmp_path):
    a, b = _gw(tmp_path, "a"), _gw(tmp_path, "b")
    async with websockets.connect(a.ws) as ca, websockets.connect(b.ws) as cb:
        await _register(ca, "alice")
        await _register(cb, "bob")
        cert_a, _ = await _befriend(a, b, ca, cb)
        assert await _until(lambda: b.did in a.gw._adm_given and a.did in b.gw._adm_given)
        issued = a.gw._adm_key_bytes(a.gw._store.get_pxe_admission(b.did)["issued_key"])
        assert issued in a.gw._adm_keys.slots
        n_slots = len(a.gw._adm_keys.slots)
        await ca.send(json.dumps({"cmd": "revoke_contact", "cert_id": cert_a}))
        assert await _wait(ca, lambda m: m.get("type") == "contact_revoked")
    assert a.gw._store.get_pxe_admission(b.did) is None and b.did not in a.gw._adm_given
    assert issued not in a.gw._adm_keys.slots and len(a.gw._adm_keys.slots) == n_slots
    assert issued not in [a.gw._adm_key_bytes(x) for x in a.gw._store.pxe_admission_slots()]


# ── the receive-side downgrade rule ────────────────────────────────────────


def _security_events(g, kind):
    with g.gw._store._conn() as conn:
        return [dict(r) for r in conn.execute(
            "SELECT * FROM security_events WHERE event_type = ?", (kind,))]


@pytest.mark.asyncio
async def test_plaintext_from_a_sealing_contact_is_dropped(tmp_path):
    from datetime import datetime, timezone
    from proxion_messenger_core.relay import sign_relay_message
    from proxion_messenger_core.sealed_relay import seal_relay_payload
    from test_locked_front import _exchange, _req

    a, b = _gw(tmp_path, "a"), _gw(tmp_path, "b")
    b_port = int(b.http.rsplit(":", 1)[1])

    def signed_dm(mid, text):
        ts = datetime.now(timezone.utc).isoformat()
        return {"from_webid": a.did, "to_webid": b.did, "message_id": mid, "content": text,
                "timestamp": ts, "signature": sign_relay_message(a.agent.identity_key, a.did, b.did, mid, text, ts)}

    async def post(body: dict):
        raw = await _exchange(b_port, _req("POST", "/relay", json.dumps(body).encode()))
        head, _, rest = raw.partition(b"\r\n\r\n")
        return head.split(b"\r\n", 1)[0].decode(), rest

    async with websockets.connect(a.ws) as ca, websockets.connect(b.ws) as cb:
        await _register(ca, "alice")
        await _register(cb, "bob")
        await _befriend(a, b, ca, cb)
        assert await _dm(ca, cb, b.did, "sealed hello")  # A seals to B, and B saw it
        assert b.gw._store.get_peer_pq_pin(a.did)["pxe_inbound"] == 1

        # A stranger's sealed_dm that does not open: the answer to compare with.
        baseline = await post({"content_type": "sealed_dm", "sealed_payload": "abc", "to_webid": b.did})
        # A plaintext DM signed by A, and a legacy sealed_dm from A.
        plain = await post(signed_dm("dg-1", "plain words"))
        seal_key = b.gw._own_pq_seal_pub_b64 or b.gw._own_x25519_pub_b64
        sealed = await post({"content_type": "sealed_dm", "to_webid": b.did,
                             "sealed_payload": seal_relay_payload(signed_dm("dg-2", "legacy words"), seal_key)})
        assert plain == baseline == sealed == ("HTTP/1.1 202 Accepted", b'{"status":"stored"}')
        late = await _wait(cb, lambda m: m.get("type") == "message"
                           and m.get("content") in ("plain words", "legacy words"), timeout=1.5)
        assert late is None, "a downgraded relay was delivered"
    events = _security_events(b, "pxe_downgrade_dropped")
    assert events and a.did in events[0]["details"]
    assert b.gw._store.get_message("dg-1") is None and b.gw._store.get_message("dg-2") is None


# ── the descriptor cache across a restart ──────────────────────────────────


@pytest.mark.asyncio
async def test_verified_descriptors_survive_a_restart(tmp_path):
    a, b = _gw(tmp_path, "a"), _gw(tmp_path, "b")
    await _discover(a, b)
    before = a.gw._pxe_current_key(b.did)
    assert before is not None
    a.h.stop()
    a.gw._store.close()
    a2 = _gw(tmp_path, "a", agent=a.agent, dek=a.dek)
    assert a2.gw._pxe_current_key(b.did) == before  # from the store, no fetch

    async def no_fetch(*_a, **_k):
        raise AssertionError("fetched before the first send")
    a2.gw._refresh_peer_pxe = no_fetch
    wb = Wire(b.gw)
    ok = await _on(a2, a2.gw._send_to_peer(b.did, b.http, "/relay", {"content_type": "typing"}, eph=True))
    assert ok
    outers = wb.assert_only_pxe()
    assert outers and outers[0]["epoch"] == before[0]
