"""A locked gateway answers a prober exactly like an unlocked one (locked_front)."""
from __future__ import annotations

import asyncio
import base64
import json
import os
import socket
import ssl
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from gwharness import free_port, start_gateway
from proxion_messenger_core import gateway_vault as gv
from proxion_messenger_core import locked_front as lf
from proxion_messenger_core import locked_spool as ls
from proxion_messenger_core import vault_unlock as vu
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.relay import sign_relay_envelope, sign_relay_message

REPO = Path(__file__).resolve().parents[2]
WEB = REPO / "web"
REMOTE = "203.0.113.9"  # every probe looks like it comes from the internet


def _key():
    priv = Ed25519PrivateKey.generate()
    return priv, pub_key_to_did(priv.public_key().public_bytes_raw())


def _dm(priv, did, to, mid, content, **extra) -> bytes:
    ts = datetime.now(timezone.utc).isoformat()
    sig = sign_relay_message(priv, did, to, mid, content, ts)
    return json.dumps({"from_webid": did, "to_webid": to, "message_id": mid,
                       "content": content, "timestamp": ts, "signature": sig, **extra}).encode()


def _req(method, path, body=b"", ctype="application/json", headers=()) -> bytes:
    head = [f"{method} {path} HTTP/1.1", "Host: gw.example", f"X-Forwarded-For: {REMOTE}",
            "Connection: close", *headers]
    if body or method == "POST":
        head += [f"Content-Type: {ctype}", f"Content-Length: {len(body)}"]
    return ("\r\n".join(head) + "\r\n\r\n").encode() + body


async def _exchange(port, raw: bytes, tls=None) -> bytes:
    r, w = await asyncio.open_connection("127.0.0.1", port, ssl=tls,
                                         server_hostname="localhost" if tls else None)
    try:
        w.write(raw)
        await w.drain()
        out = b""
        deadline = time.monotonic() + 8
        while True:
            try:
                chunk = await asyncio.wait_for(r.read(65536), max(0.1, deadline - time.monotonic()))
            except asyncio.TimeoutError:
                return out + b"<timeout>"
            except (ConnectionError, ssl.SSLError):
                return out + b"<reset>"
            if not chunk:
                return out
            out += chunk
    finally:
        w.close()


def _pxe_probes(did_gw: str, epoch: int, pub: bytes, inner_did: str, inner_priv) -> dict:
    """PXE1 envelopes: one sealed to (epoch, pub) with a well-formed but forged
    inner DM, the same as an ephemeral one, a box of the right size that does
    not open, and outer objects a gateway can refuse without any key."""
    from proxion_messenger_core import relay_envelope as rel
    inner = json.loads(_dm(inner_priv, inner_did, did_gw, "pxe-m1", "x"))
    inner["signature"] = "AAAA" + inner["signature"][4:]
    valid = rel.seal(inner, "/relay", did_gw, epoch, pub)
    eph = rel.seal(dict(inner, message_id="pxe-m2"), "/relay", did_gw, epoch, pub, eph=1)
    junk_box = b"PXE1" + epoch.to_bytes(4, "big") + os.urandom(2725 - 8)
    junk = {"pxe": 1, "epoch": epoch, "eph": 0, "box": rel.b64u(junk_box)}
    return {
        "relay_pxe_valid": _req("POST", "/relay", json.dumps(valid).encode()),
        "relay_pxe_eph": _req("POST", "/relay", json.dumps(eph).encode()),
        "relay_pxe_junk": _req("POST", "/relay", json.dumps(junk).encode()),
        "relay_pxe_bad_outer": _req("POST", "/relay", json.dumps(
            {"pxe": 1, "epoch": epoch, "eph": 0, "box": "AAAA"}).encode()),
        "relay_pxe_extra_member": _req("POST", "/relay", json.dumps(dict(valid, x=1)).encode()),
        # Only an envelope may be larger than 128 KiB.
        "relay_big_plain": _req("POST", "/relay", json.dumps({"content": "x" * (130 * 1024)}).encode()),
    }


def _probes(did_gw: str, inbound: tuple | None = None) -> dict:
    """*inbound*: ``(epoch, pub)`` to seal the PXE probes to; by default a key
    the gateway does not hold (the box has the right shape and does not open)."""
    from proxion_messenger_core.pq_kem import kem1024_keypair
    priv, did = _key()
    ts = datetime.now(timezone.utc).isoformat()
    env = {"content_type": "typing", "from_webid": did, "to_webid": did_gw, "message_id": "t1",
           "content": "", "timestamp": ts, "relay_sig_did": did, "relay_ts": ts,
           "relay_nonce": "abcdef12"}
    env["signature"] = sign_relay_envelope(priv, env)
    forged_env = dict(env, relay_nonce="abcdef13")
    return {
        "root": _req("GET", "/"),
        "index_gzip": _req("GET", "/index.html", headers=("Accept-Encoding: gzip",)),
        "css": _req("GET", "/style.css", headers=("Accept-Encoding: gzip",)),
        "missing": _req("GET", "/no-such-file.js"),
        "no_ext": _req("GET", "/settings"),
        "traversal": _req("GET", "/../../etc/passwd"),
        "health": _req("GET", "/health"),
        # The same bytes in both phases, across a restart: the binding and the
        # inbound key descriptors are signed once and stored (inbound_keys.py).
        "discovery": _req("GET", "/.well-known/proxion"),
        "connectivity": _req("GET", "/connectivity"),
        "turn": _req("GET", "/turn-credentials"),
        "profile": _req("GET", f"/profile/{did}"),
        "profile_bad": _req("GET", "/profile/nope"),
        "setup_pod": _req("GET", "/setup/pod"),
        "setup_pod_post": _req("POST", "/setup/pod", b"{}"),
        "setup_pod_options": _req("OPTIONS", "/setup/pod"),
        "short_invite": _req("GET", "/i/0123456789abcdef"),
        "invite_link": _req("GET", "/invite?from=did%3Akey%3Az6Mk%40gw.example"),
        "room_history": _req("GET", "/room-history/r1?code=c"),
        "export": _req("GET", "/export"),
        "backup": _req("GET", "/backup"),
        "contacts": _req("GET", "/contacts"),
        "contacts_post": _req("POST", "/contacts", b"{}"),
        "edits": _req("GET", "/message-edits?message_id=m"),
        "pod_disconnect": _req("POST", "/api/pod-disconnect", b"{}"),
        "webhook_get": _req("GET", "/webhook/abc"),
        "webhook_post": _req("POST", "/webhook/abc", b"{}"),
        "solid_webhook": _req("POST", "/solid-webhook/abc", b"{}"),
        "mailbox_get": _req("GET", "/mailbox/did:key:z?sig=a&ts=b&nonce=c"),
        "mailbox_post": _req("POST", "/mailbox/did:key:z", b"{}"),
        "relay_options": _req("OPTIONS", "/relay"),
        "invite_options": _req("OPTIONS", "/invite"),
        "receipt_options": _req("OPTIONS", "/relay/receipt"),
        "relay_text": _req("POST", "/relay", b"{}", ctype="text/plain"),
        "relay_huge": (b"POST /relay HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: " + REMOTE.encode()
                       + b"\r\nContent-Type: application/json\r\nContent-Length: 999999\r\n\r\n"),
        "relay_not_json": _req("POST", "/relay", b"nope"),
        "relay_unknown_key": _req("POST", "/relay", _dm(priv, did, did_gw, "m1", "x", evil=1)),
        "relay_missing": _req("POST", "/relay", json.dumps({"from_webid": did}).encode()),
        "relay_bad_sig": _req("POST", "/relay", _dm(priv, did, did_gw, "m2", "x")[:-5] + b'AA"}'),
        "relay_bad_id": _req("POST", "/relay", _dm(priv, did, did_gw, "bad id!", "x")),
        "relay_stranger_dm": _req("POST", "/relay", _dm(priv, did, did_gw, "m3", "hello")),
        "relay_sealed_empty": _req("POST", "/relay", json.dumps(
            {"content_type": "sealed_dm", "sealed_payload": "", "to_webid": did_gw}).encode()),
        "relay_sealed_unknown_key": _req("POST", "/relay", json.dumps(
            {"content_type": "sealed_dm", "sealed_payload": "abc", "zzz": 1}).encode()),
        # Valid shape, ciphertext that does not open: both phases store quietly.
        "relay_sealed_junk": _req("POST", "/relay", json.dumps(
            {"content_type": "sealed_dm", "sealed_payload": "abc", "to_webid": did_gw}).encode()),
        "relay_typing": _req("POST", "/relay", json.dumps(env).encode()),
        "relay_forged_envelope": _req("POST", "/relay", json.dumps(
            dict(forged_env, signature=env["signature"])).encode()),
        "receipt": _req("POST", "/relay/receipt", b"{}"),
        "receipt_bad_sig": _req("POST", "/relay/receipt", json.dumps(
            {"from_did": did, "to_did": did_gw, "message_id": "m", "timestamp": ts,
             "signature": "AAAA"}).encode()),
        "invite_bad": _req("POST", "/invite", b'{"@type":"Nope"}'),
        "invite_garbage": _req("POST", "/invite", b'{"@type":"FederationInvite"}'),
        "accept_bad": _req("POST", "/invite/accept", b"{}"),
        "accept_unknown": _req("POST", "/invite/accept", json.dumps(
            {"@type": "InviteAcceptance", "invitation_id": str(uuid.uuid4()),
             "from_pub_hex": priv.public_key().public_bytes_raw().hex()}).encode()),
        "decline_bad": _req("POST", "/invite/decline", b"{}"),
        "withdraw_bad": _req("POST", "/invite/withdraw", b'{"invitation_id":"x"}'),
        "devices": _req("POST", "/devices", b"{}"),
        "devices_stale": _req("POST", "/devices", json.dumps(
            {"requester_did": did, "target_did": did_gw, "ts": "2001-01-01T00:00:00+00:00",
             "nonce": "n", "signature": "s"}).encode()),
        "room_join": _req("POST", "/room-join", b"{}"),
        "put": _req("PUT", "/relay", b"{}"),
        "ws_upgrade_http_port": (b"GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                                 b"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
                                 b"Sec-WebSocket-Version: 13\r\n\r\n"),
        "garbage": b"\x16\x03\x01 nonsense\r\n\r\n",
        **_pxe_probes(did_gw, *(inbound or (int(time.time()) // 86400, kem1024_keypair()[0])),
                      did, priv),
    }


def _ws_probes(*, origins: bool = True) -> dict:
    out = {"plain_get": b"GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"}
    if origins:  # gwharness serves WebSocket without the gateway's Origin allowlist
        out["bad_origin"] = (
            b"GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            b"Origin: https://evil.example\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
            b"Sec-WebSocket-Version: 13\r\n\r\n")
    return out


def _normalise(raw: bytes) -> bytes:
    """Drop the Date header (websockets sets one); compare gzip bodies unpacked
    (gzip stamps the time it compressed, in both phases)."""
    import gzip
    head, sep, body = raw.partition(b"\r\n\r\n")
    lines = [ln for ln in head.split(b"\r\n") if not ln.lower().startswith(b"date:")]
    if b"content-encoding: gzip" in head.lower():
        body = b"gzip:" + gzip.decompress(body)
    return b"\r\n".join(lines) + sep + body


async def _ws_session(port, did_priv, did, tls=None) -> list:
    import websockets
    url = f"{'wss' if tls else 'ws'}://127.0.0.1:{port}"
    out = []
    async with websockets.connect(url, ssl=tls, server_hostname="localhost" if tls else None) as ws:
        out.append(sorted(k for k in ws.response.headers.keys() if k.lower() != "date"))
        out.append(ws.response.headers.get("Server"))
        out.append(json.loads(await ws.recv()))
        await ws.send(json.dumps({"cmd": "ping"}))
        out.append(json.loads(await ws.recv()))
        await ws.send(json.dumps({"cmd": "list_rooms"}))
        out.append(json.loads(await ws.recv()))
        await ws.send(json.dumps({"cmd": "register", "did": "https://x.example/me"}))
        out.append(json.loads(await ws.recv()))
        await ws.send(json.dumps({"cmd": "auth_response", "signature": "AAAA"}))
        out.append(json.loads(await ws.recv()))
        await ws.send(json.dumps({"cmd": "register", "did": did}))
        ch = json.loads(await ws.recv())
        out.append(sorted(ch) + [ch.get("type"), len(ch.get("nonce", ""))])
        await ws.send(json.dumps({"cmd": "auth_response", "signature": "AAAA"}))
        out.append(json.loads(await ws.recv()))
    return out


def _vault(tmp_path: Path):
    tmp_path.mkdir(parents=True, exist_ok=True)
    _v, dek = gv.create_vault(vu.vault_path(tmp_path), gv.device2_slot(bytes(range(32))))
    keys = ls.prepare_keys(tmp_path, dek)
    return dek, keys


@pytest.fixture
def prober_env(monkeypatch):
    from proxion_messenger_core.webpush import generate_vapid_keypair
    priv, pub = generate_vapid_keypair()
    monkeypatch.setenv("PROXION_REQUIRE_AUTH", "1")
    monkeypatch.setenv("PROXION_VAPID_PRIVATE_KEY", priv)
    monkeypatch.setenv("PROXION_VAPID_PUBLIC_KEY", pub)
    monkeypatch.setenv("PROXION_ALLOW_PRIVATE_RELAY", "1")
    for k in ("PROXION_PUBLIC_URL", "PROXION_HTTP_PUBLIC_URL", "PROXION_API_TOKEN",
              "PROXION_ADMIN_API_TOKEN", "PROXION_UPNP_MAPPED", "PROXION_STUN_URL"):
        monkeypatch.delenv(k, raising=False)


def test_locked_answers_match_unlocked(tmp_path, prober_env):
    data = tmp_path / "d"
    dek, keys = _vault(data)
    ws_port, http_port = free_port(), free_port()
    agent = AgentState.generate()
    did_gw = pub_key_to_did(agent.identity_pub_bytes)
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port, web_dir=str(WEB),
                        db_path=str(tmp_path / "u.db"))
    gw = ProxionGateway(agent, {}, {}, cfg, ReadState())
    probes = _probes(did_gw)
    ws_priv, ws_did = _key()

    async def run_all(port, wport):
        out = {k: _normalise(await _exchange(port, raw)) for k, raw in probes.items()}
        for k, raw in _ws_probes(origins=False).items():
            out["ws:" + k] = _normalise(await _exchange(wport, raw))
        out["ws:session"] = await _ws_session(wport, ws_priv, ws_did)
        return out

    handle = start_gateway(gw, ws_port, http_port, web_dir=str(WEB))
    try:
        unlocked = asyncio.run(run_all(http_port, ws_port))
        snap = lf.build_snapshot(gw)
    finally:
        handle.stop()

    async def locked_run():
        writer = ls.SpoolWriter(data, keys.pub)
        face = lf.LockedGatewayFace(writer, GatewayConfig(
            host="127.0.0.1", port=ws_port, http_port=http_port, web_dir=str(WEB)), snap)
        front = lf.LockedFrontend(face, host="127.0.0.1", http_port=http_port, ws_port=ws_port,
                                  web_dir=str(WEB))
        await front.start()
        try:
            return await run_all(http_port, ws_port), writer
        finally:
            await front.stop()

    locked, writer = asyncio.run(locked_run())
    diff = {k: (unlocked[k], locked[k]) for k in unlocked if unlocked[k] != locked[k]}
    assert not diff, "\n\n".join(f"{k}:\n  unlocked={str(u)[:700]}\n  locked  ={str(v)[:700]}"
                                   for k, (u, v) in diff.items())
    # The stranger's DM was kept for unlock, and the sealed probes that have
    # the right shape (the junk sealed_dm and the two durable PXE1 boxes).
    assert writer.accepted == 4, writer.accepted


# ── the spool behind the face ──────────────────────────────────────────────


def test_face_spools_durable_deliveries_and_makes_senders_retry(tmp_path, prober_env):
    data = tmp_path / "d"
    _dek, keys = _vault(data)
    priv, did = _key()
    did_gw = _key()[1]
    iid = str(uuid.uuid4())
    snap = {"v": 1, "discovery": {"did": did_gw, "proxion_address": did_gw + "@x"},
            "ws_url": "ws://127.0.0.1:1", "invites": [lf._invite_hash(iid)]}
    now = datetime.now(timezone.utc).isoformat()

    def env(ct, nonce):
        e = {"content_type": ct, "room_id": "r", "from_webid": did, "content": "c",
             "message_id": "rm" + nonce, "timestamp": now, "relay_sig_did": did, "relay_ts": now,
             "relay_nonce": nonce}
        e["signature"] = sign_relay_envelope(priv, e)
        return json.dumps(e).encode()

    async def run():
        writer = ls.SpoolWriter(data, keys.pub, max_items=4)
        face = lf.LockedGatewayFace(writer, GatewayConfig(host="127.0.0.1", web_dir=str(WEB)), snap)
        front = lf.LockedFrontend(face, host="127.0.0.1", http_port=0, web_dir=str(WEB))
        await front.start()
        port = front.http_port
        try:
            async def post(path, body):
                raw = await _exchange(port, _req("POST", path, body))
                head, _, rest = raw.partition(b"\r\n\r\n")
                return int(head.split()[1]), rest
            out = {
                "dm": await post("/relay", _dm(priv, did, did_gw, "m1", "a")),
                "sealed": await post("/relay", json.dumps(
                    {"content_type": "sealed_dm", "sealed_payload": "abc", "to_webid": did_gw}).encode()),
                "room": await post("/relay", env("room_message", "abcdef01")),
                "typing": await post("/relay", env("typing", "abcdef02")),
                "accept_ours": await post("/invite/accept", json.dumps(
                    {"@type": "InviteAcceptance", "invitation_id": iid,
                     "from_pub_hex": priv.public_key().public_bytes_raw().hex()}).encode()),
                "dm2": await post("/relay", _dm(priv, did, did_gw, "m2", "b")),
                "full": await post("/relay", _dm(priv, did, did_gw, "m3", "c")),
            }
            return out, writer
        finally:
            await front.stop()

    out, writer = asyncio.run(run())
    assert out["dm"] == (202, b'{"status":"stored"}')
    assert out["sealed"] == (202, b'{"status":"stored"}')
    assert out["room"] == (200, b'{"status":"received"}')
    assert out["typing"] == (200, b'{"status":"received"}')  # ephemeral: dropped, as unlocked
    assert out["accept_ours"] == (429, b'{"error":"invite_rate_limited"}')  # acceptor retries
    assert out["dm2"][0] == 202
    assert out["full"] == (429, b'{"error":"rate limit exceeded"}')  # spool full: sender retries
    assert writer.accepted == 4
    assert len([p for p in (data / ls.SPOOL_DIR).iterdir()]) == 4


# ── through the launcher: TLS, WebSocket origins, the switch at unlock ─────


def _tls_client():
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


async def _tls_facts(port) -> tuple:
    r, w = await asyncio.open_connection("127.0.0.1", port, ssl=_tls_client(), server_hostname="localhost")
    obj = w.get_extra_info("ssl_object")
    facts = (obj.getpeercert(binary_form=True), obj.version(), obj.cipher()[0])
    w.close()
    return facts


def test_launcher_locked_and_unlocked_look_the_same(tmp_path):
    from test_two_phase_unlock import PASSPHRASE, Gateway, _sqlcipher_or_skip, _wait_port, b64u
    _sqlcipher_or_skip()
    data = tmp_path / "gw"
    http_port, ws_port = free_port(), free_port()
    env = {"PROXION_AUTO_TLS": "1", "PROXION_REQUIRE_AUTH": "1",
           "PROXION_HTTP_PORT": str(http_port), "PROXION_WS_PORT": str(ws_port),
           "PROXION_PUBLIC_URL": f"http://127.0.0.1:{http_port}"}
    started = []
    try:
        g = Gateway(data, require_vault=True, env_extra=env)
        started.append(g)
        g.wait_line(vu.LOCKED_INIT_LINE)
        g.send("init-passphrase " + b64u(PASSPHRASE))
        g.wait_line("PROXION_SPOOL_DRAINED")
        did_gw = g.address().split("@", 1)[0]
        assert g.stop() == 0
        first_cert = (data / "tls" / "cert.pem").read_bytes()
        assert lf.read_snapshot(data) is not None
        if sys.platform != "win32":  # Windows has no POSIX file modes
            assert oct((data / lf.SNAPSHOT_FILE).stat().st_mode & 0o777) == "0o600"

        g = Gateway(data, env_extra=env)
        started.append(g)
        g.wait_line(vu.LOCKED_LINE)
        _wait_port(http_port)
        _wait_port(ws_port)
        tls = _tls_client()
        probes = {k: v for k, v in _probes(did_gw).items() if not k.startswith("relay_stranger")}
        priv, did = _key()

        from proxion_messenger_core.pq_kem import kem1024_keypair
        boxes = {}

        async def run_all(tag):
            # Fresh boxes per phase: the memory of boxes taken moves into the
            # unlocked gateway at unlock, so the same box again is a duplicate.
            boxes[tag] = _pxe_probes(did_gw, int(time.time()) // 86400, kem1024_keypair()[0], did, priv)
            out = {k: _normalise(await _exchange(http_port, raw, tls))
                   for k, raw in {**probes, **boxes[tag]}.items()}
            out["vapid"] = _normalise(await _exchange(http_port, _req("GET", "/vapid-public-key"), tls))
            out["dm"] = _normalise(await _exchange(http_port, _req(
                "POST", "/relay", _dm(priv, did, did_gw, "dm-" + tag, "hi")), tls))
            for k, raw in _ws_probes().items():
                out["ws:" + k] = _normalise(await _exchange(ws_port, raw, tls))
            out["ws:session"] = await _ws_session(ws_port, priv, did, tls)
            out["tls:http"] = await _tls_facts(http_port)
            out["tls:ws"] = await _tls_facts(ws_port)
            return out

        locked = asyncio.run(run_all("a"))
        g.send("unlock-passphrase " + b64u(PASSPHRASE))
        g.wait_line("PROXION_GATEWAY_READY")
        i = g.wait_line("PROXION_SPOOL_DRAINED")
        # The DM, the junk sealed_dm and the two durable PXE1 boxes.
        assert g.lines[i] == "PROXION_SPOOL_DRAINED 4"
        unlocked = asyncio.run(run_all("b"))
        again = asyncio.run(_exchange(http_port, boxes["a"]["relay_pxe_valid"], tls))
        assert again.endswith(b'{"status":"duplicate"}'), again[-200:]
        assert g.stop() == 0
    finally:
        for gg in started:
            if gg.proc.poll() is None:
                gg.proc.kill()
                gg.proc.wait(5)

    diff = {k: (unlocked[k], locked[k]) for k in unlocked if unlocked[k] != locked[k]}
    assert not diff, "\n\n".join(f"{k}:\n  unlocked={str(u)[:700]}\n  locked  ={str(v)[:700]}"
                                   for k, (u, v) in diff.items())
    # One certificate for the whole run, new at this start, the one on disk.
    der = locked["tls:http"][0]
    assert der == locked["tls:ws"][0]
    assert ssl.DER_cert_to_PEM_cert(der).encode() != first_cert
    assert ssl.PEM_cert_to_DER_cert((data / "tls" / "cert.pem").read_text()) == der
    assert locked["tls:http"][1] == "TLSv1.3"
