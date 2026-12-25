"""Moved data dir bundles (``<name>.proxion-move``) for a one-time transfer.

A bundle carries an unlocked data dir to a new machine. It opens only with
the transfer KEK (:func:`gateway_vault.transfer_kek` over the hmac-secret
output of a resident credential made on a security key for this one move),
so after the new machine deletes that credential, no copy of the bundle can
be opened again.

Layout::

    prefix  = "PXMV" | version (1 byte, 1) | header_len (u32 BE) | header
    records = AES-256-GCM(chunk 0) | AES-256-GCM(chunk 1) | ...

``header`` is canonical JSON (sorted keys, no spaces, ASCII) with exactly
these fields, byte strings in unpadded base64url::

    {"aaguid", "bundle_id" (16 B), "created", "cred" (credential id),
     "expires", "rp_id", "salt" (32 B, the hmac-secret salt), "v": 1,
     "vault_id" (16 B)}

The whole prefix is associated data of every chunk, so no header byte can be
changed. The body is a stream of 64 KiB plaintext chunks (only the last may
be shorter) under ``HKDF-SHA-384(transfer KEK, salt = bundle_id,
info = "proxion-move-stream-v1")``. Chunk ``i`` uses the nonce
``0^4 || i (u64 BE)``, which is safe because the key is new for every bundle
(the bundle id is random and salts both the KEK and the stream key) and a
bundle is written once. Its associated data is ``"proxion-move-chunk-v1" |
i (u64 BE) | final (1 byte) | prefix``: chunks cannot be reordered, and the
stream cannot be cut at a chunk boundary or extended, because the reader
decrypts the last record of the file, and only that one, as final.

The plaintext stream is::

    u32 BE length | bundle vault       (one transfer slot, nothing else)
    u32 BE length | manifest | HMAC-SHA-384 (48 bytes)
    the files, in manifest order, back to back

The bundle vault wraps the DEK under the transfer KEK
(:func:`gateway_vault.transfer_vault_bytes`); no ``device2`` or passphrase
slot ever goes into a bundle. The manifest is canonical JSON
``{"bundle_id", "files": [{"path", "sha384", "size"}], "v": 1, "vault_id"}``
with relative POSIX paths, and is MAC'd under ``subkey(dek,
"transfer-manifest")`` with a domain prefix, so only a holder of the DEK can
have written it.

What goes in: ``proxion.db`` (the caller checkpoints the WAL first; a WAL or
rollback journal with data in it refuses the export) and every ``PXS1``
sealed file under the data dir, except under ``tls/`` (a new machine makes
its own certificate), ``uploads/``, ``spool/`` and ``spool.tampered/``
(locked-period deliveries are sealed to a spool key that the import replaces;
a spool with items in it refuses the export), ``downloads/`` (finished
downloads and partial ones: the user's default is to leave them behind, and
a partial download cannot resume from a new device) and ``logs/``. The
sealed log is left out by default: it is operational history of the old
machine (peers, times, errors) that the new one does not need to run, and
leaving it behind is less to expose. ``gateway-vault.json``, the spool key
files, temporary files and unfinished conversion or rotation state never go
in (an unfinished one refuses the export). Symlinks are never followed nor
included. Files that are neither the database nor sealed are skipped and
reported.

:func:`open_bundle` checks the expiry first, from the importing machine's
clock. That is only a convenience bound: the real gate is the security key
and its PIN, and the credential is deleted after the import. It then writes
the files to a staging dir (dirs 0700, files 0600, every path checked with
``vault_migrate._safe_rel`` and created exclusively, so nothing outside the
staging dir is touched) plus the bundle vault as ``gateway-vault.json``, and
returns the DEK. The caller re-encrypts the staged dir under a fresh DEK with
:func:`vault_rekey.rotate_data_key` before using it. Any failure removes what
was written.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import stat
import struct
import time
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import BinaryIO, Iterator, Optional

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from . import fsperm
from . import gateway_vault as gv
from . import vault_migrate as vm
from . import vault_rekey as vr
from .data_seal import is_sealed_file

MAGIC = b"PXMV"
VERSION = 1
SUFFIX = ".proxion-move"
CHUNK = 64 * 1024
TAG_LEN = 16
RECORD_LEN = CHUNK + TAG_LEN
NONCE_PREFIX = b"\x00" * 4
STREAM_INFO = b"proxion-move-stream-v1"
CHUNK_DOMAIN = b"proxion-move-chunk-v1"
MANIFEST_SUBKEY = "transfer-manifest"
MANIFEST_DOMAIN = b"proxion-move-manifest-v1\x00"
MANIFEST_MAC_LEN = 48
LIFETIME = 7 * 24 * 3600          # user decision: a week, for a long trip
SALT_LEN = 32
AAGUID_LEN = 16
MAX_HEADER_LEN = 8 * 1024
MAX_MANIFEST_LEN = 8 * 1024 * 1024
MAX_FILES = 200_000
MAX_RP_ID_LEN = 255

_PREFIX_LEN = len(MAGIC) + 1 + 4
_HEADER_KEYS = {"aaguid", "bundle_id", "created", "cred", "expires", "rp_id", "salt", "v", "vault_id"}
_RP_RE = re.compile(r"\A[\x21-\x7e]+\Z")
_HEX96_RE = re.compile(r"\A[0-9a-f]{96}\Z")
_COPY = 1024 * 1024

# Top-level entries that never go into a bundle (see the module docstring).
EXCLUDED_DIRS = frozenset({"tls", "uploads", "spool", "spool.tampered", "downloads", "logs"})
EXCLUDED_FILES = frozenset({
    gv.VAULT_FILE, "spool.key", "spool.key.next", *vm.DB_SIDECARS,
    vm.JOURNAL_FILE, vr.JOURNAL_FILE,
    # vault_transfer's own state: the old machine's moved-out marker, the new
    # machine's pending gate and an unfinished import.
    "moved-out", "transfer-pending.json", "import.journal",
})
_EXCLUDED_ROOT = EXCLUDED_DIRS | EXCLUDED_FILES | {vm.STAGE_DIR, vr.STAGE_DIR, ".import"}

_FAILED = "transfer bundle cannot be opened"


class TransferBundleError(Exception):
    """The bundle cannot be written or opened. Opening failures share one message."""


class BundleExpiredError(TransferBundleError):
    """The bundle's expiry has passed (by the importing machine's clock)."""


# ── header ─────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class BundleHeader:
    bundle_id: bytes
    vault_id: bytes
    rp_id: str
    credential_id: bytes
    salt: bytes
    created: int
    expires: int
    aaguid: bytes

    def to_json(self) -> dict:
        b = gv._b64u
        return {"aaguid": b(self.aaguid), "bundle_id": b(self.bundle_id), "created": self.created,
                "cred": b(self.credential_id), "expires": self.expires, "rp_id": self.rp_id,
                "salt": b(self.salt), "v": VERSION, "vault_id": b(self.vault_id)}

    def prefix(self) -> bytes:
        """The bytes written before the records; also every chunk's associated data."""
        _check_header(self)
        body = gv._canonical(self.to_json())
        return MAGIC + bytes([VERSION]) + struct.pack(">I", len(body)) + body


def new_header(vault_id: str | bytes, rp_id: str, credential_id: bytes, salt: bytes,
               aaguid: bytes, *, bundle_id: Optional[bytes] = None,
               now: Optional[float] = None) -> BundleHeader:
    """A header for a new bundle: a fresh bundle id, expiring in 7 days.

    The transfer KEK is derived over this header's ``bundle_id``, so make the
    header before asking the security key for the hmac-secret output.
    """
    created = int(time.time() if now is None else now)
    header = BundleHeader(
        bundle_id=bytes(bundle_id) if bundle_id is not None else secrets.token_bytes(gv.BUNDLE_ID_LEN),
        vault_id=gv._vault_id_bytes(vault_id), rp_id=rp_id, credential_id=bytes(credential_id),
        salt=bytes(salt), created=created, expires=created + LIFETIME, aaguid=bytes(aaguid))
    _check_header(header)
    return header


def _check_header(h: BundleHeader) -> None:
    ok = (len(h.bundle_id) == gv.BUNDLE_ID_LEN and len(h.vault_id) == gv.VAULT_ID_LEN
          and type(h.rp_id) is str and 1 <= len(h.rp_id) <= MAX_RP_ID_LEN and _RP_RE.match(h.rp_id)
          and 1 <= len(h.credential_id) <= gv.MAX_CRED_ID_LEN and len(h.salt) == SALT_LEN
          and len(h.aaguid) == AAGUID_LEN
          and type(h.created) is int and type(h.expires) is int
          and 0 <= h.created < h.expires <= h.created + LIFETIME and h.expires <= gv.MAX_EXPIRY)
    if not ok:
        raise gv.VaultPolicyError("bad transfer bundle header")


def _parse_header(body: bytes) -> BundleHeader:
    try:
        doc = json.loads(body.decode("ascii"), object_pairs_hook=gv._no_dupes,
                         parse_constant=gv._reject_constant)
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise TransferBundleError(_FAILED) from None
    if type(doc) is not dict or set(doc) != _HEADER_KEYS or doc["v"] != VERSION or type(doc["v"]) is not int:
        raise TransferBundleError(_FAILED)
    try:
        u = gv._unb64u
        h = BundleHeader(
            bundle_id=u(doc["bundle_id"], min_len=gv.BUNDLE_ID_LEN, max_len=gv.BUNDLE_ID_LEN),
            vault_id=u(doc["vault_id"], min_len=gv.VAULT_ID_LEN, max_len=gv.VAULT_ID_LEN),
            rp_id=doc["rp_id"], credential_id=u(doc["cred"], min_len=1, max_len=gv.MAX_CRED_ID_LEN),
            salt=u(doc["salt"], min_len=SALT_LEN, max_len=SALT_LEN),
            created=doc["created"], expires=doc["expires"],
            aaguid=u(doc["aaguid"], min_len=AAGUID_LEN, max_len=AAGUID_LEN))
        _check_header(h)
    except (gv.VaultError, gv.VaultPolicyError):
        raise TransferBundleError(_FAILED) from None
    if gv._canonical(h.to_json()) != body:  # one encoding only
        raise TransferBundleError(_FAILED)
    return h


def read_header(path: str | os.PathLike) -> BundleHeader:
    """The header of a bundle file, unauthenticated (the chunks authenticate it).

    The importer reads it to know which credential and salt to ask the
    security key for; nothing in it is trusted until :func:`open_bundle`.
    """
    try:
        with open(path, "rb") as fh:
            return _read_prefix(fh)[0]
    except OSError:
        raise TransferBundleError(_FAILED) from None


def _read_prefix(fh: BinaryIO) -> tuple[BundleHeader, bytes]:
    head = fh.read(_PREFIX_LEN)
    if len(head) != _PREFIX_LEN or head[:4] != MAGIC or head[4] != VERSION:
        raise TransferBundleError(_FAILED)
    (n,) = struct.unpack(">I", head[5:9])
    if not (1 <= n <= MAX_HEADER_LEN):
        raise TransferBundleError(_FAILED)
    body = fh.read(n)
    if len(body) != n:
        raise TransferBundleError(_FAILED)
    return _parse_header(body), head + body


# ── keys and chunks ────────────────────────────────────────────────────────


def _stream_key(transfer_kek, bundle_id: bytes) -> AESGCM:
    gv._check_key(transfer_kek, "transfer_kek")
    key = bytearray(HKDF(algorithm=hashes.SHA384(), length=gv.KEY_LEN, salt=bundle_id,
                         info=STREAM_INFO).derive(bytes(transfer_kek)))
    try:
        return AESGCM(bytes(key))
    finally:
        gv.zeroize(key)


def _nonce(index: int) -> bytes:
    return NONCE_PREFIX + index.to_bytes(8, "big")


def _chunk_aad(index: int, final: bool, prefix: bytes) -> bytes:
    return CHUNK_DOMAIN + index.to_bytes(8, "big") + (b"\x01" if final else b"\x00") + prefix


def _manifest_mac(dek, manifest: bytes) -> bytes:
    key = gv.subkey(dek, MANIFEST_SUBKEY)
    try:
        return hmac.new(bytes(key), MANIFEST_DOMAIN + manifest, hashlib.sha384).digest()
    finally:
        gv.zeroize(key)


class _ChunkWriter:
    """Buffers plaintext and writes full chunks; the last one goes out on close."""

    def __init__(self, out: BinaryIO, aead: AESGCM, prefix: bytes):
        self._out, self._aead, self._prefix = out, aead, prefix
        self._buf = bytearray()
        self._index = 0

    def write(self, data: bytes) -> None:
        self._buf += data
        # Keep at least one byte back, so the final chunk is never empty
        # and is only known once the stream is closed.
        full = (len(self._buf) - 1) // CHUNK
        if full:
            with memoryview(self._buf) as view:
                for i in range(full):
                    self._emit(bytes(view[i * CHUNK:(i + 1) * CHUNK]), final=False)
            del self._buf[:full * CHUNK]

    def _emit(self, plain: bytes, final: bool) -> None:
        idx = self._index
        self._out.write(self._aead.encrypt(_nonce(idx), plain, _chunk_aad(idx, final, self._prefix)))
        self._index += 1

    def close(self) -> None:
        if not self._buf:
            raise TransferBundleError("empty bundle stream")
        self._emit(bytes(self._buf), final=True)
        self._buf.clear()


class _ChunkReader:
    """Decrypts records in order; the last record in the file is the final one."""

    def __init__(self, fh: BinaryIO, aead: AESGCM, prefix: bytes):
        self._fh, self._aead, self._prefix = fh, aead, prefix
        start = fh.tell()
        body_len = os.fstat(fh.fileno()).st_size - start
        if body_len <= TAG_LEN:
            raise TransferBundleError(_FAILED)
        self._count = -(-body_len // RECORD_LEN)
        last = body_len - (self._count - 1) * RECORD_LEN
        if last <= TAG_LEN:  # a final record with no plaintext is never written
            raise TransferBundleError(_FAILED)
        self._index = 0
        self._buf = bytearray()

    def _next_chunk(self) -> bool:
        if self._index >= self._count:
            return False
        idx = self._index
        final = idx == self._count - 1
        rec = self._fh.read(RECORD_LEN)
        try:
            plain = self._aead.decrypt(_nonce(idx), rec, _chunk_aad(idx, final, self._prefix))
        except (InvalidTag, ValueError):
            raise TransferBundleError(_FAILED) from None
        if not final and len(plain) != CHUNK:
            raise TransferBundleError(_FAILED)
        self._buf += plain
        self._index += 1
        return True

    def read_exact(self, n: int) -> bytes:
        while len(self._buf) < n:
            if not self._next_chunk():
                raise TransferBundleError(_FAILED)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def read_up_to(self, n: int) -> bytes:
        if not self._buf:
            self._next_chunk()
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def at_end(self) -> bool:
        return not self._buf and self._index >= self._count


# ── what goes in ───────────────────────────────────────────────────────────


@dataclass
class ExportResult:
    """What :func:`write_bundle` put in, and what it left out."""

    path: Path
    header: BundleHeader
    files: list[str] = field(default_factory=list)
    bytes: int = 0
    skipped: list[str] = field(default_factory=list)   # neither the database nor sealed


def _regular(path: Path) -> bool:
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except OSError:
        return False


def _has_data(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return False
    return not stat.S_ISREG(st.st_mode) or st.st_size > 0


def _collect(data_dir: Path) -> tuple[list[tuple[str, Path]], list[str]]:
    files: list[tuple[str, Path]] = []
    skipped: list[str] = []
    for dirpath, dirnames, filenames in os.walk(data_dir, followlinks=False):
        d = Path(dirpath)
        if d == data_dir:
            dirnames[:] = [n for n in dirnames if n not in _EXCLUDED_ROOT]
        kept = []
        for n in dirnames:
            if (d / n).is_symlink():
                skipped.append((d / n).relative_to(data_dir).as_posix())
            else:
                kept.append(n)
        dirnames[:] = sorted(kept)
        for name in sorted(filenames):
            p = d / name
            rel = p.relative_to(data_dir).as_posix()
            if d == data_dir and name in _EXCLUDED_ROOT:
                continue
            if gv._TMP_RE.match(name):
                continue
            if not _regular(p):  # symlinks and anything special
                skipped.append(rel)
                continue
            if rel == vm.DB_FILE or is_sealed_file(p):
                files.append((rel, p))
            else:
                skipped.append(rel)
    return files, skipped


def _sha384_file(path: Path) -> tuple[int, str]:
    h = hashlib.sha384()
    size = 0
    with open(path, "rb") as fh:
        while True:
            block = fh.read(_COPY)
            if not block:
                break
            h.update(block)
            size += len(block)
    return size, h.hexdigest()


def _preflight(data_dir: Path) -> None:
    if vm.journal_path(data_dir).exists() or vm.stage_dir(data_dir).exists():
        raise TransferBundleError("a data folder conversion is not finished")
    if vr.journal_path(data_dir).exists() or vr.stage_dir(data_dir).exists():
        raise TransferBundleError("a data key rotation is not finished")
    for side in ("proxion.db-wal", "proxion.db-journal"):
        if _has_data(data_dir / side):
            raise TransferBundleError("the database has unwritten changes: checkpoint it first")
    if vr.spool_items(data_dir):
        raise TransferBundleError("deliveries received while locked are not drained yet")


def write_bundle(data_dir: str | os.PathLike, dek: bytes | bytearray, transfer_kek: bytes | bytearray,
                 header: BundleHeader, out_path: str | os.PathLike) -> ExportResult:
    """Write the data dir to a new bundle at ``out_path`` (refuses to overwrite).

    ``header`` comes from :func:`new_header` and ``transfer_kek`` from
    :func:`gateway_vault.transfer_kek` over that header's vault id and bundle
    id. The caller holds the data dir alone (the gateway quiesced, the
    database checkpointed). ``dek`` is checked against the identity key file.
    """
    data_dir = Path(data_dir)
    out_path = Path(out_path)
    gv._check_key(dek, "dek")
    gv._check_key(transfer_kek, "transfer_kek")
    prefix = header.prefix()
    _preflight(data_dir)
    try:
        vault = gv.read_vault(data_dir / gv.VAULT_FILE)
    except gv.VaultError:
        raise TransferBundleError("the data folder has no readable vault") from None
    if gv._vault_id_bytes(vault.vault_id) != header.vault_id:
        raise TransferBundleError("the header's vault id is not this data folder's")
    try:
        vr._check_old_dek(data_dir, vault, dek)
    except vr.RekeyError:
        raise TransferBundleError("the data key does not open this data folder") from None

    files, skipped = _collect(data_dir)
    if len(files) > MAX_FILES:
        raise TransferBundleError("too many files")
    entries = []
    for rel, p in files:
        size, digest = _sha384_file(p)
        entries.append({"path": rel, "sha384": digest, "size": size})
    manifest = gv._canonical({"bundle_id": gv._b64u(header.bundle_id), "files": entries,
                              "v": VERSION, "vault_id": vault.vault_id})
    if len(manifest) > MAX_MANIFEST_LEN:
        raise TransferBundleError("manifest too large")
    bundle_vault = gv.transfer_vault_bytes(
        header.vault_id, gv.transfer_slot(transfer_kek, header.credential_id, header.expires), dek)

    tmp = out_path.with_name(f".{out_path.name}.{secrets.token_hex(8)}.tmp")
    if out_path.exists() or out_path.is_symlink():
        raise TransferBundleError("refusing to overwrite an existing file")
    total = 0
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(prefix)
            w = _ChunkWriter(out, _stream_key(transfer_kek, header.bundle_id), prefix)
            w.write(struct.pack(">I", len(bundle_vault)) + bundle_vault)
            w.write(struct.pack(">I", len(manifest)) + manifest + _manifest_mac(dek, manifest))
            for (rel, p), entry in zip(files, entries):
                h = hashlib.sha384()
                n = 0
                with open(p, "rb") as fh:
                    while n < entry["size"]:
                        block = fh.read(min(_COPY, entry["size"] - n))
                        if not block:
                            break
                        h.update(block)
                        w.write(block)
                        n += len(block)
                    grew = fh.read(1)
                if n != entry["size"] or grew or h.hexdigest() != entry["sha384"]:
                    raise TransferBundleError(f"a file changed while the bundle was written: {rel}")
                total += n
            w.close()
            out.flush()
            os.fsync(out.fileno())
        if os.name != "nt":
            os.chmod(tmp, 0o600)
        if out_path.exists() or out_path.is_symlink():
            raise TransferBundleError("refusing to overwrite an existing file")
        gv._retry_sharing(os.replace, tmp, out_path)
    except BaseException:
        gv._discard(tmp)
        raise
    gv._fsync_dir(out_path.parent)
    return ExportResult(path=out_path, header=header, files=[r for r, _p in files],
                        bytes=total, skipped=skipped)


# ── opening ────────────────────────────────────────────────────────────────


@dataclass
class OpenedBundle:
    """A bundle written out to a staging dir. ``dek`` is the old data key (caller zeroizes)."""

    dek: bytearray
    header: BundleHeader
    staging_dir: Path
    files: list[str]


def _parse_manifest(raw: bytes, header: BundleHeader) -> list[tuple[PurePosixPath, int, str]]:
    try:
        doc = json.loads(raw.decode("ascii"), object_pairs_hook=gv._no_dupes,
                         parse_constant=gv._reject_constant)
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise TransferBundleError(_FAILED) from None
    if (type(doc) is not dict or set(doc) != {"bundle_id", "files", "v", "vault_id"}
            or type(doc["v"]) is not int or doc["v"] != VERSION
            or doc["bundle_id"] != gv._b64u(header.bundle_id)
            or doc["vault_id"] != gv._b64u(header.vault_id)
            or type(doc["files"]) is not list or len(doc["files"]) > MAX_FILES):
        raise TransferBundleError(_FAILED)
    out = []
    seen: set[PurePosixPath] = set()
    dirs: set[PurePosixPath] = set()
    for e in doc["files"]:
        if type(e) is not dict or set(e) != {"path", "sha384", "size"}:
            raise TransferBundleError(_FAILED)
        try:
            rel = vm._safe_rel(e["path"])
        except vm.MigrationError:
            raise TransferBundleError(_FAILED) from None
        size, digest = e["size"], e["sha384"]
        if (type(size) is not int or size < 0 or type(digest) is not str or not _HEX96_RE.match(digest)
                or rel.parts[0] in _EXCLUDED_ROOT or rel.as_posix() != e["path"]):
            raise TransferBundleError(_FAILED)
        parents = set(rel.parents) - {PurePosixPath(".")}
        if rel in seen or rel in dirs or parents & seen:
            raise TransferBundleError(_FAILED)
        seen.add(rel)
        dirs |= parents
        out.append((rel, size, digest))
    return out


def _prepare_staging(staging: Path) -> bool:
    """Make the staging dir (0700). Returns whether it was created here."""
    if staging.is_symlink():
        raise TransferBundleError("the staging folder must not be a link")
    if staging.exists():
        if not staging.is_dir() or any(staging.iterdir()):
            raise TransferBundleError("the staging folder must be empty")
        if os.name != "nt":
            os.chmod(staging, fsperm.DIR_MODE)
        return False
    staging.mkdir(mode=fsperm.DIR_MODE, parents=False)
    return True


def _clear(staging: Path, created: bool) -> None:
    if created:
        shutil.rmtree(staging, ignore_errors=True)
        return
    for child in list(staging.iterdir()) if staging.is_dir() else []:
        if child.is_dir() and not child.is_symlink():
            shutil.rmtree(child, ignore_errors=True)
        else:
            try:
                child.unlink()
            except OSError:
                pass


def _make_parents(staging: Path, rel: PurePosixPath) -> Path:
    d = staging
    for part in rel.parts[:-1]:
        d = d / part
        if d.is_symlink():
            raise TransferBundleError(_FAILED)
        if not d.exists():
            d.mkdir(mode=fsperm.DIR_MODE)
        elif not d.is_dir():
            raise TransferBundleError(_FAILED)
    return d / rel.parts[-1]


def _new_file(path: Path) -> int:
    flags = (os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
             | getattr(os, "O_NOFOLLOW", 0))
    return os.open(str(path), flags, fsperm.FILE_MODE)


def _write_staged(staging: Path, rel: PurePosixPath, reader: _ChunkReader, size: int, digest: str) -> None:
    dest = _make_parents(staging, rel)
    h = hashlib.sha384()
    fd = _new_file(dest)
    with os.fdopen(fd, "wb") as out:
        left = size
        while left:
            block = reader.read_up_to(min(_COPY, left))
            if not block:
                raise TransferBundleError(_FAILED)
            h.update(block)
            out.write(block)
            left -= len(block)
        out.flush()
        os.fsync(out.fileno())
    if not hmac.compare_digest(h.hexdigest(), digest):
        raise TransferBundleError(_FAILED)


def _sections(fh: BinaryIO, transfer_kek, now: float) -> Iterator:
    """Yields the header, the reader, the vault bytes and the manifest bytes + MAC in turn."""
    header, prefix = _read_prefix(fh)
    yield header
    if now >= header.expires:
        raise BundleExpiredError("this transfer bundle has expired")
    reader = _ChunkReader(fh, _stream_key(transfer_kek, header.bundle_id), prefix)
    yield reader
    (n,) = struct.unpack(">I", reader.read_exact(4))
    if not (1 <= n <= gv.MAX_VAULT_BYTES):
        raise TransferBundleError(_FAILED)
    yield reader.read_exact(n)
    (m,) = struct.unpack(">I", reader.read_exact(4))
    if not (1 <= m <= MAX_MANIFEST_LEN):
        raise TransferBundleError(_FAILED)
    yield reader.read_exact(m), reader.read_exact(MANIFEST_MAC_LEN)


def open_bundle(path: str | os.PathLike, transfer_kek: bytes | bytearray, now: Optional[float],
                staging_dir: str | os.PathLike) -> OpenedBundle:
    """Verify a bundle and write its files to ``staging_dir`` (missing or empty).

    Returns the old DEK and what was staged. ``now`` defaults to this
    machine's clock. Every failure but expiry raises the same
    :class:`TransferBundleError`, and leaves the staging dir as it was.
    """
    staging = Path(staging_dir)
    gv._check_key(transfer_kek, "transfer_kek")
    current = time.time() if now is None else now
    dek: Optional[bytearray] = None
    created = prepared = False
    done = False
    try:
        with open(path, "rb") as fh:
            steps = _sections(fh, transfer_kek, current)
            header: BundleHeader = next(steps)
            reader: _ChunkReader = next(steps)
            vault_bytes: bytes = next(steps)
            try:
                dek, vault = gv.open_transfer_vault(vault_bytes, transfer_kek, now=current)
            except gv.VaultError:
                raise TransferBundleError(_FAILED) from None
            slot = vault.slots[0]
            if (gv._vault_id_bytes(vault.vault_id) != header.vault_id
                    or slot.cred != header.credential_id or slot.exp != header.expires):
                raise TransferBundleError(_FAILED)
            manifest, mac = next(steps)
            if not hmac.compare_digest(_manifest_mac(dek, manifest), mac):
                raise TransferBundleError(_FAILED)
            entries = _parse_manifest(manifest, header)
            created = _prepare_staging(staging)
            prepared = True
            for rel, size, digest in entries:
                _write_staged(staging, rel, reader, size, digest)
            if not reader.at_end():
                raise TransferBundleError(_FAILED)
        fd = _new_file(staging / gv.VAULT_FILE)
        with os.fdopen(fd, "wb") as out:
            out.write(vault_bytes)
            out.flush()
            os.fsync(out.fileno())
        vr._fsync_tree(staging)
        done = True
        return OpenedBundle(dek=dek, header=header, staging_dir=staging,
                            files=[r.as_posix() for r, _s, _d in entries])
    except OSError:
        raise TransferBundleError(_FAILED) from None
    except StopIteration:
        raise TransferBundleError(_FAILED) from None
    finally:
        if not done:
            gv.zeroize(dek)
            if prepared and staging.exists() and not staging.is_symlink():
                try:
                    _clear(staging, created)
                except OSError:
                    pass


__all__ = [
    "MAGIC", "VERSION", "SUFFIX", "LIFETIME", "EXCLUDED_DIRS", "EXCLUDED_FILES",
    "TransferBundleError", "BundleExpiredError", "BundleHeader", "ExportResult", "OpenedBundle",
    "new_header", "read_header", "write_bundle", "open_bundle",
]
