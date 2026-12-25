"""Chunked AES-256-GCM part files for partial downloads under a vault DEK.

A partial download (``downloads/.<name>.<transfer>.part``) can be large and is
written, resumed and read back in slices, so it cannot be one sealed blob.
This format seals it in 64 KiB chunks::

    header  = "PXP1" | file_id (16 random bytes) | expected_size (u64 BE)
              | check (16 bytes)
    chunk i = nonce (12) | AES-256-GCM(chunk plaintext) (len + 16)

Chunk ``i`` starts at ``HEADER_LEN + i * RECORD_LEN``; only the last chunk
may be shorter than 64 KiB. The file key is HKDF-SHA-384 of
``subkey(dek, "file:part")`` with ``file_id`` as salt and ``expected_size``
in the info, so every part file has its own key. ``check`` is an HMAC of the
header under a sibling key: a wrong DEK or an edited header fails before any
chunk is trusted or discarded.

Each chunk's associated data binds ``file_id``, the chunk index and a final
flag (set on the chunk that ends at ``expected_size``), so chunks cannot be
reordered, moved between files, or a file truncated at a chunk boundary and
passed off as complete. The nonce is a 4-byte random prefix chosen each time
the file is opened plus a 64-bit counter. It is stored with the chunk because
the last chunk is re-encrypted as it grows, and a fixed per-index nonce would
then repeat under the same key.

Writes must not leave gaps (each write starts at or before the current end),
which matches how the direct-file receiver writes verified blocks in order.
A torn last chunk (crash mid-write) is dropped on open and the client resumes
from the shorter size; any other chunk that fails to open raises.
"""
from __future__ import annotations

import hmac
import os
import secrets
from hashlib import sha256
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from . import gateway_vault as gv

MAGIC = b"PXP1"
CHUNK = 64 * 1024
NONCE_LEN = 12
TAG_LEN = 16
FILE_ID_LEN = 16
CHECK_LEN = 16
HEADER_LEN = len(MAGIC) + FILE_ID_LEN + 8 + CHECK_LEN
RECORD_LEN = NONCE_LEN + CHUNK + TAG_LEN
PART_LABEL = "file:part"


class SealedPartError(Exception):
    """The part file cannot be opened (wrong key or tampering)."""


def _keys(dek, file_id: bytes, expected_size: int) -> tuple[bytes, bytes]:
    base = gv.subkey(dek, PART_LABEL)
    try:
        size8 = expected_size.to_bytes(8, "big")
        enc = HKDF(algorithm=hashes.SHA384(), length=32, salt=file_id,
                   info=b"proxion-part-v1:" + size8).derive(bytes(base))
        chk = HKDF(algorithm=hashes.SHA384(), length=32, salt=file_id,
                   info=b"proxion-part-check-v1:" + size8).derive(bytes(base))
    finally:
        gv.zeroize(base)
    return enc, chk


def _check(chk_key: bytes, head: bytes) -> bytes:
    return hmac.new(chk_key, head, sha256).digest()[:CHECK_LEN]


def is_sealed_part(path: str | os.PathLike) -> bool:
    try:
        with open(path, "rb") as fh:
            return fh.read(len(MAGIC)) == MAGIC
    except OSError:
        return False


class SealedPartFile:
    """Random-access plaintext view over a sealed part file (gap-free writes)."""

    def __init__(self, path: str | os.PathLike, dek, expected_size: int):
        self._path = Path(path)
        self.expected_size = expected_size
        self._prefix = secrets.token_bytes(4)
        self._counter = 0
        fh = None
        if self._path.exists():
            fh = open(self._path, "r+b")
            head = fh.read(HEADER_LEN)
            if len(head) < HEADER_LEN or head[:4] != MAGIC:
                # A plaintext or torn leftover from before sealing: start over.
                fh.close()
                fh = None
            else:
                file_id = head[4:4 + FILE_ID_LEN]
                stored_size = int.from_bytes(head[20:28], "big")
                enc, chk = _keys(dek, file_id, stored_size)
                if not hmac.compare_digest(_check(chk, head[:28]), head[28:HEADER_LEN]):
                    fh.close()
                    raise SealedPartError("partial download cannot be opened")
                if stored_size != expected_size:
                    fh.close()
                    fh = None  # a different transfer under the same name: restart
                else:
                    self._file_id, self._key = file_id, AESGCM(enc)
        if fh is None:
            fh = open(self._path, "w+b")
            self._file_id = secrets.token_bytes(FILE_ID_LEN)
            enc, chk = _keys(dek, self._file_id, expected_size)
            self._key = AESGCM(enc)
            head = MAGIC + self._file_id + expected_size.to_bytes(8, "big")
            fh.write(head + _check(chk, head))
            fh.flush()
        self._fh = fh
        self._size = self._recover()

    # ── layout ──────────────────────────────────────────────────────────

    def _final(self, index: int) -> bool:
        return (index + 1) * CHUNK >= self.expected_size

    def _aad(self, index: int) -> bytes:
        return self._file_id + index.to_bytes(8, "big") + (b"\x01" if self._final(index) else b"\x00")

    def _record_off(self, index: int) -> int:
        return HEADER_LEN + index * RECORD_LEN

    def _recover(self) -> int:
        """Plaintext size. A torn last chunk (crash mid-write) is cut off; any
        other chunk that fails to open is tampering and raises, untouched."""
        file_len = os.fstat(self._fh.fileno()).st_size
        count = -(-max(file_len - HEADER_LEN, 0) // RECORD_LEN)
        if not count:
            if file_len != HEADER_LEN:
                self._fh.truncate(HEADER_LEN)
            return 0
        last = count - 1
        try:
            plain = self._read_chunk(last)
        except SealedPartError:
            plain = None
        if plain is None:
            prev = b""
            if last:
                prev = self._read_chunk(last - 1)  # raises: more than a torn tail
                if len(prev) != CHUNK:
                    raise SealedPartError("partial download cannot be opened")
            self._fh.truncate(self._record_off(last))
            return last * CHUNK
        end = self._record_off(last) + NONCE_LEN + len(plain) + TAG_LEN
        if file_len != end:
            self._fh.truncate(end)
        return last * CHUNK + len(plain)

    def _read_chunk(self, index: int) -> bytes:
        off = self._record_off(index)
        self._fh.seek(off)
        rec = self._fh.read(RECORD_LEN)
        if len(rec) <= NONCE_LEN + TAG_LEN:
            raise SealedPartError("partial download cannot be opened")
        try:
            return self._key.decrypt(rec[:NONCE_LEN], rec[NONCE_LEN:], self._aad(index))
        except InvalidTag:
            raise SealedPartError("partial download cannot be opened") from None

    def _write_chunk(self, index: int, plain: bytes) -> None:
        nonce = self._prefix + self._counter.to_bytes(8, "big")
        self._counter += 1
        ct = self._key.encrypt(nonce, plain, self._aad(index))
        self._fh.seek(self._record_off(index))
        self._fh.write(nonce + ct)

    # ── public API ──────────────────────────────────────────────────────

    def size(self) -> int:
        return self._size

    def write(self, offset: int, data: bytes) -> int:
        if offset > self._size:
            raise ValueError("Sealed part files are written without gaps")
        if offset + len(data) > self.expected_size:
            raise ValueError("Write exceeds expected file size")
        pos = 0
        while pos < len(data):
            abs_off = offset + pos
            index, within = divmod(abs_off, CHUNK)
            take = min(CHUNK - within, len(data) - pos)
            chunk_start = index * CHUNK
            existing = b""
            if chunk_start < self._size:
                existing = self._read_chunk(index)
            merged = bytearray(existing)
            if len(merged) < within + take:
                merged.extend(b"\x00" * (within + take - len(merged)))
            merged[within:within + take] = data[pos:pos + take]
            self._write_chunk(index, bytes(merged))
            self._size = max(self._size, chunk_start + len(merged))
            pos += take
        self._fh.flush()
        return len(data)

    def read(self, offset: int, length: int) -> bytes:
        end = min(offset + length, self._size)
        out = bytearray()
        pos = offset
        while pos < end:
            index, within = divmod(pos, CHUNK)
            plain = self._read_chunk(index)
            piece = plain[within:within + (end - pos)]
            if not piece:
                break
            out += piece
            pos += len(piece)
        return bytes(out)

    def flush_sync(self) -> None:
        self._fh.flush()
        os.fsync(self._fh.fileno())

    def close(self) -> None:
        if not self._fh.closed:
            self._fh.close()

    @property
    def closed(self) -> bool:
        return self._fh.closed

    def decrypt_to(self, dest: str | os.PathLike) -> None:
        """Write the whole plaintext to ``dest`` (new file, 0600), fsynced."""
        if self._size != self.expected_size:
            raise ValueError(f"Incomplete stream file: {self._size} != {self.expected_size}")
        fd = os.open(str(dest), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
        try:
            with os.fdopen(fd, "wb") as out:
                count = (self._size + CHUNK - 1) // CHUNK
                for index in range(count):
                    plain = self._read_chunk(index)
                    if not self._final(index) and len(plain) != CHUNK:
                        raise SealedPartError("partial download cannot be opened")
                    out.write(plain)
                out.flush()
                os.fsync(out.fileno())
        except BaseException:
            try:
                os.unlink(dest)
            except OSError:
                pass
            raise
