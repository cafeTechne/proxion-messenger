"""Convert an unvaulted gateway data dir to the vaulted layout.

An earlier gateway kept ``identity.key``, ``store.key`` and ``proxion.db`` as
plain files, wrapped a few database secrets and the pod credentials under keys
derived from ``identity.key``, and wrote its side files (outbox, blocklist,
stash, read state, revocations, logs, partial downloads) in plaintext. With
``PROXION_REQUIRE_VAULT=1`` such a folder is converted in the locked phase by
the same command that creates a vault (``init-passphrase``, ``init-kek`` or
the terminal prompt).

Two stages, with the vault file as the commit point:

1. **Stage** (rolls back). A new vault and DEK are written to
   ``.vault-migration/`` next to the data, never at the vault's real name.
   The plaintext database is checkpointed (``wal_checkpoint(TRUNCATE)``),
   checked, and exported into an SQLCipher copy keyed with the DEK's
   ``sqlcipher`` subkey (``sqlcipher_export``); the wrapped columns are moved
   from the identity-derived wrap key to the DEK-derived one inside the copy.
   The copy is reopened and must pass ``integrity_check`` with the same
   tables, schema and per-table row counts as the source. Key files and side
   files are sealed into the stage. Last, a sealed journal listing every
   rename and wipe is written to ``vault-migration.journal``.
2. **Commit**: the staged vault is renamed to ``gateway-vault.json``.
3. **Roll forward** (:func:`complete_pending`, idempotent, run after every
   unlock). Each staged file replaces its plaintext original, which is first
   overwritten with random bytes; leftovers (old logs, the database's WAL and
   SHM, partial downloads, temp and backup files, legacy ``~/.proxion``
   copies) are overwritten and unlinked. Then the stage and the journal go.

A crash before the commit leaves the plaintext layout untouched (the stage is
discarded on the next start); a crash after it is finished on the next
unlock. Until the journal is gone the gateway does not open the data.

Overwriting a file cannot reach every old copy: SSD wear levelling,
copy-on-write filesystems, snapshots and backups may keep the plaintext.
After a conversion one notice says so, and ``PROXION_FDE_OFF`` is printed
when full-disk encryption is clearly off for the folder.
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path, PurePosixPath
from typing import Callable, Optional

from . import gateway_vault as gv
from .data_seal import DataSealer, is_sealed_file, localstore_wrap_key, sqlcipher_key

_log = logging.getLogger(__name__)

STAGE_DIR = ".vault-migration"
JOURNAL_FILE = "vault-migration.journal"
JOURNAL_LABEL = "vault-migration"
JOURNAL_VERSION = 1

MIGRATING_LINE = "PROXION_MIGRATING"
MIGRATED_LINE = "PROXION_MIGRATED"
FDE_OFF_LINE = "PROXION_FDE_OFF"

DB_FILE = "proxion.db"
DB_SIDECARS = ("proxion.db-wal", "proxion.db-shm", "proxion.db-journal")
SQLITE_MAGIC = b"SQLite format 3\x00"
LEGACY_SKIP_ENV = "PROXION_SKIP_LEGACY_MIGRATION"

# Root entries the conversion knows. Anything else is reported, not touched.
_KNOWN_ROOT = {
    "identity.key", "store.key", "identity.key.restore", "store.key.restore",
    "identity.key.tmp", "store.key.tmp", DB_FILE, *DB_SIDECARS,
    "pod_creds.json", "blocklist.json", "blocklist.bak", "blocklist.tmp",
    "readstate.json", "revocation.json", "outbox", "stash", "logs", "downloads",
    "uploads", "tls", "spool", STAGE_DIR, JOURNAL_FILE, gv.VAULT_FILE,
}

_WIPE_CHUNK = 1024 * 1024

NOTICE = (
    "Proxion: this data folder is now encrypted, and the unencrypted copies were"
    " overwritten with random bytes and deleted. Overwriting cannot reach every"
    " old copy: SSD wear levelling, copy-on-write filesystems (btrfs, APFS, ZFS),"
    " snapshots and backups may still hold the earlier unencrypted data."
    " Full-disk encryption (LUKS, FileVault, BitLocker) protects those copies"
    " and is recommended."
)
FDE_OFF_NOTICE = "Proxion: full-disk encryption appears to be off for this data folder."


class MigrationError(Exception):
    """The data dir could not be converted. Nothing was committed."""


# Tests set this to stop the conversion at a named step, as a crash would.
_step_hook: Optional[Callable[[str], None]] = None


def _step(name: str) -> None:
    if _step_hook is not None:
        _step_hook(name)


# ── paths ──────────────────────────────────────────────────────────────────


def stage_dir(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / STAGE_DIR


def journal_path(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / JOURNAL_FILE


def _legacy_root() -> Optional[Path]:
    """``~/.proxion`` unless legacy copies are not to be touched."""
    if (os.environ.get(LEGACY_SKIP_ENV) or "").strip() == "1":
        return None
    return Path(os.path.expanduser("~/.proxion"))


def _safe_rel(rel: object) -> PurePosixPath:
    if not isinstance(rel, str) or not rel or "\\" in rel or "\x00" in rel:
        raise MigrationError("bad path in migration journal")
    p = PurePosixPath(rel)
    if p.is_absolute() or any(part in ("", ".", "..") for part in p.parts) or ":" in p.parts[0]:
        raise MigrationError("bad path in migration journal")
    return p


def _under(root: Path, rel: str) -> Path:
    return root.joinpath(*_safe_rel(rel).parts)


def _rel(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


def _fsync_dir(path: Path) -> None:
    if os.name == "nt":
        return
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _fsync_file(path: Path) -> None:
    # Read-write: Windows cannot flush a read-only handle.
    fd = os.open(str(path), os.O_RDWR | getattr(os, "O_BINARY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _regular_files(root: Path):
    """Regular files under ``root`` (not following links), and the links."""
    files, links = [], []
    if not root.is_dir() or root.is_symlink():
        return files, links
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        d = Path(dirpath)
        for name in list(dirnames):
            if (d / name).is_symlink():
                links.append(d / name)
                dirnames.remove(name)
        for name in filenames:
            p = d / name
            (links if p.is_symlink() else files).append(p)
    return sorted(files), sorted(links)


# ── wiping ─────────────────────────────────────────────────────────────────


def overwrite_file(path: os.PathLike | str) -> None:
    """Overwrite a regular file's bytes in place with random data and fsync.

    Links and anything that is not a regular file are left alone.
    """
    path = Path(path)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if not stat.S_ISREG(st.st_mode):
        return
    flags = os.O_WRONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(path), flags)
    try:
        left = st.st_size
        while left > 0:
            n = min(left, _WIPE_CHUNK)
            buf = memoryview(os.urandom(n))
            while buf:
                w = os.write(fd, buf)
                buf = buf[w:]
            left -= n
        os.fsync(fd)
    finally:
        os.close(fd)


def wipe_file(path: os.PathLike | str) -> None:
    """Overwrite (regular files only), then unlink. A link is just unlinked."""
    path = Path(path)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        return
    if stat.S_ISREG(st.st_mode):
        overwrite_file(path)
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    _fsync_dir(path.parent)


# ── staging ────────────────────────────────────────────────────────────────


class _Plan:
    """Ordered journal operations, built while staging."""

    def __init__(self):
        self.early_wipes: list[dict] = []   # before the database is replaced
        self.replaces: list[dict] = []
        self.wipes: list[dict] = []
        self.legacy_dirs: list[str] = []    # legacy dirs to remove once emptied
        self.unknown: list[str] = []

    def replace(self, rel: str) -> None:
        self.replaces.append({"op": "replace", "path": rel})

    def wipe(self, rel: str, *, root: str = "data", early: bool = False) -> None:
        (self.early_wipes if early else self.wipes).append({"op": "wipe", "root": root, "path": rel})

    def ops(self) -> list[dict]:
        return self.early_wipes + self.replaces + self.wipes


def _load_identity(data_dir: Path):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    p = data_dir / "identity.key"
    if not p.exists():
        return None
    raw = p.read_bytes()
    try:
        return Ed25519PrivateKey.from_private_bytes(raw)
    except ValueError:
        raise MigrationError("identity.key is not a valid key") from None


def _old_wrap_key(identity) -> Optional[bytes]:
    if identity is None:
        return None
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from .persist import AgentState
    return AgentState(identity_key=identity, store_key=X25519PrivateKey.generate()).db_wrap_key()


def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _db_shape(conn, schema: str = "main") -> tuple[dict, list]:
    master = f"{schema}.sqlite_master"
    tables = [r[0] for r in conn.execute(
        f"SELECT name FROM {master} WHERE type='table' ORDER BY name").fetchall()]
    counts = {t: conn.execute(f"SELECT count(*) FROM {schema}.{_quote(t)}").fetchone()[0] for t in tables}
    objects = sorted((r[0], r[1]) for r in conn.execute(f"SELECT type, name FROM {master}").fetchall())
    return counts, objects


def _rewrap(conn, schema: str, old_key: Optional[bytes], new_key: bytes) -> int:
    """Move every wrapped secret in ``schema`` from ``old_key`` to ``new_key``.

    Rows that are not envelopes, or that ``old_key`` does not open (they were
    unreadable before too), are copied as they are.
    """
    from ._store._base import WRAPPED_SECRET_COLUMNS
    from .key_envelope import decrypt_key_bundle, encrypt_key_bundle

    if old_key is None:
        return 0
    moved = 0
    conn.execute("BEGIN IMMEDIATE")
    try:
        for table, column in WRAPPED_SECRET_COLUMNS:
            exists = conn.execute(
                f"SELECT 1 FROM {schema}.sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
            if not exists:
                continue
            rows = conn.execute(
                f"SELECT rowid, {_quote(column)} FROM {schema}.{_quote(table)} "
                f"WHERE {_quote(column)} LIKE '{{%'").fetchall()
            for rowid, stored in rows:
                try:
                    env = json.loads(stored)
                except (TypeError, ValueError):
                    continue
                if not isinstance(env, dict) or "ciphertext_b64" not in env:
                    continue
                try:
                    bundle = decrypt_key_bundle(env, old_key)
                except Exception:
                    continue
                new_val = json.dumps(encrypt_key_bundle({"k": bundle.get("k")}, new_key))
                conn.execute(
                    f"UPDATE {schema}.{_quote(table)} SET {_quote(column)}=? WHERE rowid=?", (new_val, rowid))
                moved += 1
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    return moved


def _count_openable(conn, key: bytes) -> int:
    from ._store._base import WRAPPED_SECRET_COLUMNS
    from .key_envelope import decrypt_key_bundle

    ok = 0
    for table, column in WRAPPED_SECRET_COLUMNS:
        try:
            rows = conn.execute(
                f"SELECT {_quote(column)} FROM {_quote(table)} WHERE {_quote(column)} LIKE '{{%'").fetchall()
        except Exception:
            continue
        for (stored,) in rows:
            try:
                decrypt_key_bundle(json.loads(stored), key)
                ok += 1
            except Exception:
                pass
    return ok


def _stage_db(data_dir: Path, stage: Path, dek: bytearray, old_wrap: Optional[bytes], plan: _Plan) -> None:
    src = data_dir / DB_FILE
    for name in DB_SIDECARS:
        plan.wipe(name, early=True)
    if not src.exists():
        return
    with open(src, "rb") as fh:
        head = fh.read(len(SQLITE_MAGIC))
    if not head:
        plan.wipe(DB_FILE, early=True)
        return
    if head != SQLITE_MAGIC:
        raise MigrationError("proxion.db is not a plain SQLite database")

    from ._store import _sqlcipher
    try:
        mod = _sqlcipher._module()
    except ImportError:
        raise MigrationError("the SQLCipher driver is not installed") from None

    key = sqlcipher_key(dek)
    new_wrap = localstore_wrap_key(dek)
    dst = stage / DB_FILE
    conn = mod.connect(str(src), isolation_level=None)
    try:
        busy = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        if busy and busy[0]:
            raise MigrationError("proxion.db is in use")
        if [r[0] for r in conn.execute("PRAGMA integrity_check").fetchall()] != ["ok"]:
            raise MigrationError("proxion.db fails its integrity check")
        counts, objects = _db_shape(conn)
        user_version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        app_id = int(conn.execute("PRAGMA application_id").fetchone()[0])
        readable = _count_openable(conn, old_wrap) if old_wrap is not None else 0
        conn.execute("ATTACH DATABASE ? AS enc KEY ?", (str(dst), f"x'{key.hex()}'"))
        conn.execute("PRAGMA enc.secure_delete = ON")
        conn.execute("SELECT sqlcipher_export('enc')")
        # sqlcipher_export does not carry the header fields the store reads.
        conn.execute(f"PRAGMA enc.user_version = {user_version}")
        conn.execute(f"PRAGMA enc.application_id = {app_id}")
        moved = _rewrap(conn, "enc", old_wrap, new_wrap)
        conn.execute("DETACH DATABASE enc")
    finally:
        conn.close()
    _step("db-exported")

    try:
        check = _sqlcipher.connect_encrypted(dst, key)
    except _sqlcipher.WrongKeyError:
        raise MigrationError("the encrypted copy does not open") from None
    try:
        if [r[0] for r in check.execute("PRAGMA integrity_check").fetchall()] != ["ok"]:
            raise MigrationError("the encrypted copy fails its integrity check")
        got_counts, got_objects = _db_shape(check)
        if got_counts != counts or got_objects != objects:
            raise MigrationError("the encrypted copy does not match the source")
        if int(check.execute("PRAGMA user_version").fetchone()[0]) != user_version:
            raise MigrationError("the encrypted copy has another schema version")
        if moved != readable or _count_openable(check, new_wrap) < moved:
            raise MigrationError("wrapped secrets did not move to the new key")
    finally:
        check.close()
    for name in DB_SIDECARS:
        side = stage / name
        if side.exists():
            side.unlink()
    _fsync_file(dst)
    _fsync_dir(stage)
    plan.replace(DB_FILE)
    _log.info("database copied encrypted: %d tables, %d wrapped secrets moved", len(counts), moved)
    _step("db-verified")


def _stage_keys(data_dir: Path, stage: Path, dek: bytearray, plan: _Plan) -> None:
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from .keyfiles import IDENTITY_LABEL, STORE_LABEL

    for name, label in (("identity.key", IDENTITY_LABEL), ("store.key", STORE_LABEL)):
        p = data_dir / name
        if p.exists():
            raw = p.read_bytes()
            if is_sealed_file(p):
                raise MigrationError(f"{name} is already sealed")
            if name == "store.key":
                try:
                    X25519PrivateKey.from_private_bytes(raw)
                except ValueError:
                    raise MigrationError("store.key is not a valid key") from None
            gv.seal_file(stage / name, raw, dek, label)
            plan.replace(name)
        for extra in (name + ".tmp", name + ".restore"):
            plan.wipe(extra)
    _step("keys-staged")


def _stage_pod_creds(data_dir: Path, stage: Path, sealer: DataSealer, identity, plan: _Plan) -> None:
    from ._gateway_pod import POD_CREDS_LABEL, _decrypt_creds

    p = data_dir / "pod_creds.json"
    if not p.exists():
        return
    plaintext = None
    try:
        raw = json.loads(p.read_text())
        if isinstance(raw, dict) and raw.get("v") == 2:
            if identity is not None:
                plaintext = _decrypt_creds(identity, raw["enc"])
                json.loads(plaintext)
        elif isinstance(raw, dict):
            keys = ("css_url", "client_id", "client_secret", "pod_url", "webid")
            plaintext = json.dumps({k: raw[k] for k in keys if k in raw}).encode()
    except Exception:
        plaintext = None
    if plaintext is None:
        # Unreadable before, unreadable now: dropped, the user signs in again.
        _log.warning("stored pod credentials could not be read; they are dropped")
        plan.wipe("pod_creds.json")
        return
    sealer.write(stage / "pod_creds.json", plaintext, POD_CREDS_LABEL)
    plan.replace("pod_creds.json")


def _stage_outbox(data_dir: Path, stage: Path, sealer: DataSealer, plan: _Plan) -> int:
    from .outbox import Outbox

    src = data_dir / "outbox"
    files, links = _regular_files(src)
    n = 0
    for p in files:
        rel = _rel(p, data_dir)
        if p.parent == src and p.name.endswith(".json"):
            sealer.write(stage / rel, p.read_bytes(), Outbox.LABEL)
            plan.replace(rel)
            n += 1
        else:
            plan.wipe(rel)
    for p in links:
        plan.wipe(_rel(p, data_dir))
    return n


def _stage_blocklist(data_dir: Path, stage: Path, sealer: DataSealer, legacy: Optional[Path],
                     plan: _Plan) -> None:
    from .blocklist import Blocklist

    p = data_dir / "blocklist.json"
    blocked: set = set()
    found = False
    for src in [p] + ([legacy / "blocklist.json"] if legacy is not None else []):
        if src.is_file() and not src.is_symlink():
            found = True
            try:
                data = json.loads(src.read_text())
                if isinstance(data, list):
                    blocked |= {x for x in data if isinstance(x, str)}
            except Exception:
                pass
    if legacy is not None:
        for name in ("blocklist.json", "blocklist.bak", "blocklist.tmp"):
            if (legacy / name).exists() or (legacy / name).is_symlink():
                plan.wipe(name, root="legacy")
    for name in ("blocklist.bak", "blocklist.tmp"):
        plan.wipe(name)
    if not found:
        return
    if p.is_symlink():
        plan.wipe("blocklist.json", early=True)
    sealer.write(stage / "blocklist.json", json.dumps(sorted(blocked)).encode("utf-8"), Blocklist.LABEL)
    plan.replace("blocklist.json")


def _stage_stash(data_dir: Path, stage: Path, sealer: DataSealer, legacy: Optional[Path],
                 plan: _Plan) -> int:
    from .stash import STASH_LABEL

    src = data_dir / "stash"
    had_stash = src.is_dir()
    files, links = _regular_files(src)
    keys = set()
    for p in files:
        key = _rel(p, src)
        sealer.write(stage / "stash" / key, p.read_bytes(), STASH_LABEL, key)
        plan.replace("stash/" + key)
        keys.add(key)
    for p in links:
        plan.wipe(_rel(p, data_dir))
    if legacy is not None:
        lsrc = legacy / "stash"
        try:
            same = lsrc.resolve() == src.resolve()
        except OSError:
            same = True
        if not same and lsrc.is_dir() and not lsrc.is_symlink():
            lfiles, llinks = _regular_files(lsrc)
            for p in lfiles:
                key = _rel(p, lsrc)
                # The gateway imported the legacy stash only into a data dir
                # that had none; otherwise these are stale duplicates.
                if not had_stash and key not in keys:
                    sealer.write(stage / "stash" / key, p.read_bytes(), STASH_LABEL, key)
                    plan.replace("stash/" + key)
                    keys.add(key)
                plan.wipe("stash/" + key, root="legacy")
            for p in llinks:
                plan.wipe(_rel(p, legacy), root="legacy")
            plan.legacy_dirs.append("stash")
    return len(keys)


def _stage_simple(data_dir: Path, stage: Path, sealer: DataSealer, name: str, label: str,
                  plan: _Plan) -> None:
    p = data_dir / name
    if p.is_symlink():
        plan.wipe(name, early=True)
        return
    if p.is_file():
        sealer.write(stage / name, p.read_bytes(), label)
        plan.replace(name)


def _plan_leftovers(data_dir: Path, plan: _Plan) -> None:
    from .logging_config import SEALED_LOG_FILE
    from .stream_sink import _PART_NAME_RE

    files, links = _regular_files(data_dir / "logs")
    for p in files + links:
        if p.name == SEALED_LOG_FILE and is_sealed_file(p):
            continue
        plan.wipe(_rel(p, data_dir))
    dl = data_dir / "downloads"
    if dl.is_dir():
        for p in sorted(dl.iterdir()):
            if _PART_NAME_RE.match(p.name) and (p.is_file() or p.is_symlink()):
                # A plaintext part records no expected size, so it cannot
                # become a sealed part: the sender resumes from zero.
                plan.wipe(_rel(p, data_dir))
    for p in sorted(data_dir.iterdir()):
        if p.name not in _KNOWN_ROOT:
            if p.is_file() and p.name.endswith(".tmp"):
                plan.wipe(p.name)
            else:
                plan.unknown.append(p.name)


def discard_unfinished(data_dir: os.PathLike | str) -> bool:
    """Remove an uncommitted conversion (no vault yet). Returns True if one was found.

    Everything staged is sealed under a DEK whose vault never reached its real
    name, so it is deleted without overwriting.
    """
    data_dir = Path(data_dir)
    if (data_dir / gv.VAULT_FILE).exists():
        return False
    found = False
    st = stage_dir(data_dir)
    if st.exists() or st.is_symlink():
        found = True
        if st.is_symlink() or not st.is_dir():
            st.unlink()
        else:
            shutil.rmtree(st)
    j = journal_path(data_dir)
    if j.exists() or j.is_symlink():
        found = True
        j.unlink()
    if found:
        _fsync_dir(data_dir)
        _log.info("discarded an unfinished data folder conversion")
    return found


def _emit_stdout(line: str) -> None:
    print(line, flush=True)


def migrate(data_dir: os.PathLike | str, spec: gv.SlotSpec, *,
            legacy_root: Optional[Path] = None, use_default_legacy: bool = True,
            emit: Callable[[str], None] = _emit_stdout,
            vault_id: str | bytes | bytearray | None = None) -> bytearray:
    """Stage and commit the conversion of an unvaulted data dir. Returns the DEK.

    *vault_id* is passed to :func:`gateway_vault.create_vault`: the id the
    locked launcher announced, which a ``device2`` KEK is salted with.

    The caller then runs :func:`complete_pending` (the launcher does after
    every unlock) to move the staged files into place and wipe the originals.
    Raises :class:`MigrationError` with the data dir as it was (stage removed).
    """
    from .keyfiles import finish_pending_restore

    data_dir = Path(data_dir)
    if vault_id is not None:
        gv._vault_id_bytes(vault_id)  # a bad id fails before anything is touched
    if (data_dir / gv.VAULT_FILE).exists():
        raise MigrationError("a vault already exists")
    if legacy_root is None and use_default_legacy:
        legacy_root = _legacy_root()
    if legacy_root is not None:
        try:
            if legacy_root.resolve() == data_dir.resolve():
                legacy_root = None
        except OSError:
            legacy_root = None
    discard_unfinished(data_dir)
    emit(MIGRATING_LINE)
    _log.info("converting an unencrypted data folder to a vault")
    # An interrupted identity restore is settled first with the unsealed
    # protocol, exactly as an unvaulted start would.
    try:
        finish_pending_restore(data_dir, data_dir / DB_FILE)
    except Exception as exc:
        raise MigrationError("an interrupted identity restore could not be settled") from exc

    stage = stage_dir(data_dir)
    stage.mkdir(mode=0o700)
    dek = None
    sealer = None
    committed = False
    try:
        _vault, dek = gv.create_vault(stage / gv.VAULT_FILE, spec, vault_id=vault_id)
        sealer = DataSealer(dek)
        _step("vault-staged")
        identity = _load_identity(data_dir)
        old_wrap = _old_wrap_key(identity)
        plan = _Plan()
        _stage_db(data_dir, stage, dek, old_wrap, plan)
        _stage_keys(data_dir, stage, dek, plan)
        _stage_pod_creds(data_dir, stage, sealer, identity, plan)
        n_out = _stage_outbox(data_dir, stage, sealer, plan)
        _stage_blocklist(data_dir, stage, sealer, legacy_root, plan)
        n_stash = _stage_stash(data_dir, stage, sealer, legacy_root, plan)
        from .readstate import ReadState
        from .revocation import RevocationList
        _stage_simple(data_dir, stage, sealer, "readstate.json", ReadState.LABEL, plan)
        _stage_simple(data_dir, stage, sealer, "revocation.json", RevocationList.LABEL, plan)
        _plan_leftovers(data_dir, plan)
        _step("files-staged")
        _fsync_tree(stage)
        journal = {
            "v": JOURNAL_VERSION,
            "ops": plan.ops(),
            "legacy_root": str(legacy_root) if legacy_root is not None else None,
            "legacy_dirs": plan.legacy_dirs,
        }
        sealer.write(journal_path(data_dir), json.dumps(journal).encode("utf-8"), JOURNAL_LABEL)
        _step("journal-written")
        if (data_dir / gv.VAULT_FILE).exists():
            raise MigrationError("a vault appeared during the conversion")
        os.replace(stage / gv.VAULT_FILE, data_dir / gv.VAULT_FILE)
        _fsync_dir(data_dir)
        committed = True
        _log.info("conversion committed: %d outbox items, %d stash entries", n_out, n_stash)
        if plan.unknown:
            print("Proxion: these entries in the data folder are not known to the conversion and"
                  " were left as they are: " + ", ".join(plan.unknown), file=sys.stderr, flush=True)
        _step("committed")
    except Exception as exc:
        if not committed:
            if dek is not None:
                gv.zeroize(dek)
            try:
                discard_unfinished(data_dir)
            except OSError:
                pass
            if isinstance(exc, MigrationError):
                raise
            raise MigrationError("the data folder could not be converted") from exc
        raise
    finally:
        if sealer is not None:
            sealer.close()
    return dek


def _fsync_tree(root: Path) -> None:
    for dirpath, _dirnames, _filenames in os.walk(root):
        _fsync_dir(Path(dirpath))


# ── roll forward ───────────────────────────────────────────────────────────


def _read_journal(data_dir: Path, dek) -> dict:
    sealer = DataSealer(dek)
    try:
        journal = json.loads(sealer.read(journal_path(data_dir), JOURNAL_LABEL))
    except (gv.VaultError, ValueError):
        raise MigrationError("the conversion journal cannot be opened") from None
    finally:
        sealer.close()
    if not isinstance(journal, dict) or journal.get("v") != JOURNAL_VERSION:
        raise MigrationError("the conversion journal is not understood")
    ops = journal.get("ops")
    if not isinstance(ops, list):
        raise MigrationError("the conversion journal is not understood")
    for op in ops:
        if not isinstance(op, dict) or op.get("op") not in ("replace", "wipe"):
            raise MigrationError("the conversion journal is not understood")
        _safe_rel(op.get("path"))
        if op["op"] == "wipe" and op.get("root") not in ("data", "legacy"):
            raise MigrationError("the conversion journal is not understood")
    legacy = journal.get("legacy_root")
    if legacy is not None and not isinstance(legacy, str):
        raise MigrationError("the conversion journal is not understood")
    for rel in journal.get("legacy_dirs") or []:
        _safe_rel(rel)
    return journal


def complete_pending(data_dir: os.PathLike | str, dek, *,
                     emit: Callable[[str], None] = _emit_stdout) -> bool:
    """Finish a committed conversion. Returns True if there was one.

    Idempotent: each step can be repeated after a crash. Raises
    :class:`MigrationError` when the journal does not open under ``dek``.
    """
    data_dir = Path(data_dir)
    jpath = journal_path(data_dir)
    if not (jpath.exists() or jpath.is_symlink()):
        return False
    if not (data_dir / gv.VAULT_FILE).exists():
        raise MigrationError("a conversion journal without a vault")
    journal = _read_journal(data_dir, dek)
    stage = stage_dir(data_dir)
    legacy = Path(journal["legacy_root"]) if journal.get("legacy_root") else None
    for i, op in enumerate(journal["ops"]):
        if op["op"] == "replace":
            src = _under(stage, op["path"])
            dst = _under(data_dir, op["path"])
            if src.is_file() and not src.is_symlink():
                if dst.is_symlink():
                    dst.unlink()
                elif dst.is_file():
                    overwrite_file(dst)
                    _step(f"op{i}-overwritten")
                dst.parent.mkdir(parents=True, exist_ok=True)
                os.replace(src, dst)
                _fsync_dir(dst.parent)
        else:
            root = data_dir if op.get("root") == "data" else legacy
            if root is not None:
                wipe_file(_under(root, op["path"]))
        _step(f"op{i}")
    if stage.is_dir() and not stage.is_symlink():
        leftover, _links = _regular_files(stage)
        shutil.rmtree(stage)
        if leftover:
            _log.warning("conversion stage held %d unexpected files", len(leftover))
    elif stage.is_symlink():
        stage.unlink()
    if legacy is not None:
        for rel in journal.get("legacy_dirs") or []:
            d = _under(legacy, rel)
            files, links = _regular_files(d)
            for p in files + links:
                wipe_file(p)
            if d.is_dir() and not d.is_symlink():
                shutil.rmtree(d, ignore_errors=True)
    _step("stage-removed")
    jpath.unlink()
    _fsync_dir(data_dir)
    _log.info("data folder conversion finished")
    print(NOTICE, file=sys.stderr, flush=True)
    if detect_fde(data_dir) is False:
        print(FDE_OFF_NOTICE, file=sys.stderr, flush=True)
        emit(FDE_OFF_LINE)
    emit(MIGRATED_LINE)
    return True


# ── full-disk encryption ───────────────────────────────────────────────────


def _linux_dev_has_crypt(dev: Path, depth: int = 0) -> bool:
    if depth > 16:
        return False
    try:
        uuid = (dev / "dm" / "uuid").read_text().strip()
    except OSError:
        uuid = ""
    if uuid.startswith("CRYPT-"):
        return True
    slaves = dev / "slaves"
    if slaves.is_dir():
        for s in slaves.iterdir():
            if _linux_dev_has_crypt(s.resolve(), depth + 1):
                return True
    if (dev / "partition").exists():
        return _linux_dev_has_crypt(dev.parent, depth + 1)
    return False


def _linux_mount_source(path: Path) -> Optional[str]:
    """The device the filesystem holding ``path`` was mounted from."""
    best, source = -1, None
    target = str(path)
    with open("/proc/self/mountinfo", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            left, sep, right = line.partition(" - ")
            if not sep:
                continue
            fields = left.split()
            if len(fields) < 5:
                continue
            mnt = fields[4].replace("\\040", " ")
            if target == mnt or target.startswith(mnt.rstrip("/") + "/"):
                if len(mnt) > best:
                    parts = right.split()
                    best, source = len(mnt), (parts[1] if len(parts) > 1 else None)
    return source


def _linux_fde(path: Path) -> Optional[bool]:
    st = os.stat(path)
    dev = st.st_dev
    if os.major(dev) == 0:
        # btrfs, overlay, tmpfs, network: find the backing device, if any.
        source = _linux_mount_source(path.resolve())
        if not source or not source.startswith("/dev/"):
            return None
        sst = os.stat(source)
        if not stat.S_ISBLK(sst.st_mode):
            return None
        dev = sst.st_rdev
    sysdev = Path(f"/sys/dev/block/{os.major(dev)}:{os.minor(dev)}")
    if not sysdev.exists():
        return None
    return _linux_dev_has_crypt(sysdev.resolve())


def _run(cmd: list[str], timeout: float = 10.0) -> str:
    kwargs = {}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False, **kwargs)
    return (out.stdout or "") + (out.stderr or "")


def detect_fde(path: os.PathLike | str) -> Optional[bool]:
    """True/False when full-disk encryption for ``path`` is known on or off, else None.

    Cheap checks only (Linux: dm-crypt in the block device stack; macOS:
    ``fdesetup status``; Windows: ``manage-bde -status``). Never raises.
    """
    try:
        path = Path(path)
        if sys.platform.startswith("linux"):
            return _linux_fde(path)
        if sys.platform == "darwin":
            out = _run(["fdesetup", "status"])
            if "FileVault is On" in out:
                return True
            if "FileVault is Off" in out:
                return False
            return None
        if os.name == "nt":
            drive = path.resolve().drive
            if not drive:
                return None
            out = _run(["manage-bde", "-status", drive])
            if "Protection On" in out:
                return True
            if "Protection Off" in out:
                return False
            return None
    except Exception:
        return None
    return None


__all__ = [
    "MigrationError", "migrate", "complete_pending", "discard_unfinished", "detect_fde",
    "overwrite_file", "wipe_file", "stage_dir", "journal_path",
    "MIGRATING_LINE", "MIGRATED_LINE", "FDE_OFF_LINE", "NOTICE",
]
