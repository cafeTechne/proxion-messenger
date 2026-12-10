from __future__ import annotations

import base64
import json

import pytest

from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.stream_sink import DIRECT_STREAM_MAX_BYTES, hash_stream_block


class DummySocket:
    def __init__(self) -> None:
        self.sent: list[dict] = []

    async def send(self, text: str) -> None:
        self.sent.append(json.loads(text))


def _make_gateway(tmp_path) -> ProxionGateway:
    agent = AgentState.generate()
    cfg = GatewayConfig(db_path=str(tmp_path / "gw.db"))
    return ProxionGateway(agent, [], [], config=cfg)


@pytest.mark.asyncio
async def test_owner_session_streams_64bit_offsets_and_finalizes_while_guest_rejected(tmp_path):
    gw = _make_gateway(tmp_path)
    owner_ws = DummySocket()
    guest_ws = DummySocket()

    # Register owner_ws on loopback; guest_ws is proxied/non-owner.
    gw._client_webids[owner_ws] = pub_key_to_did(gw.agent.identity_pub_bytes)
    gw._session_meta[owner_ws] = {"ip_addr": "127.0.0.1"}
    gw._proven_sockets.add(owner_ws)

    gw._client_webids[guest_ws] = "did:key:z6MkGuestNotOwner1111111111111111111111111111111"
    gw._session_meta[guest_ws] = {"ip_addr": "203.0.113.9", "proxied": True}

    tid = "99999999-aaaa-4bbb-8ccc-dddddddddddd"

    # Guest cannot open a stream sink.
    await gw._handle_stream_sink_open(guest_ws, {
        "cmd": "stream_sink_open", "req_id": "g1", "transfer_id": tid,
        "filename": "guest.zip", "expected_size": 16,
    })
    assert guest_ws.sent[-1]["code"] == "E_AUTH"

    # Owner opens a sparse 2 TiB file, writes header + tail at 2 TiB - 8, and finalizes!
    await gw._handle_stream_sink_open(owner_ws, {
        "cmd": "stream_sink_open", "req_id": "o1", "transfer_id": tid,
        "filename": "sparse-2tib.zip", "expected_size": DIRECT_STREAM_MAX_BYTES,
    })
    assert owner_ws.sent[-1]["type"] == "stream_sink_opened"

    head = b"PK\x03\x04head"
    tail = b"TAILEND!"
    await gw._handle_stream_sink_write(owner_ws, {
        "cmd": "stream_sink_write", "req_id": "o2", "transfer_id": tid,
        "offset": 0, "data_b64": base64.b64encode(head).decode("ascii"),
        "block_digest": hash_stream_block(head),
    })
    assert owner_ws.sent[-1]["type"] == "stream_sink_written"

    tail_offset = DIRECT_STREAM_MAX_BYTES - len(tail)
    await gw._handle_stream_sink_write(owner_ws, {
        "cmd": "stream_sink_write", "req_id": "o3", "transfer_id": tid,
        "offset": tail_offset, "data_b64": base64.b64encode(tail).decode("ascii"),
        "block_digest": hash_stream_block(tail),
    })
    assert owner_ws.sent[-1]["offset"] == tail_offset

    await gw._handle_stream_sink_finalize(owner_ws, {
        "cmd": "stream_sink_finalize", "req_id": "o4", "transfer_id": tid,
    })
    assert owner_ws.sent[-1] == {
        "type": "stream_sink_finalized", "req_id": "o4",
        "transfer_id": tid, "filename": "sparse-2tib.zip",
    }
    saved = tmp_path / "downloads" / "sparse-2tib.zip"
    assert saved.stat().st_size == DIRECT_STREAM_MAX_BYTES
    saved.unlink()


@pytest.mark.asyncio
async def test_socket_disconnect_aborts_open_sink_and_deletes_part_file(tmp_path):
    gw = _make_gateway(tmp_path)
    owner_ws = DummySocket()
    gw._client_webids[owner_ws] = pub_key_to_did(gw.agent.identity_pub_bytes)
    gw._session_meta[owner_ws] = {"ip_addr": "127.0.0.1"}
    gw._proven_sockets.add(owner_ws)

    tid = "abababab-1111-4222-8333-cdcdcdcdcdcd"
    await gw._handle_stream_sink_open(owner_ws, {
        "cmd": "stream_sink_open", "req_id": "r1", "transfer_id": tid,
        "filename": "partial.zip", "expected_size": 1024,
    })
    part_files = list((tmp_path / "downloads").glob("*.part"))
    assert len(part_files) == 1

    gw._cleanup_stream_sinks(owner_ws)
    assert list((tmp_path / "downloads").glob("*.part")) == []


@pytest.mark.asyncio
async def test_owner_stream_source_reads_sparse_2tib_file_and_blocks_executables_and_guests(tmp_path):
    gw = _make_gateway(tmp_path)
    owner_ws = DummySocket()
    guest_ws = DummySocket()

    gw._client_webids[owner_ws] = pub_key_to_did(gw.agent.identity_pub_bytes)
    gw._session_meta[owner_ws] = {"ip_addr": "127.0.0.1"}
    gw._proven_sockets.add(owner_ws)

    gw._client_webids[guest_ws] = "did:key:z6MkGuestNotOwner1111111111111111111111111111111"
    gw._session_meta[guest_ws] = {"ip_addr": "203.0.113.9", "proxied": True}

    up_dir = tmp_path / "uploads"
    up_dir.mkdir(parents=True, exist_ok=True)
    sparse_src = up_dir / "huge-2tib.zip"
    head = b"PK\x03\x04START"
    tail = b"FINISH2T"
    with open(sparse_src, "wb") as fh:
        fh.write(head)
        fh.seek(DIRECT_STREAM_MAX_BYTES - len(tail))
        fh.write(tail)

    sid = "11111111-2222-4333-8444-555555555555"

    # Guest cannot open stream source.
    await gw._handle_stream_source_open(guest_ws, {
        "cmd": "stream_source_open", "req_id": "sg1", "source_id": sid, "filename": "huge-2tib.zip",
    })
    assert guest_ws.sent[-1]["code"] == "E_AUTH"

    # Blocked executable in uploads is refused.
    bad_exe = up_dir / "bad.bin"
    bad_exe.write_bytes(b"\x7fELF\x02\x01\x01\x00payload")
    await gw._handle_stream_source_open(owner_ws, {
        "cmd": "stream_source_open", "req_id": "sb1",
        "source_id": "22222222-3333-4444-8555-666666666666",
        "filename": "bad.bin",
    })
    assert owner_ws.sent[-1]["code"] == "E_INVALID"

    # Owner opens sparse 2 TiB source and reads head and 2 TiB tail without buffering file.
    await gw._handle_stream_source_open(owner_ws, {
        "cmd": "stream_source_open", "req_id": "so1", "source_id": sid, "filename": "huge-2tib.zip",
    })
    assert owner_ws.sent[-1] == {
        "type": "stream_source_opened", "req_id": "so1", "source_id": sid,
        "filename": "huge-2tib.zip", "size": DIRECT_STREAM_MAX_BYTES,
    }

    await gw._handle_stream_source_read(owner_ws, {
        "cmd": "stream_source_read", "req_id": "sr1", "source_id": sid,
        "offset": 0, "length": len(head),
    })
    assert base64.b64decode(owner_ws.sent[-1]["data_b64"]) == head

    tail_offset = DIRECT_STREAM_MAX_BYTES - len(tail)
    await gw._handle_stream_source_read(owner_ws, {
        "cmd": "stream_source_read", "req_id": "sr2", "source_id": sid,
        "offset": tail_offset, "length": len(tail),
    })
    assert owner_ws.sent[-1]["offset"] == tail_offset
    assert base64.b64decode(owner_ws.sent[-1]["data_b64"]) == tail

    # Close source and ensure sparse file cleanup leaves tmp_path clean.
    await gw._handle_stream_source_close(owner_ws, {
        "cmd": "stream_source_close", "req_id": "sc1", "source_id": sid,
    })
    assert owner_ws.sent[-1] == {
        "type": "stream_source_closed", "req_id": "sc1", "source_id": sid,
    }
    sparse_src.unlink()
