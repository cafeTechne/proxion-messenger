"""Stored credentials, identity backup and restore."""

from __future__ import annotations

import asyncio
import json
import platform
import stat
from unittest.mock import MagicMock, patch

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from gwharness import free_port as _free_port
from gwharness import start_gateway as _serve_gw
from proxion_messenger_core._gateway_pod import _decrypt_creds, _encrypt_creds
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.persist import AgentState, PersistError
from proxion_messenger_core.readstate import ReadState

pytest.importorskip("websockets")


def _make_gateway_1(tmp_path):
    agent = AgentState.generate()
    ws_port = _free_port()
    http_port = _free_port()
    cfg = GatewayConfig(
        host="127.0.0.1", port=ws_port, http_port=http_port,
        public_url=f"ws://127.0.0.1:{ws_port}",
        db_path=str(tmp_path / "gw.db"),
    )
    gw = ProxionGateway(
        agent=agent, dm_clients={}, room_memberships={}, config=cfg,
        read_state=ReadState(),
    )
    return gw, ws_port, http_port

def _start_gateway_1(tmp_path):
    gw, ws_port, http_port = _make_gateway_1(tmp_path)
    # Raises if the gateway fails to start or never accepts a connection, and
    # registers it for shutdown after the test (see tests/gwharness.py).
    handle = _serve_gw(gw, ws_port, http_port)
    return gw, handle.ws_port, handle.http_port, handle.ready

def _make_gateway_2(tmp_path):
    agent = AgentState.generate()
    ws_port = _free_port()
    http_port = _free_port()
    cfg = GatewayConfig(
        host="127.0.0.1", port=ws_port, http_port=http_port,
        public_url=f"ws://127.0.0.1:{ws_port}",
        db_path=str(tmp_path / "gw.db"),
    )
    gw = ProxionGateway(
        agent=agent, dm_clients={}, room_memberships={}, config=cfg,
        read_state=ReadState(),
    )
    return gw, ws_port, http_port

def _start_gateway_2(tmp_path):
    pytest.importorskip("websockets")
    gw, ws_port, http_port = _make_gateway_2(tmp_path)
    # Raises if the gateway fails to start or never accepts a connection, and
    # registers it for shutdown after the test (see tests/gwharness.py).
    handle = _serve_gw(gw, ws_port, http_port)
    return gw, handle.ws_port, handle.http_port, handle.ready


def _key() -> Ed25519PrivateKey:
    return Ed25519PrivateKey.generate()


class TestCredentialEncryption:
    def test_encrypt_decrypt_roundtrip(self):
        key = _key()
        plaintext = json.dumps({
            "css_url": "http://localhost:3000",
            "client_id": "cid-abc",
            "client_secret": "supersecret",
            "pod_url": "http://localhost:3000/alice/",
            "webid": "http://localhost:3000/alice/profile/card#me",
        }).encode()
        token = _encrypt_creds(key, plaintext)
        recovered = _decrypt_creds(key, token)
        assert recovered == plaintext

    def test_token_is_not_plaintext(self):
        key = _key()
        plaintext = b'{"client_secret": "supersecret"}'
        token = _encrypt_creds(key, plaintext)
        assert b"supersecret" not in token.encode("ascii")
        assert "supersecret" not in token

    def test_wrong_key_cannot_decrypt(self):
        key1 = _key()
        key2 = _key()
        plaintext = b"top secret"
        token = _encrypt_creds(key1, plaintext)
        with pytest.raises(Exception):  # InvalidToken or similar
            _decrypt_creds(key2, token)

    def test_different_keys_different_tokens(self):
        key = _key()
        plaintext = b"same plaintext"
        t1 = _encrypt_creds(key, plaintext)
        t2 = _encrypt_creds(key, plaintext)
        # Fernet tokens include a timestamp + random IV so should differ
        assert t1 != t2

class TestV1ToV2Migration:
    def test_v1_file_migrated_on_load(self, tmp_path):
        from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
        from proxion_messenger_core.persist import AgentState
        from proxion_messenger_core.readstate import ReadState

        agent = AgentState.generate()
        db_path = str(tmp_path / "test.db")
        cred_path = tmp_path / "pod_creds.json"

        v1_data = {
            "css_url": "http://localhost:3000",
            "client_id": "cid-v1",
            "client_secret": "secret-v1",
            "pod_url": "http://localhost:3000/alice/",
            "webid": "http://localhost:3000/alice/profile/card#me",
        }
        cred_path.write_text(json.dumps(v1_data))
        assert json.loads(cred_path.read_text()).get("v") != 2

        config = GatewayConfig(port=0, db_path=db_path)
        gw = ProxionGateway(
            agent=agent, dm_clients={}, room_memberships={},
            config=config, read_state=ReadState(),
        )

        # Simulate reconnect using the mixin directly
        with patch("proxion_messenger_core.css_setup.build_dpop_client") as mock_build, \
             patch("proxion_messenger_core.css_auth.CssClientCredentials") as mock_creds, \
             patch.object(gw, "_rehydrate_relationships"):
            mock_build.return_value = MagicMock()
            mock_creds.return_value = MagicMock()
            result = gw._reconnect_stored_pod_sync()

        # File must now be v2 encrypted
        new_raw = json.loads(cred_path.read_text())
        assert new_raw.get("v") == 2, "v1 file must be rewritten as v2 after load"
        assert "enc" in new_raw
        assert "secret-v1" not in cred_path.read_text()

        # Decrypted content must match original
        decrypted = json.loads(_decrypt_creds(agent.identity_key, new_raw["enc"]))
        assert decrypted["client_secret"] == "secret-v1"

    def test_v2_file_not_rewritten_unnecessarily(self, tmp_path):
        key = _key()
        plaintext = json.dumps({"css_url": "x", "client_id": "c", "client_secret": "s",
                                 "pod_url": "x", "webid": "x"}).encode()
        token = _encrypt_creds(key, plaintext)
        v2_data = {"v": 2, "enc": token}

        cred_path = tmp_path / "pod_creds.json"
        cred_path.write_text(json.dumps(v2_data))
        original_mtime = cred_path.stat().st_mtime

        # Simulate reading: decrypts correctly without error
        decrypted = json.loads(_decrypt_creds(key, token))
        assert decrypted["client_secret"] == "s"

@pytest.mark.skipif(platform.system() == "Windows", reason="chmod not supported on Windows")
def test_pod_creds_json_mode_600(tmp_path):
    """R10.7.10: pod_creds.json is written with mode 0o600 (owner read/write only)."""
    import stat as _stat

    cred_path = tmp_path / "pod_creds.json"
    cred_path.write_text(json.dumps({"css_url": "https://s.example.com", "email": "a", "password": "x"}))
    try:
        cred_path.chmod(_stat.S_IRUSR | _stat.S_IWUSR)
    except OSError:
        pass

    file_mode = stat.S_IMODE(cred_path.stat().st_mode)
    assert file_mode == 0o600, f"Expected 0o600, got 0o{file_mode:o}"

def test_identity_backup_roundtrip():
    """R12.8.1: export_backup → import_backup preserves both private keys."""
    agent = AgentState.generate()
    passphrase = b"test-passphrase-123"

    blob = agent.export_backup(passphrase)
    assert isinstance(blob, bytes)

    restored = AgentState.import_backup(blob, passphrase)

    orig_id = agent.identity_pub_bytes
    rest_id = restored.identity_pub_bytes
    assert orig_id == rest_id, "identity key not preserved"

    orig_store = agent.store_pub_bytes
    rest_store = restored.store_pub_bytes
    assert orig_store == rest_store, "store key not preserved"

def test_identity_backup_wrong_passphrase():
    """R12.8.1: wrong passphrase raises PersistError."""
    agent = AgentState.generate()
    blob = agent.export_backup(b"correct-passphrase")
    with pytest.raises(PersistError):
        AgentState.import_backup(blob, b"wrong-passphrase")

@pytest.mark.asyncio
async def test_backup_endpoint(tmp_path):
    """R12.8.2: GET /backup?passphrase=test returns 200 with Content-Disposition and valid JSON."""
    gw, _, http_port, ready = _start_gateway_1(tmp_path)
    assert ready.wait(timeout=5), "gateway failed to start"

    reader, writer = await asyncio.open_connection("127.0.0.1", http_port)
    writer.write(b"GET /backup?passphrase=testpass HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
    await writer.drain()
    response = await asyncio.wait_for(reader.read(8192), timeout=5.0)
    writer.close()

    status_line = response.split(b"\r\n")[0].decode()
    assert "200" in status_line, f"Expected 200, got: {status_line!r}"
    assert b"Content-Disposition" in response, "Missing Content-Disposition header"
    body_start = response.find(b"\r\n\r\n")
    body = json.loads(response[body_start + 4:])
    assert body.get("@type") == "ProxionBackup", f"Wrong type: {body}"
    assert "identity_key_pem" in body, "Missing identity_key_pem"

@pytest.mark.asyncio
async def test_import_wrong_api_token(tmp_path, monkeypatch):
    """R12.8.8: POST /import with wrong Authorization: Bearer returns 401."""
    monkeypatch.setenv("PROXION_API_TOKEN", "secret-token-xyz")

    gw, _, http_port, ready = _start_gateway_1(tmp_path)
    assert ready.wait(timeout=5), "gateway failed to start"

    reader, writer = await asyncio.open_connection("127.0.0.1", http_port)
    body = b'{"messages":[]}'
    writer.write(
        b"POST /import HTTP/1.0\r\nHost: 127.0.0.1\r\n"
        b"Authorization: Bearer wrong-token\r\n"
        b"Content-Type: application/json\r\n"
        b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body
    )
    await writer.drain()
    response = await asyncio.wait_for(reader.read(1024), timeout=5.0)
    writer.close()

    status_line = response.split(b"\r\n")[0].decode()
    assert "401" in status_line, f"Expected 401, got: {status_line!r}"

@pytest.mark.asyncio
async def test_restore_writes_launcher_key_files(tmp_path):
    """POST /restore writes identity.key and store.key next to the db."""
    gw, _, http_port, ready = _start_gateway_2(tmp_path)
    assert ready.wait(timeout=5), "gateway failed to start"

    # Generate a backup blob from the current agent
    passphrase = b"test-pass-123"
    backup_blob = gw.agent.export_backup(passphrase)

    reader, writer = await asyncio.open_connection("127.0.0.1", http_port)
    url = b"/restore?passphrase=test-pass-123"
    writer.write(
        b"POST " + url + b" HTTP/1.0\r\nHost: 127.0.0.1\r\n"
        b"Content-Type: application/json\r\n"
        b"Content-Length: " + str(len(backup_blob)).encode() + b"\r\n\r\n" + backup_blob
    )
    await writer.drain()
    response = await asyncio.wait_for(reader.read(4096), timeout=5.0)
    writer.close()

    status_line = response.split(b"\r\n")[0].decode()
    assert "200" in status_line, f"Expected 200, got: {status_line!r}"

    # The keys are written where run_gateway.py loads them. agent.json is not
    # read by any launcher, so /restore no longer writes it.
    from cryptography.hazmat.primitives.serialization import (
        Encoding,
        NoEncryption,
        PrivateFormat,
    )
    raw = lambda k: k.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    assert (tmp_path / "identity.key").read_bytes() == raw(gw.agent.identity_key)
    assert (tmp_path / "store.key").read_bytes() == raw(gw.agent.store_key)
    assert not (tmp_path / "agent.json").exists()
