"""Receiving while locked: the sealed delivery spool (docs/AT_REST_SPOOL.md)."""
from __future__ import annotations

import asyncio
import base64
import json
import os
import sqlite3
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core import locked_spool as ls
from proxion_messenger_core import vault_unlock as vu
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.relay import sign_relay_envelope, sign_relay_message

KEK = bytes(range(32))


def _vault(tmp_path: Path) -> tuple[Path, bytearray]:
    tmp_path.mkdir(parents=True, exist_ok=True)
    _v, dek = gv.create_vault(vu.vault_path(tmp_path), gv.device2_slot(KEK))
    return tmp_path, dek


def _key():
    priv = Ed25519PrivateKey.generate()
    return priv, pub_key_to_did(priv.public_key().public_bytes_raw())


def _dm(priv, did, to, mid, content, at: datetime | None = None) -> bytes:
    ts = (at or datetime.now(timezone.utc)).isoformat()
    sig = sign_relay_message(priv, did, to, mid, content, ts)
    return json.dumps({"from_webid": did, "to_webid": to, "message_id": mid,
                       "content": content, "timestamp": ts, "signature": sig}).encode()


def _gw(db: Path) -> ProxionGateway:
    cfg = GatewayConfig(host="127.0.0.1", db_path=str(db))
    return ProxionGateway(AgentState.generate(), {}, {}, cfg, ReadState())


def _contents(gw, mid):
    row = gw._store.get_message(mid)
    return None if row is None else row["content"]


# ── vault binding ──────────────────────────────────────────────────────────


def test_spool_key_binding_roundtrip_and_tamper(tmp_path):
    d, dek = _vault(tmp_path)
    path = vu.vault_path(d)
    assert gv.verified_spool_public_key(path, dek) is None
    keys = ls.prepare_keys(d, dek)
    assert keys.created and keys.seed is not None
    assert gv.verified_spool_public_key(path, dek) == keys.pub
    # The field survives slot changes and is re-bound by a rekey.
    sid = gv.add_slot(path, gv.device2_slot(os.urandom(32)), kek=KEK)
    gv.remove_slot(path, sid)
    assert gv.verified_spool_public_key(path, dek) == keys.pub
    new = gv.rekey(path, dek, gv.device2_slot(KEK))
    assert gv.verified_spool_public_key(path, new) == keys.pub
    with pytest.raises(gv.VaultError):
        gv.verified_spool_public_key(path, dek)

    # Swap the public key on disk: detected under the right DEK.
    doc = json.loads(path.read_bytes())
    other_pub, _seed = ls.kem1024_keypair()
    doc["spool"]["pub"] = base64.urlsafe_b64encode(other_pub).rstrip(b"=").decode()
    path.write_text(json.dumps(doc))
    with pytest.raises(gv.VaultError):
        gv.verified_spool_public_key(path, new)
    # A rekey drops a binding whose MAC fails rather than re-blessing it.
    newer = gv.rekey(path, new, gv.device2_slot(KEK))
    assert gv.read_vault(path).spool is None
    assert gv.verified_spool_public_key(path, newer) is None


@pytest.mark.parametrize("mutate", [
    lambda s: s.update(extra=1),
    lambda s: s.update(alg="X25519"),
    lambda s: s.update(pub=s["pub"][:-4]),
    lambda s: s.update(mac=s["mac"] + "AAAA"),
    lambda s: s.pop("mac"),
])
def test_vault_parser_is_strict_about_spool(tmp_path, mutate):
    d, dek = _vault(tmp_path)
    ls.prepare_keys(d, dek)
    path = vu.vault_path(d)
    doc = json.loads(path.read_bytes())
    mutate(doc["spool"])
    path.write_text(json.dumps(doc))
    with pytest.raises(gv.VaultError):
        gv.read_vault(path)


def test_tampered_key_refuses_drain_and_quarantines(tmp_path):
    d, dek = _vault(tmp_path)
    keys = ls.prepare_keys(d, dek)
    w = ls.SpoolWriter(d, keys.pub)
    priv, did = _key()
    assert w.write(ls.ROUTE_RELAY, _dm(priv, did, "did:key:zR", "m1", "x"))
    path = vu.vault_path(d)
    doc = json.loads(path.read_bytes())
    attacker_pub, _ = ls.kem1024_keypair()
    doc["spool"]["pub"] = base64.urlsafe_b64encode(attacker_pub).rstrip(b"=").decode()
    path.write_text(json.dumps(doc))

    again = ls.prepare_keys(d, dek)
    assert again.tampered and again.seed is None
    assert again.pub != attacker_pub and again.pub != keys.pub
    assert gv.verified_spool_public_key(path, dek) == again.pub
    # Items and the old private key are kept aside, unopened.
    q = list((d / ls.QUARANTINE_DIR).iterdir())
    assert len(q) == 1 and len(list((q[0] / ls.SPOOL_DIR).iterdir())) == 1
    assert (q[0] / ls.SPOOL_KEY_FILE).exists()
    assert not (d / ls.SPOOL_DIR).exists() or not any((d / ls.SPOOL_DIR).iterdir())

    assert again.set_aside == 1
    spool = vu.LockedDeliverySpool(d)
    gw = _gw(tmp_path / "g.db")
    spool.keys = again
    assert asyncio.run(spool.drain(gw, dek)) == 0
    # The owner is told at sign-in; the desktop app reads the status line.
    assert gw._spool_tampered == 1 and spool.set_aside == 1


def test_quarantine_keeps_the_newest_batches_within_caps(tmp_path):
    d, dek = _vault(tmp_path)
    q = d / ls.QUARANTINE_DIR
    priv, did = _key()
    for i in range(5):
        keys = ls.prepare_keys(d, dek)
        w = ls.SpoolWriter(d, keys.pub)
        for j in range(i + 1):
            assert w.write(ls.ROUTE_RELAY, _dm(priv, did, "did:key:zR", f"m{i}-{j}", "x"))
        doc = json.loads(vu.vault_path(d).read_bytes())
        doc["spool"]["pub"] = base64.urlsafe_b64encode(ls.kem1024_keypair()[0]).rstrip(b"=").decode()
        vu.vault_path(d).write_text(json.dumps(doc))
        got = ls.prepare_keys(d, dek)
        assert got.tampered and got.set_aside == i + 1
        got.wipe()
        time.sleep(0.01)  # distinct mtimes
    batches = sorted(q.iterdir(), key=lambda p: p.stat().st_mtime_ns)
    assert len(batches) == ls.QUARANTINE_MAX_BATCHES
    # The oldest went first: the kept ones hold 3, 4 and 5 items.
    assert [len(list((b / ls.SPOOL_DIR).iterdir())) for b in batches] == [3, 4, 5]
    # A byte cap smaller than the batches keeps only the newest one.
    newest = batches[-1].name
    assert ls.prune_quarantine(d, keep=newest, max_bytes=1) == 2
    assert [p.name for p in q.iterdir()] == [newest]


def test_unopenable_items_are_deleted_one_by_one_at_drain(tmp_path):
    d, dek = _vault(tmp_path / "d")
    keys = ls.prepare_keys(d, dek)
    w = ls.SpoolWriter(d, keys.pub)
    priv, did = _key()
    assert w.write(ls.ROUTE_RELAY, _dm(priv, did, "did:key:zR", "good-1", "kept"))
    body = _dm(priv, did, "did:key:zR", "other-key", "x")
    other_pub, _ = ls.kem1024_keypair()
    (d / ls.SPOOL_DIR / "other").write_bytes(ls.seal_item(other_pub, ls.ROUTE_RELAY, body))
    flipped = bytearray(ls.seal_item(keys.pub, ls.ROUTE_RELAY, body))
    flipped[-1] ^= 1
    (d / ls.SPOOL_DIR / "flipped").write_bytes(bytes(flipped))
    (d / ls.SPOOL_DIR / "short").write_bytes(b"PXQ1" + b"\0" * 100)

    gw = _gw(tmp_path / "g.db")
    res = asyncio.run(ls.drain(gw, d, keys.seed))
    assert (res.delivered, res.dropped, res.kept) == (1, 3, 0)
    assert _contents(gw, "good-1") == "kept"
    assert not any((d / ls.SPOOL_DIR).iterdir())  # nothing left that could be retried
    assert not (d / ls.QUARANTINE_DIR).exists()  # a bad item is not a key swap


def test_interrupted_rotation_recovers(tmp_path):
    d, dek = _vault(tmp_path)
    keys = ls.prepare_keys(d, dek)
    # Crash after the vault got the new key but before spool.key.next moved.
    from proxion_messenger_core.data_seal import DataSealer
    pub2, seed2 = ls.kem1024_keypair()
    ls._write_key(DataSealer(dek), d / ls.SPOOL_KEY_NEXT, seed2, pub2)
    gv.set_spool_public_key(vu.vault_path(d), dek, pub2)
    got = ls.prepare_keys(d, dek)
    assert got.pub == pub2 and bytes(got.seed) == seed2 and not got.tampered
    assert not (d / ls.SPOOL_KEY_NEXT).exists()
    # The other direction: next written, vault not yet changed.
    ls._write_key(DataSealer(dek), d / ls.SPOOL_KEY_NEXT, *reversed(ls.kem1024_keypair()))
    got = ls.prepare_keys(d, dek)
    assert got.pub == pub2 and not (d / ls.SPOOL_KEY_NEXT).exists()
    assert keys.pub != pub2


# ── item format ────────────────────────────────────────────────────────────


def test_items_are_padded_sealed_and_bound(tmp_path):
    pub, seed = ls.kem1024_keypair()
    marker = b"PLAINTEXT-MARKER-7731"
    for n in (10, 5000, 30000, 120000):
        body = marker + b"x" * n
        blob = ls.seal_item(pub, ls.ROUTE_RELAY, body)
        assert len(blob) in ls.BUCKETS
        assert marker not in blob
        rec = ls.open_item(seed, blob)
        assert rec.body == body and rec.route == ls.ROUTE_RELAY
    with pytest.raises(ValueError):
        ls.seal_item(pub, ls.ROUTE_RELAY, b"x" * ls.BUCKETS[-1])
    blob = bytearray(ls.seal_item(pub, ls.ROUTE_INVITE, b"{}"))
    _pub2, seed2 = ls.kem1024_keypair()
    with pytest.raises(ValueError):
        ls.open_item(seed2, bytes(blob))
    blob[-1] ^= 1
    with pytest.raises(ValueError):
        ls.open_item(seed, bytes(blob))


# ── the locked checks ──────────────────────────────────────────────────────


def test_locked_check_accepts_only_verifiable_durable_deliveries():
    priv, did = _key()
    good = _dm(priv, did, "did:key:zR", "m-1", "hi")
    assert ls.locked_check(ls.ROUTE_RELAY, good)
    bad = json.loads(good)
    bad["content"] = "changed"
    assert not ls.locked_check(ls.ROUTE_RELAY, json.dumps(bad).encode())
    stale = _dm(priv, did, "did:key:zR", "m-2", "hi", datetime.now(timezone.utc) - timedelta(hours=1))
    assert not ls.locked_check(ls.ROUTE_RELAY, stale)
    assert ls.locked_check(ls.ROUTE_RELAY, json.dumps(
        {"content_type": "sealed_dm", "sealed_payload": "abc", "to_webid": "x"}).encode())
    now = datetime.now(timezone.utc).isoformat()
    for ct, ok in (("room_message", True), ("typing", False), ("voice_signal", False)):
        env = {"content_type": ct, "room_id": "r", "from_webid": did, "content": "c",
               "message_id": "rm", "timestamp": now, "relay_sig_did": did, "relay_ts": now,
               "relay_nonce": "abcdef12"}
        env["signature"] = sign_relay_envelope(priv, env)
        assert ls.locked_check(ls.ROUTE_RELAY, json.dumps(env).encode()) is ok, ct
    assert not ls.locked_check(ls.ROUTE_RELAY, b"not json")
    assert not ls.locked_check("/devices", good)
    https = json.loads(good)
    https["from_webid"] = "https://example.org/profile#me"
    assert not ls.locked_check(ls.ROUTE_RELAY, json.dumps(https).encode())


# ── drain ──────────────────────────────────────────────────────────────────


def test_drain_in_arrival_order_with_arrival_time_checks(tmp_path):
    d, dek = _vault(tmp_path / "d")
    keys = ls.prepare_keys(d, dek)
    w = ls.SpoolWriter(d, keys.pub)
    priv, did = _key()
    to = "did:key:zRecipient"
    # Arrived 30 minutes ago with a then-fresh signature: still verifies.
    past = datetime.now(timezone.utc) - timedelta(minutes=30)
    body = _dm(priv, did, to, "old-1", "from the past", past)
    blob = ls.seal_item(keys.pub, ls.ROUTE_RELAY, body,
                        arrival_ns=int(past.timestamp() * 1e9))
    (d / ls.SPOOL_DIR / "a" ).write_bytes(blob)
    assert w.write(ls.ROUTE_RELAY, _dm(priv, did, to, "new-1", "now"))
    # Older than a relay's retry life: dropped.
    ancient = ls.seal_item(keys.pub, ls.ROUTE_RELAY, body, arrival_ns=time.time_ns() - 3 * 86400 * 10**9)
    (d / ls.SPOOL_DIR / "b").write_bytes(ancient)
    (d / ls.SPOOL_DIR / "c").write_bytes(os.urandom(ls.BUCKETS[0]))  # garbage

    gw = _gw(tmp_path / "g.db")
    order = []
    real = gw._handle_relay_post

    async def spy(body, client_ip="unknown"):
        order.append(json.loads(body)["message_id"])
        return await real(body, client_ip=client_ip)

    gw._handle_relay_post = spy
    res = asyncio.run(ls.drain(gw, d, keys.seed))
    assert (res.delivered, res.dropped, res.kept) == (2, 2, 0)
    assert order == ["old-1", "new-1"]
    assert _contents(gw, "old-1") == "from the past"
    assert not any((d / ls.SPOOL_DIR).iterdir())


@pytest.mark.parametrize("crash_at", ["after_handler", "after_mark"])
def test_crash_mid_drain_does_not_duplicate(tmp_path, monkeypatch, crash_at):
    d, dek = _vault(tmp_path / "d")
    keys = ls.prepare_keys(d, dek)
    w = ls.SpoolWriter(d, keys.pub)
    priv, did = _key()
    to = "did:key:zRecipient"
    for i in range(3):
        assert w.write(ls.ROUTE_RELAY, _dm(priv, did, to, f"c-{i}", f"msg {i}"))

    class Crash(BaseException):
        pass

    calls = {"n": 0}
    if crash_at == "after_handler":
        real = ls._dispatch

        async def dispatch(gw, rec):
            status = await real(gw, rec)
            calls["n"] += 1
            if calls["n"] == 2:
                raise Crash()
            return status
        monkeypatch.setattr(ls, "_dispatch", dispatch)
    else:
        real_rm = ls._remove_item

        def remove(path):
            calls["n"] += 1
            if calls["n"] == 2:
                raise Crash()
            real_rm(path)
        monkeypatch.setattr(ls, "_remove_item", remove)

    db = tmp_path / "g.db"
    gw = _gw(db)
    with pytest.raises(Crash):
        asyncio.run(ls.drain(gw, d, keys.seed))
    monkeypatch.undo()
    gw._store.close()
    gw2 = _gw(db)  # the restarted gateway
    res = asyncio.run(ls.drain(gw2, d, keys.seed))
    assert res.kept == 0 and not any((d / ls.SPOOL_DIR).iterdir())
    if crash_at == "after_mark":
        assert res.duplicates == 1 and res.delivered == 1
    for i in range(3):
        assert _contents(gw2, f"c-{i}") == f"msg {i}"
    with gw2._store._conn() as conn:
        n = conn.execute("SELECT count(*) FROM messages WHERE message_id LIKE 'c-%'").fetchone()[0]
        events = conn.execute(
            "SELECT count(*) FROM relay_delivery_events WHERE relay_id LIKE 'c-%'").fetchone()[0] \
            if _has_table(conn, "relay_delivery_events") else 3
    assert n == 3 and events == 3


def _has_table(conn, name):
    return conn.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (name,)).fetchone() is not None


# ── the writer ─────────────────────────────────────────────────────────────


def test_writer_rate_limits_per_source(tmp_path):
    pub, _seed = ls.kem1024_keypair()
    w = ls.SpoolWriter(tmp_path, pub, per_source_per_min=3, global_per_min=5)
    assert [w.admit("1.2.3.4") for _ in range(4)] == [True, True, True, False]
    assert [w.admit("5.6.7.8") for _ in range(3)] == [True, True, False]  # global cap


def test_spool_disabled_without_key_or_address(tmp_path):
    d, _dek = _vault(tmp_path)

    async def run(**kw):
        s = vu.LockedDeliverySpool(d, **kw)
        await s.start()
        await s.stop()
        return s.enabled

    assert asyncio.run(run()) is False  # no listen address
    assert asyncio.run(run(host="127.0.0.1", port=0)) is False  # vault has no spool key
    assert sorted(p.name for p in d.iterdir()) == [gv.VAULT_FILE]


# ── through the launcher, with a live sending gateway ──────────────────────


def test_locked_gateway_receives_from_live_gateway_and_drains(tmp_path, monkeypatch):
    from test_two_phase_unlock import PASSPHRASE, Gateway, _sqlcipher_or_skip, b64u
    from gwharness import free_port, register, start_gateway
    import websockets
    from proxion_messenger_core.data_seal import localstore_wrap_key, sqlcipher_key
    from proxion_messenger_core.local_store import LocalStore

    _sqlcipher_or_skip()
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    monkeypatch.setenv("PROXION_REQUIRE_AUTH", "0")
    data = tmp_path / "b"
    started = []
    try:
        g = Gateway(data, require_vault=True)
        started.append(g)
        g.wait_line(vu.LOCKED_INIT_LINE)
        g.send("init-passphrase " + b64u(PASSPHRASE))
        g.wait_line("PROXION_GATEWAY_READY")
        did_b = g.address().split("@", 1)[0]
        g.wait_line("PROXION_SPOOL_DRAINED")
        assert g.stop() == 0
        assert gv.read_vault(vu.vault_path(data)).spool is not None

        def snapshot():
            return {p: (p.stat().st_size, p.stat().st_mtime_ns) for p in data.rglob("*")
                    if p.is_file() and ls.SPOOL_DIR not in p.relative_to(data).parts}

        before = snapshot()
        g = Gateway(data)
        started.append(g)
        g.wait_line(vu.LOCKED_LINE)
        port = g.http_port
        # The locked gateway serves the app shell like an unlocked one. This one
        # is bound to loopback, so it keeps no public snapshot on disk and has
        # no discovery document to give while locked.
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=10) as resp:
            assert resp.status == 200 and b"<html" in resp.read().lower()
        assert not (data / "public.json").exists()
        with pytest.raises((urllib.error.URLError, ConnectionError)):
            urllib.request.urlopen(f"http://127.0.0.1:{port}/.well-known/proxion", timeout=10)

        agent_a = AgentState.generate()
        ws_a, http_a = free_port(), free_port()
        cfg = GatewayConfig(host="127.0.0.1", port=ws_a, http_port=http_a,
                            public_url=f"ws://127.0.0.1:{ws_a}", db_path=str(tmp_path / "a.db"))
        gw_a = ProxionGateway(agent_a, {}, {}, cfg, ReadState())
        start_gateway(gw_a, ws_a, http_a)
        did_a = pub_key_to_did(agent_a.identity_pub_bytes)
        browser_a = pub_key_to_did(Ed25519PrivateKey.generate().public_key().public_bytes_raw())
        marker = "spool-marker-5a1f0c"

        async def send():
            async with websockets.connect(f"ws://127.0.0.1:{ws_a}") as conn:
                await register(conn, browser_a)
                await conn.send(json.dumps({
                    "cmd": "local_dm", "target_webid": did_b,
                    "target_gateway_url": f"http://127.0.0.1:{port}",
                    "content": marker, "thread_id": "t-spool",
                }))
                deadline = time.monotonic() + 20
                while time.monotonic() < deadline:
                    files = list((data / ls.SPOOL_DIR).glob("*")) if (data / ls.SPOOL_DIR).exists() else []
                    if [f for f in files if not f.name.startswith(".")]:
                        return
                    await asyncio.sleep(0.1)

        asyncio.run(send())
        items = [f for f in (data / ls.SPOOL_DIR).iterdir() if not f.name.startswith(".")]
        assert len(items) == 1
        raw = items[0].read_bytes()
        assert len(raw) in ls.BUCKETS
        for secret in (marker, did_a, did_a.split(":")[-1], browser_a):
            assert secret.encode() not in raw
        assert items[0].stat().st_mtime == 0
        # Nothing but the spool changed while locked: no database, key or log write.
        assert snapshot() == before

        g.send("unlock-passphrase " + b64u(PASSPHRASE))
        g.wait_line("PROXION_GATEWAY_READY")
        i = g.wait_line("PROXION_SPOOL_DRAINED")
        assert g.lines[i] == "PROXION_SPOOL_DRAINED 1"
        assert g.stop() == 0
        assert not any((data / ls.SPOOL_DIR).iterdir())
    finally:
        for gg in started:
            if gg.proc.poll() is None:
                gg.proc.kill()
                gg.proc.wait(5)

    dek = gv.open_vault(vu.vault_path(data), passphrase=PASSPHRASE)
    store = LocalStore(str(data / "proxion.db"), db_wrap_key=localstore_wrap_key(dek),
                       db_key=sqlcipher_key(dek))
    try:
        with store._conn() as conn:
            rows = conn.execute("SELECT from_webid FROM messages WHERE content = ?", (marker,)).fetchall()
    finally:
        store.close()
    assert [r[0] for r in rows] == [did_a]
    with pytest.raises(sqlite3.DatabaseError):
        sqlite3.connect(str(data / "proxion.db")).execute("SELECT 1 FROM messages").fetchall()
