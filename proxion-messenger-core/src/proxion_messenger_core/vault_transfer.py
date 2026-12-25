"""Moving a data dir to a new machine: the launcher's export and import steps (D12).

The desktop app drives a move with stdin commands (never HTTP); the bundle
format is :mod:`transfer_bundle`, the security key work is in the app.

Old machine, unlocked gateway::

    export-transfer <device2 KEK> <transfer KEK> <header> [<out path>]

All arguments are unpadded base64url; ``header`` is the canonical header
JSON of :class:`transfer_bundle.BundleHeader` (the app made the resident
credential and derived the transfer KEK over this header's vault and bundle
ids). The device2 KEK must open the live vault to the running DEK, which
proves App Lock and the keychain secret are both present. The spool must be
drained. Then the gateway stops (listeners closed, database checkpointed and
closed), a sealed ``moved-out`` marker is written, the bundle is written
(``PROXION_EXPORTED <bundle_id>``) and the launcher exits. A data dir with
the marker never starts again (``PROXION_GATEWAY_ERROR moved_out``). The
marker is written before the bundle, so a crash during the export fails
closed; a clean failure removes it (``PROXION_EXPORT_FAILED <reason>``).

New machine, locked gateway that announced ``LOCKED init <vault_id>``::

    import-transfer <bundle path> <transfer KEK> <device2 KEK>

The device2 KEK is derived over the announced vault id. The bundle is
opened into ``.import/`` and re-encrypted there under a fresh DEK with one
``device2`` slot and the announced vault id (:func:`vault_rekey.rotate_data_key`).
``transfer-pending.json`` (bundle id, credential id and relying party id,
nothing secret) is added, a journal listing the staged entries is written,
and renaming the staged vault into the data dir commits. The rest is moved
in after the commit, and again by :func:`recover_import` at every start
until done. A crash before the commit leaves an empty new data dir (the
stage is removed at the next start); a crash after it leaves the committed
import. ``PROXION_IMPORTED <bundle_id>`` follows the commit.

While ``transfer-pending.json`` exists the gateway does not go online: after
unlock it prints ``PROXION_TRANSFER_PENDING <bundle_id>`` and waits for::

    transfer-confirm-deleted <bundle_id>

which the app sends only after it deleted the credential from the security
key and checked twice that it is gone. There is no other way past the gate:
if the key is lost before that, the imported data dir cannot finish, and
the only way out is to wipe it and start fresh (user decision, D12).
"""
from __future__ import annotations

import base64
import binascii
import hmac
import json
import logging
import os
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional

from . import gateway_vault as gv
from . import transfer_bundle as tb
from . import vault_migrate as vm
from . import vault_rekey as vr

_log = logging.getLogger(__name__)

VERB_EXPORT = "export-transfer"
VERB_IMPORT = "import-transfer"
VERB_CONFIRM = "transfer-confirm-deleted"

MOVED_OUT_FILE = "moved-out"
MOVED_OUT_LABEL = "moved-out"
PENDING_FILE = "transfer-pending.json"
IMPORT_STAGE = ".import"
IMPORT_JOURNAL = "import.journal"
TRANSFER_RP_ID = "proxion-transfer"

EXPORTED_LINE = "PROXION_EXPORTED"
EXPORT_FAILED_LINE = "PROXION_EXPORT_FAILED"
IMPORTING_LINE = "PROXION_IMPORTING"
IMPORTED_LINE = "PROXION_IMPORTED"
IMPORT_FAILED_LINE = "PROXION_IMPORT_FAILED"
PENDING_LINE = "PROXION_TRANSFER_PENDING"
CONFIRMED_LINE = "PROXION_TRANSFER_CONFIRMED"
CONFIRM_FAILED_LINE = "PROXION_TRANSFER_CONFIRM_FAILED"

# The app makes the header right before it sends it.
MAX_HEADER_SKEW_S = 3600
_MAX_ARG = 16 * 1024
_MAX_PATH_BYTES = 4096

# Entries a data dir may hold and still count as fresh for an import: the
# locked launcher makes a TLS cert before the vault exists.
_FRESH_OK = frozenset({"tls"})


class TransferRefused(Exception):
    """An export or import was refused. ``reason`` is the status line word."""

    def __init__(self, reason: str, detail: str = ""):
        super().__init__(detail or reason)
        self.reason = reason


class ImportIncompleteError(Exception):
    """A committed import could not be finished; the data is not opened."""


# Tests set this to stop an import at a named step, as a crash would.
_step_hook: Optional[Callable[[str], None]] = None


def _step(name: str) -> None:
    if _step_hook is not None:
        _step_hook(name)


def moved_out_path(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / MOVED_OUT_FILE


def pending_path(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / PENDING_FILE


def is_moved_out(data_dir: os.PathLike | str) -> bool:
    p = moved_out_path(data_dir)
    return p.exists() or p.is_symlink()


def has_pending(data_dir: os.PathLike | str) -> bool:
    p = pending_path(data_dir)
    return p.exists() or p.is_symlink()


# ── commands ───────────────────────────────────────────────────────────────


def _b64u_decode(text: str) -> bytearray | None:
    if not text or len(text) > _MAX_ARG:
        return None
    if any(c in text for c in "=+/"):
        return None
    try:
        return bytearray(base64.urlsafe_b64decode(text + "=" * (-len(text) % 4)))
    except (binascii.Error, ValueError):
        return None


def _key_arg(text: str) -> bytearray | None:
    raw = _b64u_decode(text)
    if raw is not None and len(raw) != gv.KEY_LEN:
        gv.zeroize(raw)
        return None
    return raw


def _path_arg(text: str) -> Path | None:
    raw = _b64u_decode(text)
    if raw is None or not 1 <= len(raw) <= _MAX_PATH_BYTES:
        return None
    try:
        s = bytes(raw).decode("utf-8")
    except UnicodeDecodeError:
        return None
    if "\x00" in s:
        return None
    p = Path(s)
    return p if p.is_absolute() else None


@dataclass
class ExportCommand:
    device2_kek: bytearray = field(repr=False)
    transfer_kek: bytearray = field(repr=False)
    header: tb.BundleHeader
    out_path: Optional[Path] = None

    def wipe(self) -> None:
        gv.zeroize(self.device2_kek)
        gv.zeroize(self.transfer_kek)


@dataclass
class ImportCommand:
    bundle_path: Path
    transfer_kek: bytearray = field(repr=False)
    device2_kek: bytearray = field(repr=False)

    def wipe(self) -> None:
        gv.zeroize(self.device2_kek)
        gv.zeroize(self.transfer_kek)


def _verb(line: str) -> str:
    if not isinstance(line, str):
        return ""
    parts = line.strip().split(None, 1)
    return parts[0] if parts else ""


def is_export_line(line: str) -> bool:
    return _verb(line) == VERB_EXPORT


def is_import_line(line: str) -> bool:
    return _verb(line) == VERB_IMPORT


def is_confirm_line(line: str) -> bool:
    return _verb(line) == VERB_CONFIRM


def parse_export(line: str) -> ExportCommand | None:
    """An ``export-transfer`` line, or None. The header must parse strictly."""
    parts = line.strip().split() if isinstance(line, str) else []
    if len(parts) not in (4, 5) or parts[0] != VERB_EXPORT:
        return None
    d2, tk = _key_arg(parts[1]), _key_arg(parts[2])
    header_raw = _b64u_decode(parts[3])
    out = _path_arg(parts[4]) if len(parts) == 5 else None
    header = None
    if header_raw is not None:
        try:
            header = tb._parse_header(bytes(header_raw))
        except tb.TransferBundleError:
            header = None
    if d2 is None or tk is None or header is None or (len(parts) == 5 and out is None):
        gv.zeroize(d2)
        gv.zeroize(tk)
        return None
    return ExportCommand(device2_kek=d2, transfer_kek=tk, header=header, out_path=out)


def parse_import(line: str) -> ImportCommand | None:
    parts = line.strip().split() if isinstance(line, str) else []
    if len(parts) != 4 or parts[0] != VERB_IMPORT:
        return None
    path, tk, d2 = _path_arg(parts[1]), _key_arg(parts[2]), _key_arg(parts[3])
    if path is None or tk is None or d2 is None:
        gv.zeroize(d2)
        gv.zeroize(tk)
        return None
    return ImportCommand(bundle_path=path, transfer_kek=tk, device2_kek=d2)


def parse_confirm(line: str) -> str | None:
    """The bundle id (b64u text) of a ``transfer-confirm-deleted`` line, or None."""
    parts = line.strip().split() if isinstance(line, str) else []
    if len(parts) != 2 or parts[0] != VERB_CONFIRM:
        return None
    raw = _b64u_decode(parts[1])
    if raw is None or len(raw) != gv.BUNDLE_ID_LEN:
        return None
    return gv._b64u(raw)


# ── export (old machine) ───────────────────────────────────────────────────


def default_out_path(data_dir: os.PathLike | str, header: tb.BundleHeader) -> Path:
    """Next to the data dir, never inside it."""
    d = Path(data_dir).resolve()
    return d.parent / f"proxion-{gv._b64u(header.bundle_id)}{tb.SUFFIX}"


def _inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def check_export(data_dir: os.PathLike | str, dek: bytes | bytearray, cmd: ExportCommand,
                 *, now: Optional[float] = None) -> Path:
    """Refuse an export that cannot go ahead; return where the bundle goes.

    Raises :class:`TransferRefused` with one of ``wrong_key`` (the device2 KEK
    does not open the vault to the running DEK), ``bad_header``, ``out_path``,
    ``busy`` (an unfinished conversion or rotation) or ``spool_not_drained``.
    Changes nothing.
    """
    data_dir = Path(data_dir)
    path = data_dir / gv.VAULT_FILE
    try:
        live = gv.open_vault(path, kek=cmd.device2_kek, kind=gv.KIND_DEVICE2)
    except (gv.VaultError, gv.VaultPolicyError):
        raise TransferRefused("wrong_key") from None
    try:
        if not hmac.compare_digest(bytes(live), bytes(dek)):
            raise TransferRefused("wrong_key")
    finally:
        gv.zeroize(live)
    vault = gv.read_vault(path)
    h = cmd.header
    current = time.time() if now is None else now
    if (gv._vault_id_bytes(vault.vault_id) != h.vault_id or h.rp_id != TRANSFER_RP_ID
            or abs(current - h.created) > MAX_HEADER_SKEW_S):
        raise TransferRefused("bad_header")
    out = cmd.out_path or default_out_path(data_dir, h)
    if (out.exists() or out.is_symlink() or not out.parent.is_dir() or _inside(out, data_dir)
            or not out.name.endswith(tb.SUFFIX)):
        raise TransferRefused("out_path")
    if (vm.journal_path(data_dir).exists() or vm.stage_dir(data_dir).exists()
            or vr.pending(data_dir) is not None or is_moved_out(data_dir)):
        raise TransferRefused("busy")
    if vr.spool_items(data_dir):
        raise TransferRefused("spool_not_drained")
    return out


def _checkpoint_db(data_dir: Path, dek) -> None:
    from ._store import _sqlcipher
    from .data_seal import sqlcipher_key
    db = data_dir / vm.DB_FILE
    if not db.exists():
        return
    key = sqlcipher_key(dek)
    try:
        conn = _sqlcipher.connect_encrypted(db, key)
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        finally:
            conn.close()
    finally:
        gv.zeroize(key)
    for side in ("proxion.db-wal", "proxion.db-journal"):
        p = data_dir / side
        if p.exists() and p.stat().st_size == 0:
            p.unlink()


def _write_marker(data_dir: Path, dek, header: tb.BundleHeader) -> None:
    from .data_seal import DataSealer
    doc = {"bundle_id": gv._b64u(header.bundle_id), "created": int(time.time()), "v": 1}
    sealer = DataSealer(dek)
    try:
        sealer.write(moved_out_path(data_dir), gv._canonical(doc), MOVED_OUT_LABEL)
    finally:
        sealer.close()
    gv._fsync_dir(data_dir)


def export_data_dir(data_dir: os.PathLike | str, dek: bytes | bytearray, cmd: ExportCommand,
                    out_path: Path) -> tb.ExportResult:
    """Write the moved-out marker, then the bundle. The gateway must be stopped.

    On failure the marker is removed again and :class:`TransferRefused`
    (``exists`` or ``failed``) is raised; the data dir is as it was.
    """
    data_dir = Path(data_dir)
    _write_marker(data_dir, dek, cmd.header)
    try:
        _checkpoint_db(data_dir, dek)
        return tb.write_bundle(data_dir, dek, cmd.transfer_kek, cmd.header, out_path)
    except BaseException as exc:
        try:
            moved_out_path(data_dir).unlink()
            gv._fsync_dir(data_dir)
        except OSError:
            pass
        if isinstance(exc, tb.TransferBundleError) and "overwrite" in str(exc):
            raise TransferRefused("out_path", str(exc)) from None
        if isinstance(exc, Exception):
            _log.error("export failed: %s", type(exc).__name__)
            raise TransferRefused("failed", str(exc)) from None
        raise


# ── import (new machine) ───────────────────────────────────────────────────


def stage_dir(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / IMPORT_STAGE


def journal_path(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / IMPORT_JOURNAL


@dataclass
class ImportResult:
    dek: bytearray = field(repr=False)
    bundle_id: str
    files: int


def _is_fresh(data_dir: Path) -> bool:
    if not data_dir.exists():
        return True
    if data_dir.is_symlink() or not data_dir.is_dir():
        return False
    for p in data_dir.iterdir():
        if p.name in _FRESH_OK and p.is_dir() and not p.is_symlink():
            continue
        if gv._TMP_RE.match(p.name):
            continue
        return False
    return True


def _remove_tree(p: Path) -> None:
    if p.is_symlink() or (p.exists() and not p.is_dir()):
        p.unlink()
    elif p.exists():
        shutil.rmtree(p)


def _safe_entry(name: object) -> str:
    if (type(name) is not str or not name or "/" in name or "\\" in name or name in (".", "..")
            or name in (gv.VAULT_FILE, IMPORT_STAGE, IMPORT_JOURNAL) or "\x00" in name):
        raise ImportIncompleteError("the import journal is not understood")
    return name


def _read_journal(data_dir: Path) -> list[str]:
    try:
        doc = json.loads(gv._read_limited(journal_path(data_dir), 1024 * 1024))
    except (OSError, ValueError, gv.VaultError):
        raise ImportIncompleteError("the import journal cannot be read") from None
    if not isinstance(doc, dict) or doc.get("v") != 1 or not isinstance(doc.get("entries"), list):
        raise ImportIncompleteError("the import journal is not understood")
    return [_safe_entry(n) for n in doc["entries"]]


def recover_import(data_dir: os.PathLike | str) -> Optional[str]:
    """Settle an interrupted import. Run at every start, before anything else.

    Returns None (nothing found), ``"discarded"`` (uncommitted: the stage is
    gone and the data dir is as fresh as before) or ``"finished"``
    (committed: the staged entries were moved in). Raises
    :class:`ImportIncompleteError` when a committed import cannot be
    finished; nothing is opened then.
    """
    data_dir = Path(data_dir)
    st, j = stage_dir(data_dir), journal_path(data_dir)
    has_journal = j.exists() or j.is_symlink()
    if not has_journal:
        if st.exists() or st.is_symlink():
            _remove_tree(st)
            gv._fsync_dir(data_dir)
            _log.info("discarded an unfinished import")
            return "discarded"
        return None
    staged_vault = st / gv.VAULT_FILE
    live_vault = data_dir / gv.VAULT_FILE
    if staged_vault.exists() and not live_vault.exists():
        # Not committed: nothing is moved before the vault, so dropping the
        # stage and the journal leaves the fresh data dir.
        _remove_tree(st)
        j.unlink()
        gv._fsync_dir(data_dir)
        _log.info("discarded an uncommitted import")
        return "discarded"
    if not live_vault.exists() or staged_vault.exists():
        raise ImportIncompleteError("the import is in a state it cannot be finished from")
    for name in _read_journal(data_dir):
        src, dst = st / name, data_dir / name
        if not (src.exists() or src.is_symlink()):
            continue  # moved before the crash
        if dst.exists() or dst.is_symlink():
            raise ImportIncompleteError(f"{name} is already in the data folder")
        gv._retry_sharing(os.replace, src, dst)
        gv._fsync_dir(data_dir)
        _step(f"moved:{name}")
    if st.exists() or st.is_symlink():
        _remove_tree(st)
    j.unlink()
    gv._fsync_dir(data_dir)
    _log.info("import finished")
    return "finished"


def _write_pending(stage: Path, header: tb.BundleHeader) -> None:
    doc = {"bundle_id": gv._b64u(header.bundle_id), "cred": gv._b64u(header.credential_id),
           "rp_id": header.rp_id, "v": 1}
    gv._atomic_write(stage / PENDING_FILE, gv._canonical(doc))


def import_bundle(data_dir: os.PathLike | str, cmd: ImportCommand, *, vault_id: bytes,
                  now: Optional[float] = None) -> ImportResult:
    """Import a bundle into a fresh data dir under a new DEK and ``vault_id``.

    Raises :class:`TransferRefused` (``not_fresh``, ``bundle``, ``expired``,
    ``failed``) with the data dir as fresh as it was. Wipes nothing the
    caller passed except through ``cmd.wipe()``, which the caller does.
    """
    data_dir = Path(data_dir)
    recover_import(data_dir)
    if not _is_fresh(data_dir):
        raise TransferRefused("not_fresh")
    bundle = cmd.bundle_path
    if _inside(bundle, data_dir) or not bundle.is_file():
        raise TransferRefused("bundle")
    data_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(data_dir, 0o700)
    except OSError:
        pass
    stage = stage_dir(data_dir)
    opened = None
    committed = False
    try:
        try:
            opened = tb.open_bundle(bundle, cmd.transfer_kek, now, stage)
        except tb.BundleExpiredError:
            raise TransferRefused("expired") from None
        except tb.TransferBundleError:
            raise TransferRefused("bundle") from None
        header = opened.header
        if header.rp_id != TRANSFER_RP_ID:
            raise TransferRefused("bundle")
        _step("opened")
        try:
            rotated = vr.rotate_data_key(stage, opened.dek, gv.device2_slot(cmd.device2_kek),
                                         vault_id=vault_id)
        except (vr.RekeyError, gv.VaultError, gv.VaultPolicyError) as exc:
            raise TransferRefused("failed", str(exc)) from None
        gv.zeroize(opened.dek)
        dek = rotated.dek
        try:
            _step("rotated")
            _write_pending(stage, header)
            _step("pending-written")
            entries = sorted(p.name for p in stage.iterdir() if p.name != gv.VAULT_FILE)
            vr._fsync_tree(stage)
            gv._atomic_write(journal_path(data_dir), gv._canonical({"entries": entries, "v": 1}))
            _step("journal-written")
            gv._retry_sharing(os.replace, stage / gv.VAULT_FILE, data_dir / gv.VAULT_FILE)
            gv._fsync_dir(data_dir)
            committed = True
            _step("committed")
            try:
                recover_import(data_dir)
            except (OSError, ImportIncompleteError) as exc:
                # Committed: the launcher finishes it before opening the data.
                _log.error("moving the imported files in failed: %s", exc)
        except BaseException:
            if not committed:
                gv.zeroize(dek)
            raise
        return ImportResult(dek=dek, bundle_id=gv._b64u(header.bundle_id), files=len(opened.files))
    except Exception as exc:
        if not committed:
            try:
                recover_import(data_dir)
            except (OSError, ImportIncompleteError):
                pass
            if isinstance(exc, TransferRefused):
                raise
            raise TransferRefused("failed", str(exc)) from None
        raise
    finally:
        if opened is not None:
            gv.zeroize(opened.dek)


# ── the pending gate (new machine) ─────────────────────────────────────────


def read_pending(data_dir: os.PathLike | str) -> Optional[dict]:
    """The pending transfer, or None. An unreadable file still blocks.

    The returned dict has ``bundle_id`` (None when the file cannot be read:
    no confirm can match it then), ``cred`` and ``rp_id``.
    """
    p = pending_path(data_dir)
    if not (p.exists() or p.is_symlink()):
        return None
    try:
        doc = json.loads(gv._read_limited(p, 64 * 1024))
        if (isinstance(doc, dict) and doc.get("v") == 1 and parse_confirm(
                f"{VERB_CONFIRM} {doc.get('bundle_id')}") == doc.get("bundle_id")):
            return {"bundle_id": doc["bundle_id"], "cred": doc.get("cred"), "rp_id": doc.get("rp_id")}
    except (OSError, ValueError, gv.VaultError, TypeError):
        pass
    return {"bundle_id": None, "cred": None, "rp_id": None}


def confirm_deleted(data_dir: os.PathLike | str, bundle_id: str) -> bool:
    """Lift the gate for ``bundle_id``. False (nothing changed) on any mismatch."""
    pending = read_pending(data_dir)
    if pending is None or pending["bundle_id"] is None or type(bundle_id) is not str:
        return False
    if not hmac.compare_digest(pending["bundle_id"].encode("ascii"), bundle_id.encode("ascii", "replace")):
        return False
    pending_path(data_dir).unlink()
    gv._fsync_dir(Path(data_dir))
    _log.info("transfer finished: the security key credential was deleted")
    return True


__all__ = [
    "VERB_EXPORT", "VERB_IMPORT", "VERB_CONFIRM", "MOVED_OUT_FILE", "PENDING_FILE",
    "EXPORTED_LINE", "EXPORT_FAILED_LINE", "IMPORTING_LINE", "IMPORTED_LINE", "IMPORT_FAILED_LINE",
    "PENDING_LINE", "CONFIRMED_LINE", "CONFIRM_FAILED_LINE",
    "TransferRefused", "ImportIncompleteError", "ExportCommand", "ImportCommand", "ImportResult",
    "parse_export", "parse_import", "parse_confirm", "is_export_line", "is_import_line",
    "is_confirm_line", "check_export", "export_data_dir", "default_out_path",
    "import_bundle", "recover_import", "read_pending", "confirm_deleted", "is_moved_out", "has_pending",
]
