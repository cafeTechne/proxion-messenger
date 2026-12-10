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


def _finish(tmp_path, name, transfer_id, data):
    sink = NativeStreamSink(tmp_path, name, transfer_id, len(data))
    sink.write(0, data)
    return sink.finalize()


def test_finalize_never_replaces_an_existing_file(tmp_path):
    first = _finish(tmp_path, "report.pdf", "51111111-2222-4333-8444-555555555555", b"first")
    second = _finish(tmp_path, "report.pdf", "52222222-2222-4333-8444-555555555555", b"second")
    third = _finish(tmp_path, "report.pdf", "53333333-2222-4333-8444-555555555555", b"third")
    assert [p.name for p in (first, second, third)] == ["report.pdf", "report (1).pdf", "report (2).pdf"]
    assert first.read_bytes() == b"first"
    assert second.read_bytes() == b"second"
    assert third.read_bytes() == b"third"
    assert not list(tmp_path.glob("*.part")) and not list(tmp_path.glob(".*.part"))


def test_finalize_skips_a_file_created_while_downloading(tmp_path):
    sink = NativeStreamSink(tmp_path, "notes", "54444444-2222-4333-8444-555555555555", 3)
    sink.write(0, b"new")
    (tmp_path / "notes").write_bytes(b"mine")  # the user saved their own file meanwhile
    final = sink.finalize()
    assert final.name == "notes (1)"
    assert (tmp_path / "notes").read_bytes() == b"mine"
    assert final.read_bytes() == b"new"


def test_finalize_does_not_follow_a_symlink_planted_at_the_target(tmp_path):
    outside = tmp_path.parent / "planted_outside_target"
    outside.write_bytes(b"keep")
    sink = NativeStreamSink(tmp_path, "data.bin", "55555555-2222-4333-8444-555555555555", 4)
    sink.write(0, b"evil")
    (tmp_path / "data.bin").symlink_to(outside)
    try:
        final = sink.finalize()
        assert final.name == "data (1).bin"
        assert outside.read_bytes() == b"keep"
    finally:
        outside.unlink(missing_ok=True)


def test_numbered_names_stay_within_the_name_limit(tmp_path):
    from proxion_messenger_core.stream_sink import _numbered

    long_name = tmp_path / ("x" * 251 + ".bin")
    assert len(_numbered(long_name, 12).name.encode()) <= 255
    assert _numbered(long_name, 12).name.endswith(" (12).bin")


def test_sweep_removes_only_old_unheld_part_files(tmp_path):
    import os

    from proxion_messenger_core.stream_sink import sweep_stale_parts

    now = 10_000_000.0
    old = tmp_path / ".a.zip.61111111-2222-4333-8444-555555555555.part"
    fresh = tmp_path / ".b.zip.62222222-2222-4333-8444-555555555555.part"
    held = tmp_path / ".c.zip.63333333-2222-4333-8444-555555555555.part"
    finished = tmp_path / "old-download.zip"
    lookalike = tmp_path / "notes.part"
    for path in (old, fresh, held, finished, lookalike):
        path.write_bytes(b"x")
    for path in (old, held, finished, lookalike):
        os.utime(path, (now - 30 * 86400, now - 30 * 86400))
    os.utime(fresh, (now - 86400, now - 86400))
    target = tmp_path.parent / "sweep_symlink_target"
    target.write_bytes(b"x")
    link = tmp_path / ".d.zip.64444444-2222-4333-8444-555555555555.part"
    link.symlink_to(target)
    try:
        assert sweep_stale_parts(tmp_path, 14 * 86400, in_use={held}, now=now) == 1
        assert not old.exists()
        assert fresh.exists() and held.exists() and finished.exists() and lookalike.exists()
        assert link.is_symlink() and target.exists()
    finally:
        link.unlink(missing_ok=True)
        target.unlink(missing_ok=True)
