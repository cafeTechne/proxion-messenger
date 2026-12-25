"""SQLCipher driver checks: raw key, WAL, FTS5, RETURNING, no plaintext at rest."""
import os
import sqlite3

import pytest

from proxion_messenger_core._store import _sqlcipher as sc

if os.environ.get("PROXION_REQUIRE_SQLCIPHER") == "1":
    def test_sqlcipher_present_when_required():
        assert sc.available(), "PROXION_REQUIRE_SQLCIPHER=1 but sqlcipher3 is not importable"

pytestmark = pytest.mark.skipif(not sc.available(), reason="sqlcipher3 not installed")

KEY = bytes(range(32))
MARKER = "PLAINTEXT_MARKER_9f3a1c"


def _read(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except FileNotFoundError:
        return b""


def test_roundtrip_and_cipher_version(tmp_path):
    p = tmp_path / "a.db"
    c = sc.connect_encrypted(p, KEY)
    assert c.execute("PRAGMA cipher_version").fetchone()[0]
    assert c.execute("PRAGMA journal_mode = WAL").fetchone()[0] == "wal"
    c.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)")
    c.execute("INSERT INTO t(v) VALUES (?)", ("hello",))
    c.commit()
    c.close()
    c = sc.connect_encrypted(p, KEY)
    assert c.execute("SELECT v FROM t").fetchone()[0] == "hello"
    c.close()


def test_plaintext_absent_from_db_and_wal(tmp_path):
    p = tmp_path / "a.db"
    c = sc.connect_encrypted(p, KEY)
    c.execute("PRAGMA journal_mode = WAL")
    c.execute("PRAGMA wal_autocheckpoint = 0")
    c.execute("CREATE TABLE t(v TEXT)")
    c.execute("INSERT INTO t VALUES (?)", (MARKER,))
    c.commit()
    wal = _read(str(p) + "-wal")
    assert wal, "expected data in the -wal file"
    assert MARKER.encode() not in wal
    assert MARKER.encode() not in _read(p)
    c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    assert MARKER.encode() not in _read(p)
    assert not _read(p).startswith(b"SQLite format 3")
    c.close()


def test_wrong_key_fails_closed(tmp_path, capfd):
    p = tmp_path / "a.db"
    c = sc.connect_encrypted(p, KEY)
    c.execute("CREATE TABLE t(v)")
    c.commit()
    c.close()
    with pytest.raises(sc.WrongKeyError):
        sc.connect_encrypted(p, bytes(32))
    assert "hmac check failed" not in capfd.readouterr().err


def test_plain_sqlite_cannot_open(tmp_path):
    p = tmp_path / "a.db"
    c = sc.connect_encrypted(p, KEY)
    c.execute("CREATE TABLE t(v)")
    c.commit()
    c.close()
    plain = sqlite3.connect(p)
    with pytest.raises(sqlite3.DatabaseError):
        plain.execute("SELECT * FROM sqlite_master").fetchall()
    plain.close()


def test_bad_key_length():
    with pytest.raises(ValueError):
        sc.connect_encrypted("x.db", b"short")


def test_fts5(tmp_path):
    c = sc.connect_encrypted(tmp_path / "a.db", KEY)
    c.execute("CREATE VIRTUAL TABLE f USING fts5(body)")
    c.executemany("INSERT INTO f(body) VALUES (?)", [("the quick brown fox",), ("lazy dog",)])
    rows = c.execute("SELECT body FROM f WHERE f MATCH ?", ("quick",)).fetchall()
    assert rows == [("the quick brown fox",)]
    c.close()


def test_returning_upsert(tmp_path):
    c = sc.connect_encrypted(tmp_path / "a.db", KEY)
    c.execute("CREATE TABLE t(k TEXT PRIMARY KEY, n INTEGER)")
    sql = ("INSERT INTO t(k, n) VALUES (?, 1) "
           "ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n")
    assert c.execute(sql, ("a",)).fetchone()[0] == 1
    assert c.execute(sql, ("a",)).fetchone()[0] == 2
    c.close()


def test_secure_delete_pragmas_on(tmp_path):
    c = sc.connect_encrypted(tmp_path / "a.db", KEY)
    assert c.execute("PRAGMA secure_delete").fetchone()[0] == 1
    assert c.execute("PRAGMA temp_store").fetchone()[0] == 2
    assert c.execute("PRAGMA cipher_memory_security").fetchone()[0] in (1, "1")
    c.close()


def _decrypted_pages(path, key, page_size=4096, reserve=80):
    """Decrypt SQLCipher 4 pages (AES-256-CBC, raw key) to inspect freed-page content."""
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    raw = _read(path)
    out = b""
    for n in range(len(raw) // page_size):
        page = raw[n * page_size:(n + 1) * page_size]
        iv = page[page_size - reserve:page_size - reserve + 16]
        start = 16 if n == 0 else 0
        body = page[start:page_size - reserve]
        dec = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
        out += dec.update(body) + dec.finalize()
    return out


def _delete_and_checkpoint(path, secure):
    c = sc.connect_encrypted(path, KEY)
    c.execute(f"PRAGMA secure_delete = {'ON' if secure else 'OFF'}")
    c.execute("PRAGMA journal_mode = WAL")
    c.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)")
    c.execute("INSERT INTO t(v) VALUES (?)", (MARKER,))
    c.execute("INSERT INTO t(v) VALUES ('keep')")
    c.commit()
    c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    c.execute("DELETE FROM t WHERE v = ?", (MARKER,))
    c.commit()
    c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    c.close()


def test_secure_delete_scrubs_deleted_row(tmp_path):
    on, off = tmp_path / "on.db", tmp_path / "off.db"
    _delete_and_checkpoint(on, secure=True)
    _delete_and_checkpoint(off, secure=False)
    # Control: the decryption helper sees the stale row when secure_delete is off.
    assert MARKER.encode() in _decrypted_pages(off, KEY)
    assert MARKER.encode() not in _decrypted_pages(on, KEY)
