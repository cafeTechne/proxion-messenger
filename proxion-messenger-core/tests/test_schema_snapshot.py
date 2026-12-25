"""A fresh store's schema matches tests/schema_snapshot.json.

This replaces the per-migration "table exists" tests: any migration that adds,
drops or changes a table, column or index changes the snapshot. After a
deliberate schema change, regenerate it with

    PROXION_UPDATE_SCHEMA_SNAPSHOT=1 pytest tests/test_schema_snapshot.py

and review the diff with the migration.
"""
import json
import os
from proxion_messenger_core._store import _sqlite
from pathlib import Path

from proxion_messenger_core.local_store import LocalStore

SNAPSHOT = Path(__file__).with_name("schema_snapshot.json")


def _schema(db_path: str) -> dict:
    conn = _sqlite.connect(db_path)
    try:
        tables = {}
        for (name,) in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ):
            cols = conn.execute(f"PRAGMA table_info('{name}')").fetchall()
            tables[name] = [
                f"{c[1]} {c[2] or ''}{' NOT NULL' if c[3] else ''}{' PK' if c[5] else ''}".strip()
                for c in cols
            ]
        indexes = {}
        for name, tbl in conn.execute(
            "SELECT name, tbl_name FROM sqlite_master WHERE type='index' "
            "AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ):
            cols = [r[2] for r in conn.execute(f"PRAGMA index_info('{name}')")]
            indexes[name] = f"{tbl}({', '.join(c or '<expr>' for c in cols)})"
        triggers = sorted(r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger'"))
        version = conn.execute("SELECT version FROM schema_version").fetchone()[0]
    finally:
        conn.close()
    return {"schema_version": LocalStore._SCHEMA_VERSION, "db_version": version,
            "tables": tables, "indexes": indexes, "triggers": triggers}


def test_fresh_schema_matches_snapshot(tmp_path):
    db = str(tmp_path / "fresh.db")
    LocalStore(db)
    got = _schema(db)
    if os.environ.get("PROXION_UPDATE_SCHEMA_SNAPSHOT") == "1":
        SNAPSHOT.write_text(json.dumps(got, indent=1, sort_keys=True) + "\n")
    want = json.loads(SNAPSHOT.read_text())
    assert got["schema_version"] == want["schema_version"], "bump the snapshot with the migration"
    missing = sorted(set(want["tables"]) - set(got["tables"]))
    extra = sorted(set(got["tables"]) - set(want["tables"]))
    assert not missing and not extra, f"tables missing {missing}, unexpected {extra}"
    for name, cols in want["tables"].items():
        assert got["tables"][name] == cols, f"columns of {name} changed"
    assert got["indexes"] == want["indexes"]
    assert got["triggers"] == want["triggers"]
    assert got["db_version"] == got["schema_version"], "migrations did not reach _SCHEMA_VERSION"
