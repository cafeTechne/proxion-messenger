"""One place that opens the store's SQLite database.

Without a key this is the stdlib ``sqlite3`` driver, exactly as before. With a
32-byte key it is SQLCipher (``sqlcipher3``): the key pragmas run first on every
connection, so pooled and per-thread connections are all keyed. A key with no
SQLCipher driver is an error, never a silent fall back to plaintext.

The two drivers raise unrelated exception classes, so the store catches the
tuples exported here (``OperationalError`` and friends) instead of the stdlib
names. Call sites use ``_sqlite.connect`` through the module so one patch point
covers every connection.
"""
from __future__ import annotations

import sqlite3

from . import _sqlcipher
from ._sqlcipher import WrongKeyError

__all__ = [
    "connect",
    "WrongKeyError",
    "Error",
    "DatabaseError",
    "OperationalError",
    "IntegrityError",
    "ProgrammingError",
]


def _cipher_module():
    try:
        return _sqlcipher._module()
    except ImportError:
        return None


_cipher = _cipher_module()


def _both(name: str) -> tuple[type[BaseException], ...]:
    classes: list[type[BaseException]] = [getattr(sqlite3, name)]
    if _cipher is not None:
        classes.append(getattr(_cipher, name))
    return tuple(classes)


Error = _both("Error")
DatabaseError = _both("DatabaseError")
OperationalError = _both("OperationalError")
IntegrityError = _both("IntegrityError")
ProgrammingError = _both("ProgrammingError")


def row_class(conn):
    """The ``Row`` factory that matches ``conn``'s driver."""
    if _cipher is not None and isinstance(conn, _cipher.Connection):
        return _cipher.Row
    return sqlite3.Row


def connect(path, key: "bytes | bytearray | None" = None, *, wal: bool = False, **kwargs):
    """Open the database at ``path``, encrypted when ``key`` is given.

    ``kwargs`` go to the driver's ``connect`` (``check_same_thread``,
    ``timeout``). ``wal`` switches the connection to WAL journaling after the
    key is applied. Raises WrongKeyError when ``key`` does not open the file.
    """
    if key is None:
        conn = sqlite3.connect(str(path), **kwargs)
    else:
        if _cipher is None:
            raise RuntimeError("a database key was given but the SQLCipher driver is not installed")
        conn = _sqlcipher.connect_encrypted(path, key, **kwargs)
    if wal:
        try:
            conn.execute("PRAGMA journal_mode=WAL")
        except BaseException:
            conn.close()
            raise
    return conn
