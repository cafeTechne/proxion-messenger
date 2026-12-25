"""Rotate the gateway's data key: re-encrypt a whole data dir under a new DEK.

Given an unlocked data dir (its current DEK) and the secrets for the slots of
the new vault, :func:`rekey` re-encrypts everything that depends on the DEK
and commits in one step:

* ``proxion.db``: exported with ``sqlcipher_export`` into a new file keyed
  with the new ``sqlcipher`` subkey (SQLCipher 4 defaults, as
  ``_store/_sqlcipher.py``); the wrapped secret columns move from the old
  ``localstore-wrap-v1`` key to the new one inside the copy. The copy must
  pass ``integrity_check`` and ``cipher_integrity_check`` with the same
  tables, schema objects, per-table row counts, ``user_version`` and
  ``application_id`` as the source, and no wrapped secret may still open
  under the old wrap key.
* Every ``PXS1`` sealed file: the key files, pod credentials, blocklist (and
  its ``.bak``), read state, revocations, the inbound keys
  (``inbound.keys``), outbox items, stash entries and the
  private keys of quarantined spools (``spool.tampered/*``). Each is opened
  under the old DEK and sealed again under the new one with the same label;
  the binding name inside the payload is carried as it is.
* The sealed log (``logs/proxion.log.sealed`` and its rotations), record by
  record, keeping each record's session id and sequence number.
* Partial downloads (``downloads/.*.part``, ``PXP1``), chunk by chunk, under
  a fresh per-file key.
* The locked spool: a new MLKEM1024-P384 keypair, its private half sealed
  under the new DEK and its public key MAC-bound under the new DEK in the
  new vault. The spool must be empty: items sealed to the old spool key are
  not carried over. Rotate after ``PROXION_SPOOL_DRAINED`` (the drain
  empties it); a non-empty spool raises :class:`SpoolNotEmptyError` and
  nothing is changed.
* The vault: a new ``gateway-vault.json`` with one slot per given
  :class:`~gateway_vault.SlotSpec`, all wrapping the new DEK. Old slots that
  are not listed again (transfer slots included) are gone; the old DEK is
  wrapped nowhere afterwards. The vault id is kept unless another is given,
  so ``derive_device2_kek`` outputs stay valid.

Stage, commit, roll forward, in the style of :mod:`vault_migrate`:

1. **Stage** (rolls back). Everything new is written under ``.vault-rekey/``
   with the same relative paths, the staged vault first. Then the tree is
   fsynced and a journal listing every replace and delete is sealed under
   the new DEK to ``vault-rekey.journal``.
2. **Commit**: the staged vault is renamed over ``gateway-vault.json``.
3. **Roll forward** (:func:`complete_pending`, idempotent, run after every
   unlock before anything opens the data): each staged file is renamed over
   its original, leftovers (the database's WAL and SHM, ``spool.key.next``,
   sealed files that did not open) are unlinked, then the stage and the
   journal go.

A crash before the commit leaves the old vault and the old files live; the
stage is discarded at the next unlock. A crash after it is finished at the
next unlock. The staged vault still being in the stage is what marks a
rotation as uncommitted. The journal opens only under the new DEK, so an
uncommitted journal is never followed; a committed journal that does not
open stops the start rather than guess.

Old files are unlinked, not overwritten: every byte of them is ciphertext
under the old DEK, and on SSDs and copy-on-write filesystems an overwrite
does not reach the old blocks anyway. Whoever still holds the old DEK and a
copy of the old disk blocks can read them; full-disk encryption covers that.

The caller must hold the data dir alone while this runs: no gateway (nor
anything else) may have the database or the sealed log open. Sealed files
under the old DEK that do not open (tampered, or sealed under some other
key) were unreadable before and are dropped and reported, except the key
files, which stop the rotation. Files that are not sealed are left as they
are, and so are entries the rotation does not know (reported).

Callers zeroize the old DEK; the new one comes back in a ``bytearray``.

Entry points: :func:`rotate_data_key` (stage, commit and roll forward; for
a periodic rotation, D9, and for re-encrypting a staged imported data dir
under a fresh DEK, D12), :func:`rekey` (stage and commit only),
:func:`complete_pending` and :func:`discard_unfinished`.
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import shutil
import stat
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Callable, Iterable, Optional

from . import fsperm
from . import gateway_vault as gv
from . import vault_migrate as vm
from .data_seal import DataSealer, is_sealed_file, localstore_wrap_key, sqlcipher_key

_log = logging.getLogger(__name__)

STAGE_DIR = ".vault-rekey"
JOURNAL_FILE = "vault-rekey.journal"
JOURNAL_LABEL = "vault-rekey"
JOURNAL_VERSION = 1

DB_FILE = vm.DB_FILE
DB_SIDECARS = vm.DB_SIDECARS

# Root files sealed with one label each. The key files must open.
_ROOT_SEALED = (
    ("identity.key", "identity", True),
    ("store.key", "store", True),
    ("pod_creds.json", "pod-creds", False),
    ("blocklist.json", "blocklist", False),
    ("blocklist.bak", "blocklist", False),
    ("readstate.json", "readstate", False),
    ("revocation.json", "revocation", False),
    ("inbound.keys", "inbound-keys", False),
)

# Root entries the rotation knows. Anything else is reported, not touched.
_KNOWN_ROOT = {
    *(name for name, _label, _req in _ROOT_SEALED), DB_FILE, *DB_SIDECARS,
    "outbox", "stash", "logs", "downloads", "uploads", "tls", "spool",
    "spool.key", "spool.key.next", "spool.tampered", gv.VAULT_FILE, STAGE_DIR, JOURNAL_FILE,
    "public.json",  # plaintext by design (locked_front.py): not touched
    "admission.keys",  # plaintext by design (admission.py): not touched
}


class RekeyError(Exception):
    """The data key could not be rotated, or a rotation could not be finished."""


class SpoolNotEmptyError(RekeyError):
    """Deliveries received while locked are still waiting to be drained."""


# Tests set this to stop the rotation at a named step, as a crash would.
_step_hook: Optional[Callable[[str], None]] = None


def _step(name: str) -> None:
    if _step_hook is not None:
        _step_hook(name)


@dataclass
class RekeyResult:
    """What :func:`rekey` did. ``dek`` is the new data key (caller zeroizes)."""

    dek: bytearray = field(repr=False)
    tables: int = 0
    wrapped_secrets: int = 0
    files: int = 0
    log_records: int = 0
    parts: int = 0
    dropped: list[str] = field(default_factory=list)
    unknown: list[str] = field(default_factory=list)


# ── paths ──────────────────────────────────────────────────────────────────


def stage_dir(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / STAGE_DIR


def journal_path(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / JOURNAL_FILE


def _rel(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


def _under(root: Path, rel: str) -> Path:
    try:
        return root.joinpath(*vm._safe_rel(rel).parts)
    except vm.MigrationError:
        raise RekeyError("bad path in the rotation journal") from None


def _fsync_file(path: Path) -> None:
    fd = os.open(str(path), os.O_RDWR | getattr(os, "O_BINARY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _fsync_tree(root: Path) -> None:
    for dirpath, _dirnames, _filenames in os.walk(root):
        gv._fsync_dir(Path(dirpath))


def _owner_only(path: Path) -> None:
    if os.name != "nt":
        try:
            os.chmod(path, fsperm.FILE_MODE)
        except OSError:
            pass


def _is_regular(path: Path) -> bool:
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except OSError:
        return False


def _unlink(path: Path) -> None:
    try:
        gv._retry_sharing(os.unlink, path)
    except FileNotFoundError:
        pass


# ── the plan ───────────────────────────────────────────────────────────────


class _Plan:
    def __init__(self):
        self.early: list[dict] = []     # before the database is replaced
        self.replaces: list[dict] = []
        self.deletes: list[dict] = []

    def replace(self, rel: str) -> None:
        self.replaces.append({"op": "replace", "path": rel})

    def delete(self, rel: str, *, early: bool = False) -> None:
        (self.early if early else self.deletes).append({"op": "delete", "path": rel})

    def ops(self) -> list[dict]:
        return self.early + self.replaces + self.deletes


# ── checks before staging ──────────────────────────────────────────────────


def spool_items(data_dir: os.PathLike | str) -> int:
    """How many locked-period deliveries wait in ``spool/``."""
    from .locked_spool import SPOOL_DIR
    d = Path(data_dir) / SPOOL_DIR
    if not d.is_dir():
        return 0
    return sum(1 for p in d.iterdir() if not p.name.startswith("."))


def _check_old_dek(data_dir: Path, vault: gv.Vault, old_dek) -> None:
    """``old_dek`` must open what it can be checked against.

    The database is checked when it is exported. Here: the identity key file
    (when sealed) and the spool key binding (when present).
    """
    from .keyfiles import IDENTITY_KEY_FILE, IDENTITY_LABEL
    ident = data_dir / IDENTITY_KEY_FILE
    if _is_regular(ident) and is_sealed_file(ident):
        try:
            gv.open_file(ident, old_dek, IDENTITY_LABEL)
        except gv.VaultError:
            raise RekeyError("the current data key does not open this data folder") from None
    if vault.spool is not None and not gv.spool_binding_ok(vault, old_dek):
        raise RekeyError("the locked-delivery key binding does not hold under the current data key")


# ── staging ────────────────────────────────────────────────────────────────


def _db_shape(conn) -> tuple[dict, list]:
    return vm._db_shape(conn)


def _cipher_ok(conn) -> bool:
    if [r[0] for r in conn.execute("PRAGMA integrity_check").fetchall()] != ["ok"]:
        return False
    # Rows only when a page fails its HMAC.
    return not conn.execute("PRAGMA cipher_integrity_check").fetchall()


def _header(conn) -> tuple[int, int]:
    return (int(conn.execute("PRAGMA user_version").fetchone()[0]),
            int(conn.execute("PRAGMA application_id").fetchone()[0]))


def _stage_db(data_dir: Path, stage: Path, old_dek, new_dek, plan: _Plan, result: RekeyResult) -> None:
    from ._store import _sqlcipher

    for name in DB_SIDECARS:
        plan.delete(name, early=True)
    src = data_dir / DB_FILE
    if not src.exists():
        return
    if not _is_regular(src):
        raise RekeyError("proxion.db is not a regular file")
    try:
        _sqlcipher._module()
    except ImportError:
        raise RekeyError("the SQLCipher driver is not installed") from None
    old_key, new_key = sqlcipher_key(old_dek), sqlcipher_key(new_dek)
    old_wrap, new_wrap = localstore_wrap_key(old_dek), localstore_wrap_key(new_dek)
    dst = stage / DB_FILE
    try:
        conn = _sqlcipher.connect_encrypted(src, old_key, isolation_level=None)
    except _sqlcipher.WrongKeyError:
        raise RekeyError("the database does not open with the current data key") from None
    try:
        busy = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        if busy and busy[0]:
            raise RekeyError("proxion.db is in use")
        if not _cipher_ok(conn):
            raise RekeyError("proxion.db fails its integrity check")
        counts, objects = _db_shape(conn)
        header = _header(conn)
        readable = vm._count_openable(conn, old_wrap)
        conn.execute("ATTACH DATABASE ? AS enc KEY ?", (str(dst), f"x'{new_key.hex()}'"))
        conn.execute("PRAGMA enc.secure_delete = ON")
        conn.execute("SELECT sqlcipher_export('enc')")
        # sqlcipher_export does not carry the header fields the store reads.
        conn.execute(f"PRAGMA enc.user_version = {header[0]}")
        conn.execute(f"PRAGMA enc.application_id = {header[1]}")
        moved = vm._rewrap(conn, "enc", old_wrap, new_wrap)
        conn.execute("DETACH DATABASE enc")
    finally:
        conn.close()
    _step("db-exported")

    try:
        check = _sqlcipher.connect_encrypted(dst, new_key)
    except _sqlcipher.WrongKeyError:
        raise RekeyError("the re-encrypted database does not open") from None
    try:
        if not _cipher_ok(check):
            raise RekeyError("the re-encrypted database fails its integrity check")
        got_counts, got_objects = _db_shape(check)
        if got_counts != counts or got_objects != objects:
            raise RekeyError("the re-encrypted database does not match the source")
        if _header(check) != header:
            raise RekeyError("the re-encrypted database has another schema version")
        if moved != readable or vm._count_openable(check, new_wrap) < moved:
            raise RekeyError("wrapped secrets did not move to the new key")
        if vm._count_openable(check, old_wrap):
            raise RekeyError("a wrapped secret still opens under the old key")
    finally:
        check.close()
    for name in DB_SIDECARS:
        _unlink(stage / name)
    _owner_only(dst)
    _fsync_file(dst)
    gv._fsync_dir(stage)
    plan.replace(DB_FILE)
    result.tables, result.wrapped_secrets = len(counts), moved
    _log.info("database re-encrypted: %d tables, %d wrapped secrets moved", len(counts), moved)
    _step("db-verified")


def _reseal(data_dir: Path, stage: Path, rel: str, label: str, old_dek, new_dek,
            plan: _Plan, result: RekeyResult, *, required: bool = False) -> None:
    src = data_dir / rel
    if src.is_symlink():
        result.unknown.append(rel)
        return
    if not _is_regular(src) or not is_sealed_file(src):
        return  # not sealed: not under the DEK, left as it is
    try:
        plain = gv.open_bytes(src.read_bytes(), old_dek, label)
    except (gv.VaultError, OSError):
        if required:
            raise RekeyError(f"{rel} does not open with the current data key") from None
        result.dropped.append(rel)
        plan.delete(rel)
        return
    gv._atomic_write(stage / rel, gv.seal_bytes(plain, new_dek, label))
    del plain
    plan.replace(rel)
    result.files += 1


def _files_under(root: Path) -> list[Path]:
    out = []
    if not root.is_dir() or root.is_symlink():
        return out
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        d = Path(dirpath)
        dirnames[:] = [n for n in dirnames if not (d / n).is_symlink()]
        out.extend(d / n for n in filenames)
    return sorted(out)


def _stage_sealed_files(data_dir: Path, stage: Path, old_dek, new_dek, plan: _Plan,
                        result: RekeyResult) -> None:
    from .locked_spool import KEY_LABEL, QUARANTINE_DIR, SPOOL_KEY_FILE, SPOOL_KEY_NEXT
    from .outbox import Outbox
    from .stash import STASH_LABEL

    for name, label, required in _ROOT_SEALED:
        _reseal(data_dir, stage, name, label, old_dek, new_dek, plan, result, required=required)
    _step("keys-staged")

    outbox = data_dir / "outbox"
    for p in _files_under(outbox):
        rel = _rel(p, data_dir)
        if gv._TMP_RE.match(p.name):
            plan.delete(rel)
        elif p.parent == outbox and p.name.endswith(".json"):
            _reseal(data_dir, stage, rel, Outbox.LABEL, old_dek, new_dek, plan, result)
    for p in _files_under(data_dir / "stash"):
        rel = _rel(p, data_dir)
        if gv._TMP_RE.match(p.name):
            plan.delete(rel)
        else:
            _reseal(data_dir, stage, rel, STASH_LABEL, old_dek, new_dek, plan, result)
    quarantine = data_dir / QUARANTINE_DIR
    if quarantine.is_dir() and not quarantine.is_symlink():
        for d in sorted(quarantine.iterdir()):
            if d.is_dir() and not d.is_symlink():
                for name in (SPOOL_KEY_FILE, SPOOL_KEY_NEXT):
                    _reseal(data_dir, stage, _rel(d / name, data_dir), KEY_LABEL,
                            old_dek, new_dek, plan, result)
    _step("files-staged")


_LEN = 4


def _stage_logs(data_dir: Path, stage: Path, old_dek, new_dek, plan: _Plan, result: RekeyResult) -> None:
    from .logging_config import _MAX_RECORD, SEALED_LOG_FILE, SEALED_LOG_LABEL

    logs = data_dir / "logs"
    if not logs.is_dir() or logs.is_symlink():
        return
    for p in sorted(logs.iterdir()):
        name = p.name
        if not (name == SEALED_LOG_FILE or (name.startswith(SEALED_LOG_FILE + ".")
                                            and name[len(SEALED_LOG_FILE) + 1:].isdigit())):
            continue
        rel = _rel(p, data_dir)
        if not _is_regular(p):
            result.unknown.append(rel)
            continue
        data = p.read_bytes()
        out = bytearray()
        kept = lost = 0
        pos = 0
        while pos + _LEN <= len(data):
            n = int.from_bytes(data[pos:pos + _LEN], "big")
            blob = data[pos + _LEN:pos + _LEN + n]
            if n > _MAX_RECORD or len(blob) != n:
                break  # a torn tail: cut off, as the log handler does on open
            pos += _LEN + n
            try:
                plain = gv.open_bytes(blob, old_dek, SEALED_LOG_LABEL)
            except gv.VaultError:
                lost += 1
                continue
            body = gv.seal_bytes(plain, new_dek, SEALED_LOG_LABEL)
            out += len(body).to_bytes(_LEN, "big") + body
            kept += 1
        if lost:
            result.dropped.append(f"{rel} ({lost} records)")
        gv._atomic_write(stage / rel, bytes(out))
        plan.replace(rel)
        result.log_records += kept
    _step("logs-staged")


def _restage_part(src: Path, dst: Path, scratch: Path, old_dek, new_dek) -> bool:
    from .sealed_part import (
        CHUNK, FILE_ID_LEN, HEADER_LEN, MAGIC, SealedPartError, SealedPartFile,
    )

    with open(src, "rb") as fh:
        head = fh.read(HEADER_LEN)
    if len(head) < HEADER_LEN or head[:len(MAGIC)] != MAGIC:
        return False
    off = len(MAGIC) + FILE_ID_LEN
    size = int.from_bytes(head[off:off + 8], "big")
    # Opening a part repairs a torn tail in place: work on a copy so the live
    # file is untouched until the commit.
    shutil.copyfile(src, scratch)
    _owner_only(scratch)
    old = new = None
    try:
        try:
            old = SealedPartFile(scratch, old_dek, size)
        except SealedPartError:
            return False
        dst.parent.mkdir(parents=True, exist_ok=True)
        new = SealedPartFile(dst, new_dek, size)
        _owner_only(dst)
        pos, end = 0, old.size()
        while pos < end:
            piece = old.read(pos, 16 * CHUNK)
            if not piece:
                break
            new.write(pos, piece)
            pos += len(piece)
        new.flush_sync()
        return True
    except SealedPartError:
        if new is not None:
            new.close()
            new = None
        _unlink(dst)
        return False
    finally:
        if old is not None:
            old.close()
        if new is not None:
            new.close()
        _unlink(scratch)


def _stage_parts(data_dir: Path, stage: Path, old_dek, new_dek, plan: _Plan, result: RekeyResult) -> None:
    from .stream_sink import _PART_NAME_RE

    dl = data_dir / "downloads"
    if not dl.is_dir() or dl.is_symlink():
        return
    scratch = stage / ".part-scratch"
    for p in sorted(dl.iterdir()):
        if not (_PART_NAME_RE.match(p.name) and p.name.endswith(".part")) or not _is_regular(p):
            continue
        rel = _rel(p, data_dir)
        from .sealed_part import is_sealed_part
        if not is_sealed_part(p):
            continue  # a plaintext leftover is restarted by the sender, not ours
        if _restage_part(p, stage / rel, scratch, old_dek, new_dek):
            plan.replace(rel)
            result.parts += 1
        else:
            result.dropped.append(rel)
            plan.delete(rel)
    _step("parts-staged")


def _stage_spool_key(stage: Path, sealer: DataSealer, seed: bytearray, pub: bytes, plan: _Plan) -> None:
    from .locked_spool import SPOOL_KEY_FILE, SPOOL_KEY_NEXT, _write_key

    _write_key(sealer, stage / SPOOL_KEY_FILE, seed, pub)
    plan.replace(SPOOL_KEY_FILE)
    plan.delete(SPOOL_KEY_NEXT)
    _step("spool-key-staged")


def _report_unknown(data_dir: Path, result: RekeyResult) -> None:
    for p in sorted(data_dir.iterdir()):
        if p.name not in _KNOWN_ROOT and not gv._TMP_RE.match(p.name):
            result.unknown.append(p.name)


def discard_unfinished(data_dir: os.PathLike | str) -> bool:
    """Remove an uncommitted rotation. Returns True if one was found.

    Uncommitted means the staged vault is still in the stage, or there is a
    stage but no journal (the journal is written last before the commit and
    removed last after it). A committed rotation is left for
    :func:`complete_pending`. Everything staged is ciphertext under a DEK
    whose vault never went live, so it is deleted without overwriting.
    """
    data_dir = Path(data_dir)
    st = stage_dir(data_dir)
    j = journal_path(data_dir)
    has_journal = j.exists() or j.is_symlink()
    if has_journal and not (st / gv.VAULT_FILE).exists():
        return False
    found = False
    if st.exists() or st.is_symlink():
        found = True
        if st.is_symlink() or not st.is_dir():
            _unlink(st)
        else:
            shutil.rmtree(st)
    if has_journal:
        found = True
        _unlink(j)
    if found:
        gv._fsync_dir(data_dir)
        _log.info("discarded an unfinished data key rotation")
    return found


def rekey(data_dir: os.PathLike | str, old_dek: bytes | bytearray,
          slots: gv.SlotSpec | Iterable[gv.SlotSpec], *,
          new_dek: bytes | bytearray | None = None,
          vault_id: str | bytes | bytearray | None = None) -> RekeyResult:
    """Stage everything under a new DEK and commit the new vault.

    ``slots`` are the slots of the new vault (at least one that is not a
    transfer slot); each wraps the new DEK. ``new_dek`` defaults to a fresh
    random key. ``vault_id`` replaces the vault id (a D12 import binds the
    vault to the id the new machine announced); by default it is kept.

    Run :func:`complete_pending` with ``result.dek`` afterwards (the launcher
    also does at every unlock). Raises :class:`RekeyError` with the data dir
    as it was (the stage removed) when anything fails before the commit.
    """
    from .keyfiles import finish_pending_restore
    from .pq_kem import kem1024_keypair

    data_dir = Path(data_dir)
    gv._check_key(old_dek, "old_dek")
    specs = gv._as_specs(slots)
    if new_dek is not None:
        gv._check_key(new_dek, "new_dek")
    vault_path = data_dir / gv.VAULT_FILE
    try:
        # A staged import (transfer_bundle.open_bundle) carries the bundle's
        # vault, which has only a transfer slot; the rotation replaces it.
        vault = gv.read_vault(vault_path, allow_transfer_only=True)
    except gv.VaultError:
        raise RekeyError("the data folder has no readable vault") from None
    vid = gv._b64u(gv._vault_id_bytes(vault_id)) if vault_id is not None else vault.vault_id
    if vm.journal_path(data_dir).exists() or vm.stage_dir(data_dir).exists():
        raise RekeyError("a data folder conversion is not finished")
    discard_unfinished(data_dir)
    if journal_path(data_dir).exists():
        raise RekeyError("an earlier data key rotation is not finished")
    n = spool_items(data_dir)
    if n:
        raise SpoolNotEmptyError(f"{n} deliveries received while locked are not drained yet")
    _check_old_dek(data_dir, vault, old_dek)
    # An interrupted identity restore is settled under the old key first.
    try:
        finish_pending_restore(data_dir, data_dir / DB_FILE, vault_dek=old_dek)
    except Exception as exc:
        raise RekeyError("an interrupted identity restore could not be settled") from exc

    dek = bytearray(new_dek) if new_dek is not None else gv.new_dek()
    if hmac.compare_digest(bytes(dek), bytes(old_dek)):
        gv.zeroize(dek)
        raise RekeyError("the new data key equals the current one")
    stage = stage_dir(data_dir)
    sealer = DataSealer(dek)
    committed = False
    result = RekeyResult(dek=dek)
    try:
        stage.mkdir(mode=fsperm.DIR_MODE)
        plan = _Plan()
        # The staged vault goes first: while it is in the stage, the
        # rotation is uncommitted whatever else is there. It carries a new
        # spool public key bound under the new DEK.
        pub, seed = kem1024_keypair()
        seed = bytearray(seed)
        try:
            new_vault = replace(gv._build(vid, specs, dek), spool=gv._bind_spool(vid, pub, dek))
            gv._atomic_write(stage / gv.VAULT_FILE, new_vault.to_bytes())
            _step("vault-staged")
            _stage_spool_key(stage, sealer, seed, pub, plan)
        finally:
            gv.zeroize(seed)
        _stage_db(data_dir, stage, old_dek, dek, plan, result)
        _stage_sealed_files(data_dir, stage, old_dek, dek, plan, result)
        _stage_logs(data_dir, stage, old_dek, dek, plan, result)
        _stage_parts(data_dir, stage, old_dek, dek, plan, result)
        _report_unknown(data_dir, result)
        _fsync_tree(stage)
        journal = {"v": JOURNAL_VERSION, "vault_id": vid, "ops": plan.ops()}
        sealer.write(journal_path(data_dir), json.dumps(journal).encode("utf-8"), JOURNAL_LABEL)
        _step("journal-written")
        if not (stage / gv.VAULT_FILE).is_file():
            raise RekeyError("the staged vault disappeared")
        gv._retry_sharing(os.replace, stage / gv.VAULT_FILE, vault_path)
        gv._fsync_dir(data_dir)
        committed = True
        _log.info("data key rotation committed: %d files, %d log records, %d partial downloads",
                  result.files, result.log_records, result.parts)
        if result.dropped:
            _log.warning("sealed files that did not open under the old data key were dropped: %d",
                         len(result.dropped))
        if result.unknown:
            _log.warning("entries unknown to the data key rotation were left as they are: %d",
                         len(result.unknown))
        _step("committed")
    except Exception as exc:
        if not committed:
            gv.zeroize(dek)
            try:
                discard_unfinished(data_dir)
            except OSError:
                pass
            if isinstance(exc, RekeyError):
                raise
            raise RekeyError("the data key could not be rotated") from exc
        raise
    finally:
        sealer.close()
    return result


# ── roll forward ───────────────────────────────────────────────────────────


def _read_journal(data_dir: Path, dek) -> dict:
    sealer = DataSealer(dek)
    try:
        journal = json.loads(sealer.read(journal_path(data_dir), JOURNAL_LABEL))
    except (gv.VaultError, ValueError):
        raise RekeyError("the data key rotation journal cannot be opened") from None
    finally:
        sealer.close()
    if not isinstance(journal, dict) or journal.get("v") != JOURNAL_VERSION:
        raise RekeyError("the data key rotation journal is not understood")
    ops = journal.get("ops")
    if not isinstance(ops, list):
        raise RekeyError("the data key rotation journal is not understood")
    for op in ops:
        if not isinstance(op, dict) or op.get("op") not in ("replace", "delete"):
            raise RekeyError("the data key rotation journal is not understood")
        _under(data_dir, op.get("path"))
    return journal


def pending(data_dir: os.PathLike | str) -> Optional[str]:
    """``None``, ``"uncommitted"`` or ``"committed"`` for the rotation state on disk."""
    data_dir = Path(data_dir)
    st, j = stage_dir(data_dir), journal_path(data_dir)
    if not (j.exists() or j.is_symlink()):
        return "uncommitted" if (st.exists() or st.is_symlink()) else None
    return "uncommitted" if (st / gv.VAULT_FILE).exists() else "committed"


def complete_pending(data_dir: os.PathLike | str, dek: bytes | bytearray) -> bool:
    """Finish a committed rotation, or discard an uncommitted one.

    Call after every unlock, before anything opens the data. Returns True
    when a committed rotation was finished. Idempotent: each step can be
    repeated after a crash. Raises :class:`RekeyError` when a committed
    journal does not open under ``dek``; nothing is touched then.
    """
    data_dir = Path(data_dir)
    state = pending(data_dir)
    if state is None:
        return False
    if state == "uncommitted":
        discard_unfinished(data_dir)
        return False
    journal = _read_journal(data_dir, dek)
    stage = stage_dir(data_dir)
    for i, op in enumerate(journal["ops"]):
        dst = _under(data_dir, op["path"])
        if op["op"] == "replace":
            src = _under(stage, op["path"])
            if _is_regular(src):
                if dst.is_dir() and not dst.is_symlink():
                    raise RekeyError(f"{op['path']} is a folder")
                if not dst.parent.is_dir():
                    dst.parent.mkdir(parents=True, exist_ok=True)
                gv._retry_sharing(os.replace, src, dst)
                gv._fsync_dir(dst.parent)
        elif dst.is_symlink() or _is_regular(dst):
            _unlink(dst)
            gv._fsync_dir(dst.parent)
        _step(f"op{i}")
    if stage.is_dir() and not stage.is_symlink():
        shutil.rmtree(stage)
    elif stage.is_symlink():
        _unlink(stage)
    _step("stage-removed")
    _unlink(journal_path(data_dir))
    gv._fsync_dir(data_dir)
    fsperm.tighten_tree(data_dir)
    _log.info("data key rotation finished")
    return True


def rotate_data_key(data_dir: os.PathLike | str, old_dek: bytes | bytearray,
                    slots: gv.SlotSpec | Iterable[gv.SlotSpec], *,
                    new_dek: bytes | bytearray | None = None,
                    vault_id: str | bytes | bytearray | None = None) -> RekeyResult:
    """:func:`rekey` then :func:`complete_pending`: the data dir is fully on the new DEK.

    Used for a periodic rotation and to re-encrypt a staged imported data dir
    under a fresh DEK. If the roll forward fails after the commit, the next
    unlock with a new slot's secret finishes it.
    """
    result = rekey(data_dir, old_dek, slots, new_dek=new_dek, vault_id=vault_id)
    complete_pending(data_dir, result.dek)
    return result


__all__ = [
    "RekeyError", "SpoolNotEmptyError", "RekeyResult", "rekey", "rotate_data_key",
    "complete_pending", "discard_unfinished", "pending", "spool_items",
    "stage_dir", "journal_path", "STAGE_DIR", "JOURNAL_FILE", "JOURNAL_LABEL",
]
