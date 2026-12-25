"""A table-rebuild migration whose copy fails keeps the data and the version."""
import pytest

from proxion_messenger_core._store import _sqlite
from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))


def test_failed_rebuild_preserves_data_and_version(store):
    conn = _sqlite.connect(store.db_path)
    conn.row_factory = _sqlite.row_class(conn)
    conn.execute("CREATE TABLE t_src (x INTEGER)")
    conn.execute("INSERT INTO t_src (x) VALUES (1),(2),(3)")
    conn.execute("CREATE TABLE _ver (v INTEGER)")
    conn.execute("INSERT INTO _ver (v) VALUES (100)")
    conn.commit()

    bad = {
        "rebuild": "t_src",
        "temp": "t_tmp",
        "pre": [
            "DROP TABLE IF EXISTS t_tmp",
            "CREATE TABLE t_tmp (x INTEGER)",
        ],
        # Copies nothing, so the row-count check fails.
        "copy": "INSERT INTO t_tmp (x) SELECT x FROM t_src WHERE 0",
        "post": [],
    }

    # Mirror the migration engine's transaction + version-advance shape.
    raised = False
    try:
        with conn:
            store._run_rebuild_migration(conn, bad)
            conn.execute("UPDATE _ver SET v = 101")
    except RuntimeError:
        raised = True

    assert raised  # copy mismatch surfaced, not swallowed
    # Version never advanced past the failed migration.
    assert conn.execute("SELECT v FROM _ver").fetchone()[0] == 100
    # Original table was not dropped and keeps every row.
    rows = [r[0] for r in conn.execute("SELECT x FROM t_src ORDER BY x").fetchall()]
    assert rows == [1, 2, 3]
    conn.close()
