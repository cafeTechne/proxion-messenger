"""LocalStore with a SQLCipher key: nothing readable at rest, wrong key fails closed."""
import os
import sqlite3

import pytest

from proxion_messenger_core._store import _sqlcipher, _sqlite
from proxion_messenger_core.local_store import LocalStore


TEST_DB_KEY_MODE = os.environ.get("PROXION_TEST_DB_KEY") == "1"
needs_cipher = pytest.mark.skipif(not _sqlcipher.available(), reason="sqlcipher3 not installed")

MARKER = "STORE_PLAINTEXT_MARKER_51c7e2"


def _read(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except FileNotFoundError:
        return b""


def _save(store, text, i=0):
    store.save_message(f"m{i}", "room-1", "room", "did:a", "Alice " + MARKER, text,
                       f"2026-01-01T00:00:{i:02d}+00:00")


@needs_cipher
def test_keyed_store_leaves_no_plaintext_in_db_or_wal(tmp_path):
    db = tmp_path / "s.db"
    store = LocalStore(str(db), db_key=os.urandom(32))
    _save(store, "hello " + MARKER)
    store.save_room("r1", "Room " + MARKER, "code-" + MARKER, None, "none")
    assert store.get_messages("room-1", limit=10)[0]["content"] == "hello " + MARKER

    wal = _read(str(db) + "-wal")
    assert wal, "expected the write to sit in the -wal file"
    for blob in (wal, _read(db)):
        assert MARKER.encode() not in blob
    assert not _read(db).startswith(b"SQLite format 3")

    store.checkpoint()
    assert MARKER.encode() not in _read(db)
    assert MARKER.encode() not in _read(str(db) + "-wal")
    store.close()


@needs_cipher
def test_keyed_store_reopens_with_its_key(tmp_path):
    db = str(tmp_path / "s.db")
    key = os.urandom(32)
    store = LocalStore(db, db_key=key)
    _save(store, "persisted")
    store.close()
    again = LocalStore(db, db_key=key)
    assert [m["content"] for m in again.get_messages("room-1", limit=10)] == ["persisted"]
    again.close()


@needs_cipher
def test_wrong_key_fails_closed(tmp_path):
    db = str(tmp_path / "s.db")
    store = LocalStore(db, db_key=os.urandom(32))
    _save(store, "secret")
    store.checkpoint()
    store.close()
    with pytest.raises(_sqlite.WrongKeyError):
        LocalStore(db, db_key=os.urandom(32))


@needs_cipher
def test_keyed_store_is_not_readable_as_plain_sqlite(tmp_path):
    db = str(tmp_path / "s.db")
    store = LocalStore(db, db_key=os.urandom(32))
    _save(store, "secret")
    store.checkpoint()
    store.close()
    plain = sqlite3.connect(db)
    with pytest.raises(sqlite3.DatabaseError):
        plain.execute("SELECT * FROM messages").fetchall()
    plain.close()


@needs_cipher
def test_key_on_a_plaintext_db_fails_closed(tmp_path):
    db = str(tmp_path / "s.db")
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE t(v)")
    conn.commit()
    conn.close()
    with pytest.raises(_sqlite.WrongKeyError):
        LocalStore(db, db_key=os.urandom(32))


@needs_cipher
def test_every_pooled_connection_is_keyed(tmp_path):
    import threading

    db = str(tmp_path / "s.db")
    store = LocalStore(db, db_key=os.urandom(32))
    errors = []

    def work(i):
        try:
            _save(store, f"t{i}", i)
            store.get_messages("room-1", limit=50)
        except Exception as exc:  # pragma: no cover - surfaced below
            errors.append(exc)

    threads = [threading.Thread(target=work, args=(i,)) for i in range(1, 6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert len(store.get_messages("room-1", limit=50)) == 5
    # Rows come back with the driver's own Row type, so mapping access works.
    with store._conn() as conn:
        row = conn.execute("SELECT content FROM messages LIMIT 1").fetchone()
    assert row["content"].startswith("t")
    store.close()


@needs_cipher
def test_store_exception_tuples_catch_both_drivers():
    import sqlcipher3.dbapi2 as cipher

    for name in ("Error", "DatabaseError", "OperationalError", "IntegrityError", "ProgrammingError"):
        classes = getattr(_sqlite, name)
        assert getattr(sqlite3, name) in classes
        assert getattr(cipher, name) in classes


def test_key_without_driver_never_falls_back(monkeypatch, tmp_path):
    monkeypatch.setattr(_sqlite, "_cipher", None)
    connect = getattr(_sqlite.connect, "original", _sqlite.connect)  # skip the keyed-run wrapper
    with pytest.raises(RuntimeError):
        connect(tmp_path / "x.db", os.urandom(32))
    assert not (tmp_path / "x.db").exists()


@pytest.mark.skipif(TEST_DB_KEY_MODE, reason="checks the unkeyed path; the keyed run encrypts every store")
def test_unkeyed_store_is_plain_sqlite_as_before(tmp_path):
    db = str(tmp_path / "s.db")
    store = LocalStore(db)
    _save(store, "hello " + MARKER)
    store.checkpoint()
    store.close()
    assert _read(db).startswith(b"SQLite format 3")
    plain = sqlite3.connect(db)
    plain.row_factory = sqlite3.Row
    row = plain.execute("SELECT content FROM messages").fetchone()
    assert row["content"] == "hello " + MARKER
    assert plain.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    plain.close()
    again = LocalStore(db)
    assert again.get_messages("room-1", limit=10)[0]["content"] == "hello " + MARKER
    again.close()
