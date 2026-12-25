"""64-bit disk-backed streaming sink and source for files up to 2 TiB.

Designed for Tauri/desktop and local-gateway direct-file transfers so large
files stream directly between WebRTC data channels and the OS filesystem
without buffering in RAM, base64 JSON frames, or SQLite blobs.
"""

from __future__ import annotations

import hashlib
import os
import re
import stat
import time
from pathlib import Path

DIRECT_STREAM_MAX_BYTES: int = 2 * 1024 * 1024 * 1024 * 1024  # 2 TiB
DIRECT_STREAM_MAX_SLICE_BYTES: int = 4 * 1024 * 1024  # 4 MiB max block

BLOCKED_MAGIC: tuple[bytes, ...] = (
    b"\x4d\x5a",        # MZ (Windows PE/DOS)
    b"\x7fELF",         # ELF (Linux)
    b"\xce\xfa\xed\xfe",  # Mach-O 32-bit
    b"\xcf\xfa\xed\xfe",  # Mach-O 64-bit
    b"\xca\xfe\xba\xbe",  # Mach-O universal
    b"#!",              # shebang script
)

_LEAF_DOMAIN = b"\x00"
_NODE_DOMAIN = b"\x01"
_TRANSFER_ID_RE = re.compile(r"^[a-f0-9-]{8,64}$")
_HEX64_RE = re.compile(r"^[a-f0-9]{64}$")


def is_blocked_magic(head: bytes) -> bool:
    """Return True if leading bytes match an executable binary or shebang."""
    return any(head[: len(sig)] == sig for sig in BLOCKED_MAGIC)


def hash_stream_block(data: bytes) -> str:
    """Domain-separated leaf SHA-256 matching web/direct-file-stream.js."""
    h = hashlib.sha256()
    h.update(_LEAF_DOMAIN)
    h.update(data)
    return h.hexdigest()


def sanitize_stream_filename(name: str) -> str:
    """Validate a plain single-component filename without traversal or control chars."""
    if not isinstance(name, str) or not name or len(name.encode("utf-8")) > 255:
        raise ValueError("Invalid stream filename")
    if "/" in name or "\\" in name or name in {".", ".."} or any(ord(c) < 32 for c in name):
        raise ValueError("Path separators and control characters are forbidden")
    return name


def _resolve_contained(allowed_dir: str | Path, filename: str) -> tuple[Path, Path]:
    base_raw = Path(allowed_dir)
    if base_raw.is_symlink():
        raise PermissionError("Allowed stream directory must not be a symlink")
    base = base_raw.resolve(strict=True)
    if not base.is_dir():
        raise NotADirectoryError("Allowed stream directory does not exist")
    clean = sanitize_stream_filename(filename)
    candidate = base / clean
    if candidate.is_symlink():
        raise PermissionError("Target file must not be a symlink")
    if candidate.parent != base:
        raise PermissionError("Target escapes allowed stream directory")
    return base, candidate


_MAX_NAME_ATTEMPTS = 1000


def _numbered(target: Path, n: int) -> Path:
    """`name (n).ext`, kept within the 255-byte name limit."""
    suffix = "".join(target.suffixes[-1:])
    stem = target.name[: len(target.name) - len(suffix)] if suffix else target.name
    tag = f" ({n})"
    while len((stem + tag + suffix).encode("utf-8")) > 255 and stem:
        stem = stem[:-1]
    return target.with_name(stem + tag + suffix)


def _claim_free_name(part: Path, target: Path) -> Path:
    """Move `part` to `target`, or `target (n)` if taken, never replacing a file.

    A hard link fails if the name exists, so the check and the move are one
    step. Filesystems without hard links reserve the name with O_EXCL first.
    """
    for n in range(_MAX_NAME_ATTEMPTS):
        candidate = target if n == 0 else _numbered(target, n)
        try:
            os.link(part, candidate)
        except FileExistsError:
            continue
        except OSError:
            try:
                fd = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            except FileExistsError:
                continue
            os.close(fd)
            os.replace(part, candidate)
            return candidate
        part.unlink()
        return candidate
    raise FileExistsError("No free file name for the finished download")


def _fsync_dir(path: Path) -> None:
    """Persist a rename in `path` (POSIX); a no-op where directories cannot be opened."""
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


_PART_NAME_RE = re.compile(r"^\..+\.[a-f0-9-]{8,64}\.(part|dec)$")


def sweep_stale_parts(
    directory: str | Path,
    max_age_seconds: float,
    *,
    in_use: frozenset[Path] | set[Path] = frozenset(),
    now: float | None = None,
) -> int:
    """Delete abandoned `.part` downloads older than `max_age_seconds`.

    Only regular files named like a sink's part file are touched; symlinks,
    other files and parts still held by an open sink are left alone. Returns
    the number removed.
    """
    base = Path(directory)
    if base.is_symlink() or not base.is_dir():
        return 0
    cutoff = (time.time() if now is None else now) - max_age_seconds
    held = {Path(p).resolve() for p in in_use}
    removed = 0
    for entry in base.iterdir():
        if not _PART_NAME_RE.match(entry.name):
            continue
        try:
            info = entry.lstat()
        except OSError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_mtime >= cutoff:
            continue
        if entry.resolve() in held:
            continue
        try:
            entry.unlink()
            removed += 1
        except OSError:
            pass
    return removed


class NativeStreamSink:
    """64-bit random-access temporary `.part` file writer with atomic finalize."""

    def __init__(
        self,
        allowed_dir: str | Path,
        filename: str,
        transfer_id: str,
        expected_size: int,
        dek: bytes | bytearray | None = None,
    ) -> None:
        """With ``dek`` (a gateway vault key) the part file is sealed in
        64 KiB AES-256-GCM chunks (:mod:`sealed_part`); the finished file is
        plaintext, as the user asked for the download."""
        if not isinstance(transfer_id, str) or not _TRANSFER_ID_RE.match(transfer_id):
            raise ValueError("Invalid transfer_id")
        if not isinstance(expected_size, int) or isinstance(expected_size, bool):
            raise ValueError("Invalid expected_size")
        if expected_size < 0 or expected_size > DIRECT_STREAM_MAX_BYTES:
            raise ValueError("expected_size out of 0..2 TiB bounds")

        self._base, self._target = _resolve_contained(allowed_dir, filename)
        self._part = self._base / f".{self._target.name}.{transfer_id}.part"
        if self._part.is_symlink():
            raise PermissionError("Temporary part file must not be a symlink")

        self.expected_size = expected_size
        self._closed = False
        self._aborted = False
        self._sealed = None
        if dek is not None:
            from .sealed_part import SealedPartFile
            self._sealed = SealedPartFile(self._part, dek, expected_size)
            self._fh = self._sealed
            return
        mode = "r+b" if self._part.exists() else "w+b"
        self._fh = open(self._part, mode)

    @property
    def target_path(self) -> Path:
        return self._target

    @property
    def part_path(self) -> Path:
        return self._part

    def write(
        self,
        offset: int,
        data: bytes,
        expected_block_digest: str | None = None,
    ) -> int:
        if self._closed or self._aborted:
            raise RuntimeError("Stream sink is closed")
        if not isinstance(offset, int) or offset < 0:
            raise ValueError("Invalid 64-bit offset")
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("data must be bytes-like")
        raw = bytes(data)
        if len(raw) == 0 or len(raw) > DIRECT_STREAM_MAX_SLICE_BYTES:
            raise ValueError("Slice length out of bounds")
        if offset + len(raw) > self.expected_size:
            raise ValueError("Write exceeds expected file size")
        if offset == 0 and is_blocked_magic(raw):
            self.abort()
            raise PermissionError("Blocked executable file signature")
        if expected_block_digest is not None:
            if not _HEX64_RE.match(expected_block_digest) or hash_stream_block(raw) != expected_block_digest:
                self.abort()
                raise ValueError("Block SHA-256 digest mismatch")

        if self._sealed is not None:
            return self._sealed.write(offset, raw)
        self._fh.seek(offset)
        written = self._fh.write(raw)
        # Hand verified bytes to the OS so a page reload can resume from them.
        self._fh.flush()
        return written

    def size(self) -> int:
        """Current length of the part file."""
        if self._closed or self._aborted:
            raise RuntimeError("Stream sink is closed")
        if self._sealed is not None:
            return self._sealed.size()
        self._fh.flush()
        return os.fstat(self._fh.fileno()).st_size

    def read(self, offset: int, length: int) -> bytes:
        """Read back stored bytes so a resume can verify its prefix."""
        if self._closed or self._aborted:
            raise RuntimeError("Stream sink is closed")
        if not isinstance(offset, int) or not isinstance(length, int) or offset < 0 or length < 0:
            raise ValueError("Invalid read range")
        if length > DIRECT_STREAM_MAX_SLICE_BYTES:
            raise ValueError("Read length out of bounds")
        if self._sealed is not None:
            return self._sealed.read(offset, length)
        self._fh.flush()
        self._fh.seek(offset)
        return self._fh.read(length)

    def suspend(self) -> None:
        """Close the sink but keep the part file for a later resume."""
        if self._closed or self._aborted:
            return
        self._closed = True
        try:
            if self._sealed is not None:
                self._sealed.flush_sync()
            else:
                self._fh.flush()
                os.fsync(self._fh.fileno())
        finally:
            self._fh.close()

    def _finalize_sealed(self) -> Path:
        sealed = self._sealed
        if sealed.size() != self.expected_size:
            raise ValueError(f"Incomplete stream file: {sealed.size()} != {self.expected_size}")
        # Decrypted next to the part file, then moved to its name like a
        # plaintext part; a crash leaves a .dec file the sweep removes.
        dec = self._part.with_name(self._part.name[:-len(".part")] + ".dec")
        try:
            if dec.exists() or dec.is_symlink():
                dec.unlink()
            sealed.decrypt_to(dec)
        finally:
            sealed.close()
            self._closed = True
        try:
            self._target = _claim_free_name(dec, self._target)
        except BaseException:
            try:
                dec.unlink()
            except OSError:
                pass
            raise
        self._unlink_part()
        _fsync_dir(self._base)
        return self._target

    def finalize(self) -> Path:
        if self._closed or self._aborted:
            raise RuntimeError("Stream sink cannot be finalized")
        if self._sealed is not None:
            return self._finalize_sealed()
        self._fh.flush()
        if self.expected_size == 0:
            self._fh.truncate(0)
        else:
            actual_end = os.fstat(self._fh.fileno()).st_size
            if actual_end != self.expected_size:
                raise ValueError(f"Incomplete stream file: {actual_end} != {self.expected_size}")
        os.fsync(self._fh.fileno())
        self._fh.close()
        self._closed = True
        if self._part.is_symlink():
            self._unlink_part()
            raise PermissionError("Refusing to finalize a symlinked part file")
        self._target = _claim_free_name(self._part, self._target)
        _fsync_dir(self._base)
        return self._target

    def abort(self) -> None:
        if self._aborted:
            return
        self._aborted = True
        try:
            if not self._fh.closed:
                self._fh.close()
        finally:
            self._unlink_part()

    def _unlink_part(self) -> None:
        try:
            if self._part.exists() or self._part.is_symlink():
                self._part.unlink()
        except OSError:
            pass


class NativeStreamSource:
    """Zero-copy 64-bit random-access reader for approved local files up to 2 TiB."""

    def __init__(self, allowed_dir: str | Path, filename: str) -> None:
        _, target = _resolve_contained(allowed_dir, filename)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(target, flags)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise PermissionError("Stream source must be a regular file")
            size = st.st_size
            if size > DIRECT_STREAM_MAX_BYTES:
                raise ValueError("Source file exceeds 2 TiB limit")
            self._fh = os.fdopen(fd, "rb")
        except Exception:
            os.close(fd)
            raise

        self._target = target
        self.size = size
        self._closed = False
        if size > 0:
            try:
                head = self._fh.read(8)
                if is_blocked_magic(head):
                    raise PermissionError("Blocked executable file signature")
            except Exception:
                self.close()
                raise

    @property
    def target_path(self) -> Path:
        return self._target

    def read_slice(self, offset: int, length: int) -> bytes:
        if self._closed:
            raise RuntimeError("Stream source is closed")
        if type(offset) is not int or type(length) is not int:
            raise ValueError("Invalid offset or length")
        if offset < 0 or length < 0 or length > DIRECT_STREAM_MAX_SLICE_BYTES or offset + length > self.size:
            raise ValueError("Slice out of bounds")
        if length == 0:
            return b""
        if hasattr(os, "pread"):
            data = os.pread(self._fh.fileno(), length, offset)
        else:
            self._fh.seek(offset)
            data = self._fh.read(length)
        if len(data) != length:
            raise IOError("Short read from stream source")
        return data

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if not self._fh.closed:
            self._fh.close()

    def __enter__(self) -> NativeStreamSource:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()
