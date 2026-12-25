"""SQLCipher driver glue: open an encrypted database with a raw 32-byte key."""
from __future__ import annotations

import importlib


def _module():
    return importlib.import_module("sqlcipher3.dbapi2")


def available() -> bool:
    """True when the sqlcipher3 driver can be imported."""
    try:
        _module()
    except ImportError:
        return False
    return True


class WrongKeyError(Exception):
    """The key does not open this database (or the file is not a database)."""


def connect_encrypted(path, key: bytes, **kwargs):
    """Open (or create) the SQLCipher database at ``path`` with a raw 32-byte key.

    The key is passed as a raw hex key, so SQLCipher skips its passphrase KDF.
    Raises WrongKeyError when the key does not decrypt the file.
    """
    if not isinstance(key, (bytes, bytearray)) or len(key) != 32:
        raise ValueError("key must be 32 bytes")
    mod = _module()
    conn = mod.connect(str(path), **kwargs)
    try:
        # Silence SQLCipher's own stderr logging before the first keyed read.
        conn.execute("PRAGMA cipher_log_level = NONE")
        conn.execute(f"PRAGMA key = \"x'{bytes(key).hex()}'\"")
        conn.execute("PRAGMA cipher_memory_security = ON")
        conn.execute("PRAGMA secure_delete = ON")
        conn.execute("PRAGMA temp_store = MEMORY")
        try:
            conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
        except mod.DatabaseError as exc:
            raise WrongKeyError("wrong key or not an encrypted database") from exc
    except BaseException:
        conn.close()
        raise
    return conn
