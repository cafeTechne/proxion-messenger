"""Sealing for the files the gateway writes under its data directory.

When the gateway is given a vault data key (DEK, see :mod:`gateway_vault`),
every side file it writes (outbox items, blocklist, stash entries, pod
credentials, read state, revocations) goes through :class:`DataSealer`:
the bytes are AES-256-GCM sealed with ``gateway_vault.seal_bytes`` under a
per-kind label, and the payload is prefixed with a binding name (normally
the file name) that is checked on open, so one sealed file cannot be
swapped in for another of the same kind.

Without a DEK the callers keep their plaintext code paths unchanged.

The DEK also yields the SQLCipher key and the LocalStore wrap key, which
replace the keys formerly derived from ``identity.key``.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

from . import gateway_vault as gv

SQLCIPHER_SUBKEY = "sqlcipher"
LOCALSTORE_WRAP_SUBKEY = "localstore-wrap-v1"

_BIND_MAX = 1024
_SEAL_FAILED = "sealed file cannot be opened"


def sqlcipher_key(dek: bytes | bytearray) -> bytes:
    """The SQLCipher raw key for the store, ``subkey(dek, "sqlcipher")``."""
    return bytes(gv.subkey(dek, SQLCIPHER_SUBKEY))


def localstore_wrap_key(dek: bytes | bytearray) -> bytes:
    """The LocalStore secret wrap key when a DEK is present (identity-independent)."""
    return bytes(gv.subkey(dek, LOCALSTORE_WRAP_SUBKEY))


def is_sealed_blob(data: bytes) -> bool:
    return isinstance(data, (bytes, bytearray)) and bytes(data[:4]) == gv.SEALED_MAGIC


def is_sealed_file(path: str | os.PathLike) -> bool:
    try:
        with open(path, "rb") as fh:
            return is_sealed_blob(fh.read(4))
    except OSError:
        return False


def _bind_bytes(bind: str) -> bytes:
    raw = bind.encode("utf-8")
    if len(raw) > _BIND_MAX:
        raise ValueError("binding name too long")
    return len(raw).to_bytes(2, "big") + raw


class DataSealer:
    """Seals and opens data-dir files under one DEK. Holds its own copy of the key."""

    def __init__(self, dek: bytes | bytearray):
        if not isinstance(dek, (bytes, bytearray)) or len(dek) != gv.KEY_LEN:
            raise ValueError("DEK must be 32 bytes")
        self._dek = bytearray(dek)

    @classmethod
    def maybe(cls, dek: Optional[bytes | bytearray]) -> Optional["DataSealer"]:
        return cls(dek) if dek else None

    @property
    def dek(self) -> bytearray:
        return self._dek

    def subkey(self, label: str) -> bytearray:
        return gv.subkey(self._dek, label)

    def seal(self, data: bytes, label: str, bind: str) -> bytes:
        return gv.seal_bytes(_bind_bytes(bind) + bytes(data), self._dek, label)

    def open(self, blob: bytes, label: str, bind: str) -> bytes:
        plain = gv.open_bytes(blob, self._dek, label)
        want = _bind_bytes(bind)
        if plain[:len(want)] != want:
            raise gv.VaultError(_SEAL_FAILED)
        return plain[len(want):]

    def write(self, path: str | os.PathLike, data: bytes, label: str, bind: Optional[str] = None) -> None:
        """Seal ``data`` to ``path`` atomically (0600). ``bind`` defaults to the file name."""
        path = Path(path)
        gv._atomic_write(path, self.seal(data, label, bind if bind is not None else path.name))

    def read(self, path: str | os.PathLike, label: str, bind: Optional[str] = None) -> bytes:
        """Open a sealed file. Missing, plaintext, tampered or misbound: VaultError."""
        path = Path(path)
        try:
            with open(path, "rb") as fh:
                blob = fh.read()
        except OSError:
            raise gv.VaultError(_SEAL_FAILED) from None
        return self.open(blob, label, bind if bind is not None else path.name)

    def close(self) -> None:
        gv.zeroize(self._dek)


__all__ = [
    "DataSealer", "sqlcipher_key", "localstore_wrap_key", "is_sealed_blob", "is_sealed_file",
    "SQLCIPHER_SUBKEY", "LOCALSTORE_WRAP_SUBKEY",
]
