"""LocalStore private keys are encrypted at rest with a wrap key derived from
the unlocked identity (C1-REDESIGN).

A keyless store keeps the historical raw behaviour; a keyed store wraps every
private-key column in an AES-256-GCM envelope. Legacy raw rows stay readable and
are re-wrapped on the next write.
"""
import os
from proxion_messenger_core._store import _sqlite
from proxion_messenger_core.local_store import LocalStore
from proxion_messenger_core.persist import AgentState


def _raw_column(db_path: str, table: str, column: str, where: str = "") -> str:
    conn = _sqlite.connect(db_path)
    try:
        row = conn.execute(f"SELECT {column} FROM {table} {where}").fetchone()
    finally:
        conn.close()
    return row[0] if row else None


DID = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"


# ---------------------------------------------------------------------------
# Keyed store: owner_devices.did_wrapped (the WRAPPED_SECRET_COLUMNS entry)
# ---------------------------------------------------------------------------

def test_owner_device_did_wrapped_and_roundtrip(tmp_path):
    db = str(tmp_path / "keyed.db")
    store = LocalStore(db, db_wrap_key=os.urandom(32))
    assert store.add_owner_device(DID, "local")

    stored = _raw_column(db, "owner_devices", "did_wrapped")
    assert stored.startswith("{")
    assert DID not in stored
    assert [d["did"] for d in store.list_owner_devices()] == [DID]


def test_raw_row_ignored_by_keyed_store(tmp_path):
    # Only the store writes owner rows, so a raw one was put there by hand.
    db = str(tmp_path / "keyed.db")
    store = LocalStore(db, db_wrap_key=os.urandom(32))
    conn = _sqlite.connect(db)
    conn.execute("INSERT INTO owner_devices (did_wrapped, via, added_at) VALUES (?, '', 0)", (DID,))
    conn.commit()
    conn.close()
    assert store.list_owner_devices() == []


def test_rewrap_secrets_skips_raw_owner_row_on_keyed_store(tmp_path):
    db = str(tmp_path / "keyed.db")
    key1 = os.urandom(32)
    key2 = os.urandom(32)
    store = LocalStore(db, db_wrap_key=key1)
    conn = _sqlite.connect(db)
    conn.execute("INSERT INTO owner_devices (did_wrapped, via, added_at) VALUES (?, '', 0)", (DID,))
    conn.commit()
    conn.close()

    assert store.rewrap_secrets(key2) == 0
    assert _raw_column(db, "owner_devices", "did_wrapped") == DID
    assert store.list_owner_devices() == []


# ---------------------------------------------------------------------------
# Keyless store: raw storage, no envelope
# ---------------------------------------------------------------------------

def test_keyless_store_stays_raw(tmp_path):
    db = str(tmp_path / "keyless.db")
    store = LocalStore(db)  # no db_wrap_key
    store.add_owner_device(DID)
    assert _raw_column(db, "owner_devices", "did_wrapped") == DID
    assert [d["did"] for d in store.list_owner_devices()] == [DID]


# ---------------------------------------------------------------------------
# Wrong wrap key does not silently return wrong bytes
# ---------------------------------------------------------------------------

def test_wrong_wrap_key_fails_to_unwrap(tmp_path):
    db = str(tmp_path / "keyed.db")
    LocalStore(db, db_wrap_key=os.urandom(32)).add_owner_device(DID)
    assert LocalStore(db, db_wrap_key=os.urandom(32)).list_owner_devices() == []


def test_wrapped_row_unreadable_without_key(tmp_path):
    db = str(tmp_path / "keyed.db")
    LocalStore(db, db_wrap_key=os.urandom(32)).add_owner_device(DID)
    keyless = LocalStore(db)  # misconfiguration: envelope present, no key
    assert keyless.list_owner_devices() == []


# ---------------------------------------------------------------------------
# AgentState.db_wrap_key derivation
# ---------------------------------------------------------------------------

def test_db_wrap_key_deterministic_and_per_identity():
    a = AgentState.generate()
    k1 = a.db_wrap_key()
    k2 = a.db_wrap_key()
    assert isinstance(k1, bytes) and len(k1) == 32
    assert k1 == k2  # stable across calls

    b = AgentState.generate()
    assert b.db_wrap_key() != k1  # differs for a different identity


def test_db_wrap_key_survives_store_key_rotation():
    # The wrap key is bound to the identity key, not the store key, so a routine
    # store-key rotation must NOT change it (else every wrapped row would orphan).
    a = AgentState.generate()
    before = a.db_wrap_key()
    a.rotate_store_key()
    assert a.db_wrap_key() == before
