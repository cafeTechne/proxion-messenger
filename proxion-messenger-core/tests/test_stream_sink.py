from __future__ import annotations

import pytest

from proxion_messenger_core.stream_sink import (
    DIRECT_STREAM_MAX_BYTES,
    NativeStreamSink,
    NativeStreamSource,
    compute_merkle_root,
    hash_stream_block,
)


def test_stream_sink_writes_verifies_and_atomically_finalizes(tmp_path):
    block0 = b"A" * 4096
    block1 = b"B" * 1024
    d0 = hash_stream_block(block0)
    d1 = hash_stream_block(block1)
    root = compute_merkle_root([d0, d1])
    assert len(root) == 64

    sink = NativeStreamSink(tmp_path, "archive.zip", "11111111-2222-4333-8444-555555555555", 5120)
    assert not sink.target_path.exists()
    assert sink.part_path.exists()

    sink.write(0, block0, expected_block_digest=d0)
    sink.write(4096, block1, expected_block_digest=d1)
    final_path = sink.finalize()

    assert final_path == tmp_path / "archive.zip"
    assert not sink.part_path.exists()
    assert final_path.read_bytes() == block0 + block1

    source = NativeStreamSource(tmp_path, "archive.zip")
    assert source.size == 5120
    assert source.read_slice(4090, 10) == b"A" * 6 + b"B" * 4


def test_sparse_2tib_boundary_64bit_offsets_without_overflow(tmp_path):
    # Exercise exact 2 TiB (2 * 1024**4) 64-bit file offsets using OS sparse seeks
    # so the test takes milliseconds and near-zero disk blocks.
    tail = b"Z" * 4096
    last_offset = DIRECT_STREAM_MAX_BYTES - len(tail)
    sink = NativeStreamSink(
        tmp_path,
        "huge-backup.zip",
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        DIRECT_STREAM_MAX_BYTES,
    )
    sink.write(0, b"PK\x03\x04header")
    sink.write(last_offset, tail, expected_block_digest=hash_stream_block(tail))
    final = sink.finalize()
    assert final.stat().st_size == DIRECT_STREAM_MAX_BYTES

    src = NativeStreamSource(tmp_path, "huge-backup.zip")
    assert src.size == DIRECT_STREAM_MAX_BYTES
    assert src.read_slice(last_offset, len(tail)) == tail
    final.unlink()


def test_rejects_blocked_magic_tampered_digest_and_traversal(tmp_path):
    with pytest.raises(ValueError):
        NativeStreamSink(tmp_path, "../escape.zip", "11111111-2222-4333-8444-555555555555", 10)
    with pytest.raises(ValueError):
        NativeStreamSink(tmp_path, "sub/escape.zip", "11111111-2222-4333-8444-555555555555", 10)
    with pytest.raises(ValueError):
        NativeStreamSink(tmp_path, "too-big.zip", "11111111-2222-4333-8444-555555555555", DIRECT_STREAM_MAX_BYTES + 1)

    # Executable ELF magic at offset 0 aborts and cleans up .part file.
    elf_sink = NativeStreamSink(tmp_path, "bad.bin", "22222222-2222-4333-8444-555555555555", 16)
    part_path = elf_sink.part_path
    with pytest.raises(PermissionError):
        elf_sink.write(0, b"\x7fELF" + b"\x00" * 12)
    assert not part_path.exists()

    # Tampered block digest aborts and cleans up .part file.
    tampered = NativeStreamSink(tmp_path, "tamper.zip", "33333333-2222-4333-8444-555555555555", 8)
    with pytest.raises(ValueError):
        tampered.write(0, b"12345678", expected_block_digest="0" * 64)
    assert not tampered.part_path.exists()

    # Symlink escape rejected.
    outside = tmp_path.parent / "outside_target_test"
    link = tmp_path / "link.zip"
    link.symlink_to(outside)
    try:
        with pytest.raises(PermissionError):
            NativeStreamSink(tmp_path, "link.zip", "44444444-2222-4333-8444-555555555555", 8)
    finally:
        link.unlink(missing_ok=True)
