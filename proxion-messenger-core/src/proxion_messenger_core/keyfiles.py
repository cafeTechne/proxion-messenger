"""On-disk gateway identity: raw ``identity.key`` (Ed25519) and ``store.key`` (X25519).

These are the files run_gateway.py (the Tauri sidecar entry) loads at startup.
POST /restore writes them through :func:`persist_restored_keys` so a restored
identity survives a restart.

Restore has to change two things that cannot be committed together: the key
files and the LocalStore rows wrapped with a key derived from the identity. The
order is:

1. write the new keys next to the live ones as ``*.key.restore`` (fsynced),
2. re-wrap the LocalStore secrets in one SQLite transaction (the commit point),
3. rename ``identity.key.restore`` then ``store.key.restore`` over the live files.

If the process dies part way, :func:`finish_pending_restore` (called by the
launchers before loading keys) checks whether the database transaction
committed and either completes the renames or discards the pending files.

With a vault data key (``vault_dek``) both key files, and their pending
copies, are sealed with ``gateway_vault.seal_file`` under the labels
``identity`` and ``store``. The LocalStore wrap key then comes from the DEK,
not the identity, so a restore re-wraps nothing and the database cannot mark
the commit point. A sealed marker file, ``restore.commit``, holding the new
identity's public key does instead:

1. write the sealed ``*.key.restore`` files,
2. write the sealed ``restore.commit`` marker (the commit point),
3. rename the pending files over the live ones, then remove the marker.

A plaintext key file found while a DEK is given is refused rather than
adopted: an attacker who can write the data dir must not be able to plant an
identity. Converting an unsealed data dir is the migration step's job.
"""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Optional

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat

logger = logging.getLogger(__name__)

IDENTITY_KEY_FILE = "identity.key"
STORE_KEY_FILE = "store.key"
_PENDING_SUFFIX = ".restore"
RESTORE_COMMIT_FILE = "restore.commit"
IDENTITY_LABEL = "identity"
STORE_LABEL = "store"
RESTORE_COMMIT_LABEL = "restore-commit"
_LABELS = {IDENTITY_KEY_FILE: IDENTITY_LABEL, STORE_KEY_FILE: STORE_LABEL}


class UnsealedKeyFileError(RuntimeError):
    """A key file is plaintext although a vault data key was supplied."""


def _raw(key) -> bytes:
    return key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())


def _fsync_dir(path: Path) -> None:
    """Persist a rename on POSIX. Windows cannot open a directory; skip there."""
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


def write_key_file(path: Path, data: bytes) -> None:
    """Write a private key file owner-only (0600 on POSIX), fully flushed.

    Writes go to a ``.tmp`` sibling first and are renamed into place, so a
    reader never sees a truncated key.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    try:
        os.chmod(tmp, 0o600)  # in case the file pre-existed with wider perms
    except OSError:
        pass
    os.replace(tmp, path)
    _fsync_dir(path.parent)


def _label_for(path: Path) -> str:
    name = path.name
    if name.endswith(_PENDING_SUFFIX):
        name = name[: -len(_PENDING_SUFFIX)]
    return _LABELS[name]


def _write_key(path: Path, data: bytes, vault_dek) -> None:
    if vault_dek is None:
        write_key_file(path, data)
    else:
        from .gateway_vault import seal_file
        seal_file(path, data, vault_dek, _label_for(Path(path)))


def _read_key(path: Path, vault_dek) -> bytes:
    """Raw key bytes; with a DEK the file must be sealed (VaultError otherwise)."""
    path = Path(path)
    if vault_dek is None:
        return path.read_bytes()
    from .data_seal import is_sealed_file
    from .gateway_vault import open_file
    if path.exists() and not is_sealed_file(path):
        raise UnsealedKeyFileError(f"{path.name} is not sealed; migrate the data dir first")
    return open_file(path, vault_dek, _label_for(path))


def load_or_create_raw_key(key_path: Path, key_cls, generate_fn, vault_dek=None):
    key_path = Path(key_path)
    if key_path.exists():
        return key_cls.from_private_bytes(_read_key(key_path, vault_dek))
    key = generate_fn()
    _write_key(key_path, _raw(key), vault_dek)
    return key


def load_or_create_agent_keys(data_dir: Path, db_path: Optional[Path] = None,
                              db_key: Optional[bytes] = None, vault_dek=None):
    """Return (identity_key, store_key) for ``data_dir``, creating them on first run.

    Completes or discards an interrupted restore first. ``db_key`` is the
    SQLCipher key of an encrypted store (None for plain SQLite). With
    ``vault_dek`` the key files are sealed and, unless ``db_key`` is given,
    the SQLCipher key is ``subkey(vault_dek, "sqlcipher")``.
    """
    data_dir = Path(data_dir)
    if vault_dek is not None and db_key is None:
        from .data_seal import sqlcipher_key
        db_key = sqlcipher_key(vault_dek)
    finish_pending_restore(data_dir, db_path or (data_dir / "proxion.db"), db_key=db_key,
                           vault_dek=vault_dek)
    identity = load_or_create_raw_key(
        data_dir / IDENTITY_KEY_FILE, Ed25519PrivateKey, Ed25519PrivateKey.generate, vault_dek)
    store = load_or_create_raw_key(
        data_dir / STORE_KEY_FILE, X25519PrivateKey, X25519PrivateKey.generate, vault_dek)
    return identity, store


def _pending(data_dir: Path, name: str) -> Path:
    return data_dir / (name + _PENDING_SUFFIX)


def _unlink_quiet(*paths: Path) -> None:
    for p in paths:
        try:
            p.unlink()
        except OSError:
            pass


def _identity_pub(identity_raw: bytes) -> bytes:
    from cryptography.hazmat.primitives.serialization import PublicFormat
    return Ed25519PrivateKey.from_private_bytes(identity_raw).public_key().public_bytes(
        Encoding.Raw, PublicFormat.Raw)


def persist_restored_keys(data_dir: Path, agent, store=None, vault_dek=None) -> None:
    """Make ``agent``'s keys the identity that ``data_dir`` loads on restart.

    ``store`` is the gateway's LocalStore (or None). Without a DEK its wrapped
    secrets are re-wrapped for the new identity in the same step, and its
    in-memory wrap key is switched so later writes use the new key. With a
    DEK the wrap key does not depend on the identity, so the store is left
    alone and the sealed commit marker is the commit point.
    """
    data_dir = Path(data_dir)
    pend_id = _pending(data_dir, IDENTITY_KEY_FILE)
    pend_store = _pending(data_dir, STORE_KEY_FILE)
    marker = data_dir / RESTORE_COMMIT_FILE
    id_raw = _raw(agent.identity_key)
    _write_key(pend_id, id_raw, vault_dek)
    _write_key(pend_store, _raw(agent.store_key), vault_dek)
    try:
        if vault_dek is None:
            if store is not None:
                store.rewrap_secrets(agent.db_wrap_key())
        else:
            from .gateway_vault import seal_file
            seal_file(marker, _identity_pub(id_raw), vault_dek, RESTORE_COMMIT_LABEL)
    except BaseException:
        # store first: a lone identity pending file is always discarded.
        _unlink_quiet(pend_store, pend_id)
        raise
    os.replace(pend_id, data_dir / IDENTITY_KEY_FILE)
    os.replace(pend_store, data_dir / STORE_KEY_FILE)
    _fsync_dir(data_dir)
    if vault_dek is not None:
        _unlink_quiet(marker)
        _fsync_dir(data_dir)


def _db_committed_for(db_path: Path, wrap_key: bytes, db_key: Optional[bytes] = None) -> bool:
    """True when the database's wrapped secrets belong to ``wrap_key``.

    Re-wrapping is one transaction, so any envelope that opens with the new
    key proves it committed. (Rows that were already unreadable before the
    restore are left as they were, so a failure alone proves nothing unless
    no row opens.) A database with no wrapped rows has nothing that
    could become unreadable, so the new identity is safe to adopt.
    """
    from ._store import _sqlite
    from ._store._base import WRAPPED_SECRET_COLUMNS
    from .key_envelope import decrypt_key_bundle

    if not Path(db_path).exists():
        return True
    saw_envelope = False
    conn = _sqlite.connect(db_path, db_key)
    try:
        for table, column in WRAPPED_SECRET_COLUMNS:
            try:
                rows = conn.execute(
                    f"SELECT {column} FROM {table} WHERE {column} LIKE '{{%'"
                ).fetchall()
            except _sqlite.Error:
                continue
            for (value,) in rows:
                try:
                    env = json.loads(value)
                except Exception:
                    continue
                if not isinstance(env, dict) or "ciphertext_b64" not in env:
                    continue
                try:
                    decrypt_key_bundle(env, wrap_key)
                    return True
                except Exception:
                    saw_envelope = True
        return not saw_envelope
    finally:
        conn.close()


def _finish_sealed_restore(data_dir: Path, vault_dek) -> None:
    from .gateway_vault import open_file

    pend_id = _pending(data_dir, IDENTITY_KEY_FILE)
    pend_store = _pending(data_dir, STORE_KEY_FILE)
    marker = data_dir / RESTORE_COMMIT_FILE
    if not (pend_id.exists() or pend_store.exists() or marker.exists()):
        return
    live_id = data_dir / IDENTITY_KEY_FILE
    if live_id.exists():
        # A wrong DEK (or a planted plaintext key) must fail here, before any
        # pending file is judged unreadable and discarded.
        _read_key(live_id, vault_dek)
    committed_pub = None
    if marker.exists():
        try:
            committed_pub = open_file(marker, vault_dek, RESTORE_COMMIT_LABEL)
        except Exception:
            committed_pub = None
    if pend_id.exists():
        try:
            ok = (committed_pub is not None and pend_store.exists()
                  and _identity_pub(_read_key(pend_id, vault_dek)) == committed_pub)
            if ok:
                _read_key(pend_store, vault_dek)
        except Exception:
            ok = False
        if ok:
            logger.warning("Completing an interrupted identity restore")
            os.replace(pend_id, data_dir / IDENTITY_KEY_FILE)
            os.replace(pend_store, data_dir / STORE_KEY_FILE)
        else:
            logger.warning("Discarding an identity restore that did not complete")
            _unlink_quiet(pend_store, pend_id)
    elif pend_store.exists():
        # identity.key was renamed already, which happens only after the marker.
        ok = False
        if committed_pub is not None:
            try:
                ok = _identity_pub(_read_key(data_dir / IDENTITY_KEY_FILE, vault_dek)) == committed_pub
            except Exception:
                ok = False
        if ok:
            os.replace(pend_store, data_dir / STORE_KEY_FILE)
        else:
            logger.warning("Discarding a store key left by an incomplete restore")
            _unlink_quiet(pend_store)
    _fsync_dir(data_dir)
    _unlink_quiet(marker)
    _fsync_dir(data_dir)


def finish_pending_restore(data_dir: Path, db_path: Path, db_key: Optional[bytes] = None,
                           vault_dek=None) -> None:
    """Complete or roll back a restore that was interrupted before its renames."""
    from .persist import AgentState

    data_dir = Path(data_dir)
    if vault_dek is not None:
        _finish_sealed_restore(data_dir, vault_dek)
        return
    pend_id = _pending(data_dir, IDENTITY_KEY_FILE)
    pend_store = _pending(data_dir, STORE_KEY_FILE)
    if pend_id.exists():
        try:
            identity = Ed25519PrivateKey.from_private_bytes(pend_id.read_bytes())
            wrap_key = AgentState(identity_key=identity, store_key=X25519PrivateKey.generate()).db_wrap_key()
            committed = pend_store.exists() and _db_committed_for(db_path, wrap_key, db_key)
        except Exception:
            committed = False
        if committed:
            logger.warning("Completing an interrupted identity restore")
            os.replace(pend_id, data_dir / IDENTITY_KEY_FILE)
            os.replace(pend_store, data_dir / STORE_KEY_FILE)
        else:
            logger.warning("Discarding an identity restore that did not complete")
            # store first: a lone identity pending file is always discarded,
            # but a lone store pending file would be adopted.
            _unlink_quiet(pend_store, pend_id)
    elif pend_store.exists():
        # identity.key was already renamed, so the restore had committed.
        os.replace(pend_store, data_dir / STORE_KEY_FILE)
    _fsync_dir(data_dir)
