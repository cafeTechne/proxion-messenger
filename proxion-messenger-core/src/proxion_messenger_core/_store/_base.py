"""
SQLite-backed persistence for local (pod-free) relay mode.

Stores rooms, room membership, messages, display names, and DM threads so
that gateway restarts and browser reloads can fully restore session state.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
from contextlib import contextmanager

from . import _sqlite

logger = logging.getLogger(__name__)

# Every (table, column) whose value goes through _wrap_secret. Keep in sync
# with the mixins: rewrap_secrets and the restore recovery check read it.
WRAPPED_SECRET_COLUMNS: tuple[tuple[str, str], ...] = (
    ("owner_devices", "did_wrapped"),
)


_POOL_LOCK = threading.Lock()


class _ConnSlot(object):
    """One thread's connection plus its ``with`` nesting depth."""
    __slots__ = ("raw", "depth", "row_factory", "__weakref__")

    def __init__(self, raw: sqlite3.Connection):
        self.raw = raw
        self.depth = 0
        self.row_factory = _sqlite.row_class(raw)


class _PooledConn(object):
    """Handle on a thread's shared connection.

    Behaves like the per-call connection it replaces: ``with`` commits on
    success and rolls back on error (outermost block only), ``close()`` and
    dropping the handle discard a transaction that was never committed, so a
    stray uncommitted write cannot hold the write lock.
    """
    __slots__ = ("_slot",)

    def __init__(self, slot: _ConnSlot):
        object.__setattr__(self, "_slot", slot)

    @property
    def _raw(self) -> sqlite3.Connection:
        raw = self._slot.raw
        if raw is None:
            raise sqlite3.ProgrammingError("Cannot operate on a closed database.")
        return raw

    def __getattr__(self, name):
        return getattr(self._raw, name)

    def __setattr__(self, name, value):
        setattr(self._raw, name, value)

    # Defined here (not via __getattr__) so the handle stays alive for the
    # call and a one-shot ``store._conn().execute(...)`` is discarded after.
    def execute(self, *args):
        return self._raw.execute(*args)

    def executemany(self, *args):
        return self._raw.executemany(*args)

    def executescript(self, *args):
        return self._raw.executescript(*args)

    def __enter__(self):
        self._slot.depth += 1
        return self

    def __exit__(self, exc_type, exc, tb):
        slot = self._slot
        slot.depth -= 1
        if slot.depth == 0 and slot.raw is not None:
            if exc_type is None:
                slot.raw.commit()
            else:
                slot.raw.rollback()
        return False

    def _discard_open_txn(self) -> None:
        slot = self._slot
        raw = slot.raw
        if slot.depth == 0 and raw is not None and raw.in_transaction:
            try:
                raw.rollback()
            except Exception:
                pass

    def close(self) -> None:
        self._discard_open_txn()

    def __del__(self):
        try:
            self._discard_open_txn()
        except Exception:
            pass


class _StoreBase(object):
    def __init__(self, db_path: str, db_wrap_key: "bytes | None" = None,
                 db_key: "bytes | None" = None):
        self.db_path = str(db_path)
        self._db_wrap_key = db_wrap_key
        # SQLCipher key for the whole file; None keeps plain SQLite.
        self._db_key = bytes(db_key) if db_key is not None else None
        self._init_db()

    def _wrap_secret(self, raw_b64: "str | None") -> "str | None":
        """Encrypt a raw base64 secret into an envelope JSON string.

        With no wrap key configured (or an empty value) the secret is stored
        raw, preserving legacy behaviour. Otherwise it is wrapped with
        AES-256-GCM and serialised as a JSON envelope beginning with ``{``.
        """
        if not self._db_wrap_key or not raw_b64:
            return raw_b64
        from ..key_envelope import encrypt_key_bundle

        envelope = encrypt_key_bundle({"k": raw_b64}, self._db_wrap_key)
        return json.dumps(envelope)

    def _unwrap_secret(self, stored: "str | None") -> "str | None":
        """Decrypt a value previously produced by :meth:`_wrap_secret`.

        A legacy raw base64 value is returned unchanged. An envelope written
        while no wrap key is configured cannot be unwrapped: that is a
        misconfiguration, so it is logged and ``None`` is returned rather than
        raising.
        """
        if not stored:
            return stored
        if isinstance(stored, str) and stored.startswith("{"):
            try:
                obj = json.loads(stored)
            except Exception:
                return stored
            if isinstance(obj, dict) and "nonce_b64" in obj and "ciphertext_b64" in obj:
                if not self._db_wrap_key:
                    logger.warning(
                        "LocalStore secret is wrapped but no db_wrap_key is configured; cannot unwrap"
                    )
                    return None
                from ..key_envelope import decrypt_key_bundle

                try:
                    bundle = decrypt_key_bundle(obj, self._db_wrap_key)
                    return bundle.get("k")
                except Exception:
                    logger.warning("LocalStore secret failed to unwrap (wrong db_wrap_key?)")
                    return None
            return stored
        return stored

    def rewrap_secrets(self, new_key: "bytes | None") -> int:
        """Re-encrypt every wrapped secret under ``new_key`` and adopt it.

        Used when the identity (and so the derived wrap key) changes, e.g. on
        an identity restore. Runs as one transaction: either every row moves to
        the new key or none does. Legacy raw rows are wrapped on the way.
        Rows that no longer open under the current key are left untouched.
        Returns the number of values rewritten.
        """
        if not new_key:
            raise ValueError("rewrap_secrets needs a wrap key")
        from ..key_envelope import encrypt_key_bundle

        changed = 0
        conn = self._conn()
        try:
            conn.execute("BEGIN IMMEDIATE")
            for table, column in WRAPPED_SECRET_COLUMNS:
                try:
                    rows = conn.execute(
                        f"SELECT rowid, {column} FROM {table} WHERE {column} IS NOT NULL AND {column} != ''"
                    ).fetchall()
                except _sqlite.OperationalError:
                    continue  # table absent in this schema
                for row in rows:
                    stored = row[1]
                    if self._db_wrap_key and table == "owner_devices" and not stored.startswith("{"):
                        # Keyed stores ignore raw owner_devices rows as hand-inserted;
                        # never promote them into wrapped rows on rewrap.
                        continue
                    raw = self._unwrap_secret(stored)
                    if raw is None or (raw == stored and stored.startswith("{")):
                        # Unreadable under the current key (or not an
                        # envelope at all): nothing that can be moved.
                        continue
                    new_val = json.dumps(encrypt_key_bundle({"k": raw}, new_key))
                    conn.execute(f"UPDATE {table} SET {column}=? WHERE rowid=?", (new_val, row[0]))
                    changed += 1
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()
        self._db_wrap_key = new_key
        return changed

    def _conn(self) -> "_PooledConn":
        """Return this thread's connection to the store, opening it once.

        Opening a connection and setting WAL cost more than most queries, and
        the gateway makes several store calls per message, so each thread keeps
        one connection for the life of the store. ``with self._conn()`` keeps
        sqlite's commit-or-rollback semantics; nested blocks join the
        outermost transaction, which commits when it exits.
        """
        tls = self.__dict__.get("_tls")
        if tls is None:
            tls = self.__dict__.setdefault("_tls", threading.local())
        slot = getattr(tls, "slot", None)
        if slot is None or slot.raw is None:
            raw = _sqlite.connect(self.db_path, self._db_key, wal=True, check_same_thread=False)
            slot = _ConnSlot(raw)
            tls.slot = slot
            with _POOL_LOCK:
                self.__dict__.setdefault("_all_slots", []).append(slot)
        raw = slot.raw
        if slot.depth == 0:
            raw.row_factory = slot.row_factory
        return _PooledConn(slot)

    @contextmanager
    def transaction(self):
        """Group several store calls into one commit on this thread."""
        with self._conn() as conn:
            yield conn

    def close(self) -> None:
        """Close every pooled connection (each thread reopens on next use)."""
        with _POOL_LOCK:
            slots = self.__dict__.pop("_all_slots", [])
        for slot in slots:
            raw, slot.raw = slot.raw, None
            if raw is not None:
                try:
                    raw.close()
                except Exception:
                    pass
    def checkpoint(self) -> None:
        """Flush the WAL to the main database file (call before shutdown)."""
        with self._conn() as conn:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    _SCHEMA_VERSION = 82
    _integrity_ok: bool = True
    _migration_error: str = ""
    def _init_db(self) -> None:
        with self._conn() as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS schema_version (
                    version INTEGER NOT NULL
                );
            """)
            row = conn.execute("SELECT version FROM schema_version").fetchone()
            if row is None:
                conn.execute("INSERT INTO schema_version VALUES (0)")
                conn.commit()
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS rooms (
                    room_id       TEXT PRIMARY KEY,
                    name          TEXT NOT NULL,
                    code          TEXT NOT NULL UNIQUE,
                    invite_url    TEXT,
                    history_mode  TEXT NOT NULL DEFAULT 'none',
                    creator_webid TEXT NOT NULL DEFAULT '',
                    created_at    REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS room_members (
                    room_id TEXT NOT NULL,
                    webid   TEXT NOT NULL,
                    PRIMARY KEY (room_id, webid)
                );

                CREATE TABLE IF NOT EXISTS messages (
                    message_id        TEXT PRIMARY KEY,
                    thread_id         TEXT NOT NULL,
                    thread_type       TEXT NOT NULL,
                    from_webid        TEXT NOT NULL,
                    from_display_name TEXT,
                    content           TEXT NOT NULL,
                    timestamp         TEXT NOT NULL,
                    edited_at         TEXT,
                    reply_to_id       TEXT,
                    imported          INTEGER NOT NULL DEFAULT 0
                );
                -- The thread/timestamp index is created after the migrations
                -- (it needs received_at): see _ensure_query_indexes.

                CREATE TABLE IF NOT EXISTS display_names (
                    webid        TEXT PRIMARY KEY,
                    display_name TEXT NOT NULL,
                    updated_at   REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS dm_threads (
                    thread_id    TEXT PRIMARY KEY,
                    peer_webid   TEXT NOT NULL,
                    display_name TEXT,
                    owner_webid  TEXT NOT NULL DEFAULT '',
                    created_at   REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS pending_invites (
                    invitation_id  TEXT PRIMARY KEY,
                    invite_json    TEXT NOT NULL,
                    target_did     TEXT NOT NULL,
                    created_at     INTEGER NOT NULL,
                    status         TEXT NOT NULL DEFAULT 'pending'
                );

                CREATE TABLE IF NOT EXISTS pod_push_receivers (
                    pod_webid TEXT NOT NULL,
                    pod_root TEXT NOT NULL,
                    consumer TEXT NOT NULL,
                    identity TEXT NOT NULL,
                    PRIMARY KEY (pod_webid, pod_root, consumer)
                );
                CREATE TABLE IF NOT EXISTS pod_push_scans (
                    pod_webid TEXT NOT NULL,
                    pod_root TEXT NOT NULL,
                    consumer TEXT NOT NULL,
                    identity TEXT NOT NULL,
                    box_url TEXT NOT NULL,
                    seen_json TEXT NOT NULL,
                    PRIMARY KEY (pod_webid, pod_root, consumer, identity, box_url)
                );
                CREATE TABLE IF NOT EXISTS expired_push_subscriptions (
                    fingerprint TEXT PRIMARY KEY
                );
                CREATE TABLE IF NOT EXISTS friend_acceptances (
                    invitation_id TEXT PRIMARY KEY,
                    payload_json TEXT NOT NULL,
                    next_attempt REAL NOT NULL DEFAULT 0,
                    attempts INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS invite_accept_receipts (
                    invitation_id TEXT PRIMARY KEY,
                    acceptor_certificate TEXT NOT NULL,
                    relationship_id TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS reactions (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    room_id     TEXT NOT NULL,
                    message_id  TEXT NOT NULL,
                    emoji       TEXT NOT NULL,
                    sender_webid TEXT NOT NULL,
                    created_at  REAL NOT NULL DEFAULT (strftime('%s','now')),
                    UNIQUE(room_id, message_id, emoji, sender_webid)
                );
                CREATE INDEX IF NOT EXISTS idx_reactions_room ON reactions(room_id);

                CREATE TABLE IF NOT EXISTS room_roles (
                    room_id TEXT NOT NULL,
                    webid   TEXT NOT NULL,
                    role    TEXT NOT NULL DEFAULT 'member',
                    PRIMARY KEY (room_id, webid)
                );

                CREATE TABLE IF NOT EXISTS pins (
                    pin_id      TEXT PRIMARY KEY,
                    thread_id   TEXT NOT NULL,
                    message_id  TEXT NOT NULL,
                    pinned_by   TEXT NOT NULL,
                    pinned_at   REAL NOT NULL,
                    content     TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_pins_thread ON pins(thread_id);

                CREATE TABLE IF NOT EXISTS last_read (
                    webid       TEXT NOT NULL,
                    channel_id  TEXT NOT NULL,
                    last_read_ts REAL NOT NULL DEFAULT 0,
                    PRIMARY KEY (webid, channel_id)
                );

                CREATE TABLE IF NOT EXISTS relationships (
                    certificate_id  TEXT PRIMARY KEY,
                    peer_pub_hex    TEXT NOT NULL,
                    peer_did        TEXT,
                    cert_json       TEXT NOT NULL,
                    created_at      INTEGER NOT NULL,
                    expires_at      INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_rel_peer ON relationships(peer_pub_hex);

                CREATE TABLE IF NOT EXISTS scheduled_messages (
                    id          TEXT PRIMARY KEY,
                    thread_id   TEXT NOT NULL,
                    from_webid  TEXT NOT NULL,
                    content     TEXT NOT NULL,
                    send_at     REAL NOT NULL,
                    created_at  REAL NOT NULL,
                    cancelled   INTEGER DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS webhooks (
                    id           TEXT PRIMARY KEY,
                    thread_id    TEXT NOT NULL,
                    owner_webid  TEXT NOT NULL,
                    direction    TEXT NOT NULL,
                    token        TEXT NOT NULL,
                    url          TEXT,
                    bot_name     TEXT DEFAULT 'Bot',
                    created_at   REAL NOT NULL,
                    active       INTEGER DEFAULT 1
                );

                CREATE TABLE IF NOT EXISTS peer_gateways (
                    did         TEXT PRIMARY KEY,
                    gateway_url TEXT NOT NULL,
                    updated_at  REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS x25519_pubs (
                    did        TEXT PRIMARY KEY,
                    pub_b64u   TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                -- Gateway seal keys (sealed relay transport only). x25519_pubs holds
                -- browser keys registered by local accounts; older databases also
                -- cached seal keys there (migrate_seal_keys_out_of_x25519_pubs).
                CREATE TABLE IF NOT EXISTS gateway_seal_keys (
                    did        TEXT PRIMARY KEY,
                    pub_b64u   TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                -- Browser-level E2E x25519 keys learned from peers, kept SEPARATE
                -- from gateway seal keys. Conflating them breaks either sealing or
                -- content E2E. Keyed by the peer's gateway DID.
                CREATE TABLE IF NOT EXISTS e2e_keys (
                    did        TEXT PRIMARY KEY,
                    pub_b64u   TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                -- Multi-device: browser-level E2E x25519 keys per DEVICE. An
                -- account (account_did) may have several devices, each with its
                -- own E2E key; e2e_keys above holds only one per account, so DM
                -- fanout resolves per-device keys here. device_id is the device's
                -- own did:key (== account_did for the primary device).
                CREATE TABLE IF NOT EXISTS device_e2e_keys (
                    account_did TEXT NOT NULL,
                    device_id   TEXT NOT NULL,
                    pub_b64u    TEXT NOT NULL,
                    updated_at  INTEGER NOT NULL,
                    PRIMARY KEY (account_did, device_id)
                );

                -- Server-side thread mute so OFFLINE push respects a muted thread
                -- (mute is otherwise client-side localStorage the gateway can't see).
                -- mute_key is the OTHER party's webid for DMs (symmetric across the
                -- per-side cert_id asymmetry) or the room_id for rooms.
                CREATE TABLE IF NOT EXISTS thread_mutes (
                    owner_webid TEXT NOT NULL,
                    mute_key    TEXT NOT NULL,
                    updated_at  INTEGER NOT NULL,
                    PRIMARY KEY (owner_webid, mute_key)
                );

                -- Account settings shared by every device of one account (linked
                -- devices register AS the account, so owner_webid is the account
                -- identity). key is "pref:<name>" for an allowlisted setting or
                -- "mute:<thread_id>" for a muted thread.
                CREATE TABLE IF NOT EXISTS account_sync (
                    owner_webid TEXT NOT NULL,
                    key         TEXT NOT NULL,
                    value       TEXT NOT NULL,
                    updated_at  REAL NOT NULL,
                    PRIMARY KEY (owner_webid, key)
                );

                -- Per-owner blocklist: which user (owner_webid) blocked which
                -- peer (blocked_webid). Replaces the gateway-global file for the
                -- send path so one user's block no longer silences a peer for
                -- everyone. The legacy ~/.proxion/blocklist.json is kept as the
                -- union (receive path) until that path is scoped per-recipient.
                CREATE TABLE IF NOT EXISTS blocks (
                    owner_webid   TEXT NOT NULL,
                    blocked_webid TEXT NOT NULL,
                    created_at    INTEGER NOT NULL,
                    PRIMARY KEY (owner_webid, blocked_webid)
                );

                -- Per-DM disappearing-message timer (ms). DM thread ids aren't
                -- in the rooms table, so set_room_disappear_timer's UPDATE rooms
                -- was a silent no-op for DMs (timers never survived restart).
                CREATE TABLE IF NOT EXISTS dm_disappear_timers (
                    thread_id TEXT PRIMARY KEY,
                    ms        INTEGER NOT NULL
                );

                -- When a thread's disappearing timer was turned on (room or DM).
                -- Only messages sent from then on expire; no row means the timer
                -- predates this table and applies to every message, as before.
                CREATE TABLE IF NOT EXISTS disappear_timer_since (
                    thread_id TEXT PRIMARY KEY,
                    since     TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS pending_relays (
                    id              TEXT PRIMARY KEY,
                    to_webid        TEXT NOT NULL,
                    to_gateway_url  TEXT NOT NULL,
                    payload_json    TEXT NOT NULL,
                    created_at      REAL NOT NULL,
                    attempt_count   INTEGER NOT NULL DEFAULT 0,
                    last_attempt_at REAL,
                    status          TEXT NOT NULL DEFAULT 'pending'
                );
                CREATE INDEX IF NOT EXISTS idx_pending_relays_status
                    ON pending_relays(status, last_attempt_at);

                -- Per-destination-gateway reachability health (R94). Lets the
                -- sender's "queued, will retry" surface say *how long* a peer
                -- gateway has been unreachable ("offline since ...") instead of
                -- a generic pending state. down_since holds the start of the
                -- current outage and is cleared on the next success.
                CREATE TABLE IF NOT EXISTS peer_gateway_health (
                    gateway_url          TEXT PRIMARY KEY,
                    consecutive_failures INTEGER NOT NULL DEFAULT 0,
                    last_success_at      REAL,
                    last_failure_at      REAL,
                    last_error           TEXT,
                    down_since           REAL
                );

                CREATE TABLE IF NOT EXISTS revocations (
                    cert_id    TEXT PRIMARY KEY,
                    peer_did   TEXT NOT NULL,
                    revoked_at REAL NOT NULL
                );

                -- Room file attachments, keyed by the file message they belong
                -- to, so a file outlives the live event (history, reload, late
                -- joiners). Rooms only: E2E DM files are never stored here.
                -- Rows go with their message (delete, disappearing expiry, room
                -- delete). Created here rather than in a migration: there is no
                -- data to carry over and CREATE IF NOT EXISTS runs on every open.
                CREATE TABLE IF NOT EXISTS message_files (
                    message_id TEXT PRIMARY KEY,
                    thread_id  TEXT NOT NULL,
                    filename   TEXT NOT NULL,
                    mime_type  TEXT NOT NULL,
                    size       INTEGER NOT NULL,
                    width      INTEGER,
                    height     INTEGER,
                    spoiler    INTEGER NOT NULL DEFAULT 0,
                    data       BLOB NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_message_files_thread
                    ON message_files(thread_id);

                CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
                USING fts5(
                    message_id UNINDEXED,
                    thread_id  UNINDEXED,
                    content,
                    from_webid UNINDEXED,
                    from_display_name,
                    timestamp UNINDEXED,
                    content='messages',
                    content_rowid='rowid'
                );

                CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
                    INSERT INTO messages_fts(rowid, message_id, thread_id, content, from_webid, from_display_name, timestamp)
                    VALUES (new.rowid, new.message_id, new.thread_id, new.content, new.from_webid, new.from_display_name, new.timestamp);
                END;

                CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
                    INSERT INTO messages_fts(messages_fts, rowid, message_id, thread_id, content, from_webid, from_display_name, timestamp)
                    VALUES ('delete', old.rowid, old.message_id, old.thread_id, old.content, old.from_webid, old.from_display_name, old.timestamp);
                END;

                -- An edit must drop the old tokens before indexing the new
                -- ones. Without this the index kept edited-out text, and the
                -- delete trigger then passed the new text, leaving the old
                -- tokens behind for whatever row reused the rowid.
                CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
                    INSERT INTO messages_fts(messages_fts, rowid, message_id, thread_id, content, from_webid, from_display_name, timestamp)
                    VALUES ('delete', old.rowid, old.message_id, old.thread_id, old.content, old.from_webid, old.from_display_name, old.timestamp);
                    INSERT INTO messages_fts(rowid, message_id, thread_id, content, from_webid, from_display_name, timestamp)
                    VALUES (new.rowid, new.message_id, new.thread_id, new.content, new.from_webid, new.from_display_name, new.timestamp);
                END;
            """)
            self._run_migrations(conn)
    # Indexes for hot lookups, created on every start (idempotent) rather than
    # as a numbered migration. Each pairs with a query that otherwise scans or
    # sorts in a temp b-tree: rooms an account is in, an owner's DM list, the
    # inbound-webhook lookup, and every history page (ordered by timestamp then
    # received_at).
    _QUERY_INDEXES = (
        "CREATE INDEX IF NOT EXISTS idx_room_members_webid ON room_members(webid)",
        "CREATE INDEX IF NOT EXISTS idx_dm_threads_owner_created ON dm_threads(owner_webid, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_webhooks_thread_dir ON webhooks(thread_id, direction)",
        "CREATE INDEX IF NOT EXISTS idx_msg_thread_ts_recv ON messages(thread_id, timestamp, received_at)",
    )

    def _ensure_query_indexes(self, conn: "sqlite3.Connection") -> None:
        for stmt in self._QUERY_INDEXES:
            try:
                with conn:
                    conn.execute(stmt)
            except Exception as exc:
                logger.warning("Index setup failed (%s): %s", stmt.split(" ON ")[0], exc)
        # The old (thread_id, timestamp) index is a prefix of the new one; drop
        # it once the replacement exists so each insert maintains one, not two.
        try:
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='index' "
                            "AND name='idx_msg_thread_ts_recv'").fetchone():
                with conn:
                    conn.execute("DROP INDEX IF EXISTS idx_msg_thread_ts")
        except Exception as exc:
            logger.warning("Index cleanup failed: %s", exc)

    def _run_rebuild_migration(self, conn: "sqlite3.Connection", migration: dict) -> None:
        """Run a destructive table rebuild without swallowing failures.

        The idempotent statement lists tolerate per-statement errors (an ALTER
        that re-adds a column already present is expected on some paths). A
        rebuild cannot: it copies live rows into a replacement table and drops
        the original, so a swallowed copy failure would silently lose data. Here
        the copy is verified row-for-row and the DROP runs only after that check
        passes. Any failure raises, so the caller's transaction rolls back and
        schema_version is left unchanged rather than advancing past a migration
        that dropped rows.
        """
        src = migration["rebuild"]
        tmp = migration["temp"]
        for stmt in migration.get("pre", []):
            conn.execute(stmt)
        conn.execute(migration["copy"])
        src_rows = conn.execute("SELECT COUNT(*) FROM " + src).fetchone()[0]
        tmp_rows = conn.execute("SELECT COUNT(*) FROM " + tmp).fetchone()[0]
        if tmp_rows != src_rows:
            raise RuntimeError(
                "rebuild of %s aborted: copied %d of %d rows" % (src, tmp_rows, src_rows)
            )
        conn.execute("DROP TABLE " + src)
        conn.execute("ALTER TABLE " + tmp + " RENAME TO " + src)
        for stmt in migration.get("post", []):
            conn.execute(stmt)
    def _run_migrations(self, conn: "sqlite3.Connection") -> None:
        """Apply numbered migrations sequentially. Each runs in its own transaction."""
        row = conn.execute("SELECT version FROM schema_version").fetchone()
        current = row["version"] if row else 0

        migrations = [
            # 1: add owner_webid to dm_threads
            "ALTER TABLE dm_threads ADD COLUMN owner_webid TEXT NOT NULL DEFAULT ''",
            # 2: add edited_at to messages
            "ALTER TABLE messages ADD COLUMN edited_at TEXT",
            # 3: add creator_webid to rooms
            "ALTER TABLE rooms ADD COLUMN creator_webid TEXT NOT NULL DEFAULT ''",
            # 4: add reply_to_id to messages
            "ALTER TABLE messages ADD COLUMN reply_to_id TEXT",
            # 5: add imported flag to messages
            "ALTER TABLE messages ADD COLUMN imported INTEGER NOT NULL DEFAULT 0",
            # 6: add disappear_after_ms to rooms
            "ALTER TABLE rooms ADD COLUMN disappear_after_ms INTEGER NOT NULL DEFAULT 0",
            # 7: add content_type, audio_b64, duration_ms to messages
            [
                "ALTER TABLE messages ADD COLUMN content_type TEXT DEFAULT 'text'",
                "ALTER TABLE messages ADD COLUMN audio_b64 TEXT",
                "ALTER TABLE messages ADD COLUMN duration_ms INTEGER DEFAULT 0",
            ],
            # 8: add revocations table
            """CREATE TABLE IF NOT EXISTS revocations (
                cert_id    TEXT PRIMARY KEY,
                peer_did   TEXT NOT NULL,
                revoked_at REAL NOT NULL
            )""",
            # 9: (reserved for future use)
            None,
            # 10: add received_at for server-side ordering
            "ALTER TABLE messages ADD COLUMN received_at TEXT",
            # 11: message edit history audit table
            """CREATE TABLE IF NOT EXISTS message_edits (
                edit_id      TEXT PRIMARY KEY,
                message_id   TEXT NOT NULL,
                prev_content TEXT NOT NULL,
                new_content  TEXT NOT NULL,
                edited_by    TEXT NOT NULL,
                edited_at    TEXT NOT NULL
            )""",
            # 12: room read receipts + unread tracking
            [
                "ALTER TABLE rooms ADD COLUMN unread_count INTEGER NOT NULL DEFAULT 0",
                """CREATE TABLE IF NOT EXISTS room_read_receipts (
                    room_id              TEXT NOT NULL,
                    member_webid         TEXT NOT NULL,
                    last_read_message_id TEXT NOT NULL,
                    last_read_at         TEXT NOT NULL,
                    PRIMARY KEY (room_id, member_webid)
                )""",
            ],
            # 13: contacts index for discovery/search
            """CREATE TABLE IF NOT EXISTS contacts (
                webid        TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                avatar_url   TEXT,
                source       TEXT NOT NULL,
                last_seen_at TEXT NOT NULL
            )""",
            # 14: rebuild contacts with composite PK (webid, owner_webid)
            [
                """CREATE TABLE IF NOT EXISTS contacts_new (
                    webid        TEXT NOT NULL,
                    owner_webid  TEXT NOT NULL DEFAULT '',
                    display_name TEXT NOT NULL,
                    avatar_url   TEXT,
                    source       TEXT NOT NULL,
                    last_seen_at TEXT NOT NULL,
                    PRIMARY KEY (webid, owner_webid)
                )""",
                "INSERT OR IGNORE INTO contacts_new SELECT webid, '', display_name, avatar_url, source, last_seen_at FROM contacts",
                "DROP TABLE IF EXISTS contacts",
                "ALTER TABLE contacts_new RENAME TO contacts",
                "CREATE INDEX IF NOT EXISTS idx_contacts_owner ON contacts(owner_webid)",
            ],
            # 15: add owner_webid to relationships table
            [
                "ALTER TABLE relationships ADD COLUMN owner_webid TEXT NOT NULL DEFAULT ''",
                "CREATE INDEX IF NOT EXISTS idx_rel_owner ON relationships(owner_webid)",
            ],
            # 16: per-user room unread counts
            """CREATE TABLE IF NOT EXISTS room_unread_counts (
                room_id TEXT NOT NULL,
                webid   TEXT NOT NULL,
                unread  INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (room_id, webid)
            )""",
            # 17: seq_num for cryptographic history integrity (Round 13)
            "ALTER TABLE messages ADD COLUMN seq_num INTEGER NOT NULL DEFAULT 0",
            # 18: prev_hash for Merkle chain integrity (Round 14)
            "ALTER TABLE messages ADD COLUMN prev_hash TEXT NOT NULL DEFAULT ''",
            # 19: relay_queue for durable offline relay message storage
            """CREATE TABLE IF NOT EXISTS relay_queue (
                id           TEXT PRIMARY KEY,
                payload      TEXT NOT NULL,
                target_url   TEXT NOT NULL,
                created_at   INTEGER NOT NULL,
                attempts     INTEGER NOT NULL DEFAULT 0,
                last_attempt INTEGER
            )""",
            # 20: webhook IP allowlist and secret-token hardening
            [
                "ALTER TABLE webhooks ADD COLUMN allowed_ips TEXT",
                "ALTER TABLE webhooks ADD COLUMN secret_token TEXT",
            ],
            # 21: security audit log table
            [
                """CREATE TABLE IF NOT EXISTS audit_logs (
                    id          TEXT PRIMARY KEY,
                    event_type  TEXT NOT NULL,
                    severity    TEXT NOT NULL DEFAULT 'info',
                    webid       TEXT,
                    ip          TEXT,
                    metadata    TEXT,
                    timestamp   REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_audit_logs_event ON audit_logs(event_type, timestamp)",
            ],
            # 22: revocation flag on relationships table
            "ALTER TABLE relationships ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0",
            # 23: HMAC-hashed room invites and join-attempt rate tracking
            [
                """CREATE TABLE IF NOT EXISTS room_invites (
                    invite_id   TEXT PRIMARY KEY,
                    room_id     TEXT NOT NULL,
                    code_hash   TEXT NOT NULL UNIQUE,
                    uses_left   INTEGER NOT NULL DEFAULT 1,
                    created_at  REAL NOT NULL,
                    expires_at  REAL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_room_invites_code ON room_invites(code_hash)",
                """CREATE TABLE IF NOT EXISTS room_join_attempts (
                    id          TEXT PRIMARY KEY,
                    code_hash   TEXT NOT NULL,
                    ip          TEXT NOT NULL DEFAULT '',
                    attempted_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_join_attempts_code ON room_join_attempts(code_hash, attempted_at)",
            ],
            # 24: durable relay nonce dedup (replay protection across restarts)
            [
                """CREATE TABLE IF NOT EXISTS relay_seen_nonces (
                    nonce_key TEXT PRIMARY KEY,
                    seen_at   REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_relay_seen_nonces_seen_at ON relay_seen_nonces(seen_at)",
            ],
            # 25: message-ID dedup + per-room scoped join attempts v2
            [
                """CREATE TABLE IF NOT EXISTS relay_seen_ids (
                    dedup_key TEXT PRIMARY KEY,
                    seen_at   REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_relay_seen_ids_seen_at ON relay_seen_ids(seen_at)",
                """CREATE TABLE IF NOT EXISTS room_join_attempts_v2 (
                    ip          TEXT NOT NULL,
                    room_hint   TEXT NOT NULL,
                    attempted_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_room_join_attempts_v2_ip_ts ON room_join_attempts_v2(ip, attempted_at)",
                "CREATE INDEX IF NOT EXISTS idx_room_join_attempts_v2_room ON room_join_attempts_v2(room_hint, attempted_at)",
            ],
            # 26: audit chain integrity + relay expiry + security events
            [
                "ALTER TABLE audit_logs ADD COLUMN prev_hash TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE audit_logs ADD COLUMN entry_hash TEXT NOT NULL DEFAULT ''",
                "CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(timestamp)",
                "ALTER TABLE pending_relays ADD COLUMN expires_at REAL NOT NULL DEFAULT 0",
                """CREATE TABLE IF NOT EXISTS security_events (
                    id         TEXT PRIMARY KEY,
                    event_type TEXT NOT NULL,
                    severity   TEXT NOT NULL DEFAULT 'info',
                    webid      TEXT,
                    ip         TEXT,
                    details    TEXT,
                    created_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at)",
            ],
            # 27: invite nonce dedup + webhook rotation + per-endpoint rate tracking
            [
                """CREATE TABLE IF NOT EXISTS invite_seen_nonces (
                    nonce   TEXT PRIMARY KEY,
                    seen_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_invite_seen_nonces_seen_at ON invite_seen_nonces(seen_at)",
                "ALTER TABLE webhooks ADD COLUMN rotated_at REAL",
                "ALTER TABLE webhooks ADD COLUMN previous_token TEXT",
            ],
            # 28: cert policy audit columns + DPoP JTI replay cache
            [
                "ALTER TABLE relationships ADD COLUMN cert_policy_version INTEGER NOT NULL DEFAULT 1",
                "ALTER TABLE relationships ADD COLUMN cert_validated_at REAL",
                "CREATE INDEX IF NOT EXISTS idx_relationships_policy ON relationships(cert_policy_version, cert_validated_at)",
                """CREATE TABLE IF NOT EXISTS dpop_seen_jti (
                    jti     TEXT PRIMARY KEY,
                    seen_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_dpop_seen_jti_seen_at ON dpop_seen_jti(seen_at)",
            ],
            # 29: message-ID collision index + webhook delivery audit
            [
                """CREATE INDEX IF NOT EXISTS idx_messages_id_from_thread
                   ON messages(message_id, from_webid, thread_id)""",
                """CREATE TABLE IF NOT EXISTS webhook_delivery_logs (
                    id           TEXT PRIMARY KEY,
                    webhook_id   TEXT NOT NULL,
                    thread_id    TEXT NOT NULL,
                    status_code  INTEGER,
                    success      INTEGER NOT NULL,
                    latency_ms   INTEGER,
                    created_at   REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_webhook_delivery_logs_wh
                   ON webhook_delivery_logs(webhook_id, created_at)""",
            ],
            # 30: thread integrity state + import provenance + webhook circuit breaker columns
            [
                """CREATE TABLE IF NOT EXISTS thread_integrity_state (
                    thread_id    TEXT PRIMARY KEY,
                    last_seq_num INTEGER NOT NULL DEFAULT 0,
                    last_prev_hash TEXT NOT NULL DEFAULT '',
                    checked_at   REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_thread_integrity_checked_at ON thread_integrity_state(checked_at)",
                """CREATE TABLE IF NOT EXISTS import_provenance (
                    id           TEXT PRIMARY KEY,
                    source       TEXT,
                    body_sha256  TEXT,
                    imported_by  TEXT,
                    imported_at  REAL NOT NULL,
                    dry_run      INTEGER NOT NULL DEFAULT 0,
                    summary_json TEXT NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_import_provenance_at ON import_provenance(imported_at)",
                "ALTER TABLE webhook_delivery_logs ADD COLUMN circuit_open INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE webhook_delivery_logs ADD COLUMN failure_streak INTEGER NOT NULL DEFAULT 0",
            ],
            # 31: peer gateway pinning, relay delivery chain, invite abuse counters, recovery ops
            [
                """CREATE TABLE IF NOT EXISTS peer_gateway_pins (
                    peer_did TEXT PRIMARY KEY,
                    pinned_gateway_url TEXT NOT NULL,
                    pinned_at REAL NOT NULL,
                    last_seen_gateway_url TEXT NOT NULL,
                    last_seen_at REAL NOT NULL,
                    pending_change INTEGER NOT NULL DEFAULT 0
                )""",
                """CREATE TABLE IF NOT EXISTS peer_gateway_change_requests (
                    id TEXT PRIMARY KEY,
                    peer_did TEXT NOT NULL,
                    old_gateway_url TEXT NOT NULL,
                    new_gateway_url TEXT NOT NULL,
                    observed_at REAL NOT NULL,
                    approved INTEGER NOT NULL DEFAULT 0,
                    approved_at REAL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_peer_gateway_change_requests_peer ON peer_gateway_change_requests(peer_did, observed_at)",
                """CREATE TABLE IF NOT EXISTS relay_delivery_chain (
                    relay_id TEXT PRIMARY KEY,
                    peer_did TEXT NOT NULL,
                    status TEXT NOT NULL,
                    prev_hash TEXT NOT NULL DEFAULT '',
                    entry_hash TEXT NOT NULL,
                    created_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_relay_delivery_chain_peer ON relay_delivery_chain(peer_did, created_at)",
                """CREATE TABLE IF NOT EXISTS invite_pair_counters (
                    pair_key TEXT NOT NULL,
                    bucket_start REAL NOT NULL,
                    count INTEGER NOT NULL,
                    PRIMARY KEY (pair_key, bucket_start)
                )""",
                """CREATE TABLE IF NOT EXISTS invite_source_counters (
                    source_ip TEXT NOT NULL,
                    bucket_start REAL NOT NULL,
                    count INTEGER NOT NULL,
                    PRIMARY KEY (source_ip, bucket_start)
                )""",
                "CREATE INDEX IF NOT EXISTS idx_invite_source_counters_ip ON invite_source_counters(source_ip, bucket_start)",
                """CREATE TABLE IF NOT EXISTS recovery_operations (
                    op_id TEXT PRIMARY KEY,
                    op_type TEXT NOT NULL,
                    requested_by TEXT NOT NULL,
                    requested_at REAL NOT NULL,
                    confirmed INTEGER NOT NULL DEFAULT 0,
                    confirmed_at REAL,
                    expires_at REAL NOT NULL,
                    used INTEGER NOT NULL DEFAULT 0
                )""",
                "CREATE INDEX IF NOT EXISTS idx_recovery_operations_expires ON recovery_operations(expires_at)",
            ],
            # 32: peer trust disputes, table checksums, federation quarantine,
            #     recovery operation fingerprint + consumed_at columns
            [
                """CREATE TABLE IF NOT EXISTS peer_trust_disputes (
                    id TEXT PRIMARY KEY,
                    peer_did TEXT NOT NULL,
                    dispute_type TEXT NOT NULL,
                    observed_value TEXT NOT NULL,
                    expected_value TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'open',
                    created_at REAL NOT NULL,
                    resolved_at REAL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_peer_trust_disputes_peer ON peer_trust_disputes(peer_did, created_at)",
                """CREATE TABLE IF NOT EXISTS table_checksums (
                    table_name TEXT PRIMARY KEY,
                    checksum TEXT NOT NULL,
                    row_count INTEGER NOT NULL,
                    computed_at REAL NOT NULL
                )""",
                """CREATE TABLE IF NOT EXISTS federation_quarantine (
                    id TEXT PRIMARY KEY,
                    item_type TEXT NOT NULL,
                    source_identity TEXT,
                    payload_json TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    released INTEGER NOT NULL DEFAULT 0,
                    dropped INTEGER NOT NULL DEFAULT 0
                )""",
                "CREATE INDEX IF NOT EXISTS idx_federation_quarantine_created ON federation_quarantine(created_at)",
                "ALTER TABLE recovery_operations ADD COLUMN requester_fingerprint TEXT",
                "ALTER TABLE recovery_operations ADD COLUMN consumed_at REAL",
            ],
            # 33: credential anomalies, identity key history + rollover events, retention locks
            [
                """CREATE TABLE IF NOT EXISTS credential_anomalies (
                    id TEXT PRIMARY KEY,
                    anomaly_type TEXT NOT NULL,
                    identity TEXT,
                    detail TEXT,
                    created_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_credential_anomalies_created ON credential_anomalies(created_at)",
                """CREATE TABLE IF NOT EXISTS identity_key_history (
                    identity TEXT NOT NULL,
                    pubkey_hex TEXT NOT NULL,
                    first_seen_at REAL NOT NULL,
                    last_seen_at REAL NOT NULL,
                    trusted INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(identity, pubkey_hex)
                )""",
                """CREATE TABLE IF NOT EXISTS identity_rollover_events (
                    id TEXT PRIMARY KEY,
                    identity TEXT NOT NULL,
                    old_pubkey_hex TEXT,
                    new_pubkey_hex TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending',
                    created_at REAL NOT NULL,
                    resolved_at REAL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_identity_rollover_events_identity ON identity_rollover_events(identity, created_at)",
                """CREATE TABLE IF NOT EXISTS retention_locks (
                    lock_name TEXT PRIMARY KEY,
                    locked_until REAL NOT NULL,
                    created_at REAL NOT NULL
                )""",
            ],
            # 34: trust revocations, dual-control admin actions, snapshot chain, operation budgets
            [
                """CREATE TABLE IF NOT EXISTS trust_revocations (
                    id TEXT PRIMARY KEY,
                    subject_type TEXT NOT NULL,
                    subject_id TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    revoked_by TEXT NOT NULL,
                    revoked_at REAL NOT NULL,
                    expires_at REAL,
                    active INTEGER NOT NULL DEFAULT 1
                )""",
                "CREATE INDEX IF NOT EXISTS idx_trust_revocations_subject ON trust_revocations(subject_type, subject_id, active, revoked_at)",
                """CREATE TABLE IF NOT EXISTS trust_revocation_links (
                    revocation_id TEXT NOT NULL,
                    related_subject_type TEXT NOT NULL,
                    related_subject_id TEXT NOT NULL,
                    PRIMARY KEY (revocation_id, related_subject_type, related_subject_id)
                )""",
                """CREATE TABLE IF NOT EXISTS pending_admin_actions (
                    action_id TEXT PRIMARY KEY,
                    action_type TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    requested_by TEXT NOT NULL,
                    requested_at REAL NOT NULL,
                    confirmed INTEGER NOT NULL DEFAULT 0,
                    confirmed_by TEXT,
                    confirmed_at REAL,
                    expires_at REAL NOT NULL,
                    consumed INTEGER NOT NULL DEFAULT 0
                )""",
                "CREATE INDEX IF NOT EXISTS idx_pending_admin_actions_exp ON pending_admin_actions(expires_at, confirmed, consumed)",
                """CREATE TABLE IF NOT EXISTS security_snapshot_chain (
                    snapshot_id TEXT PRIMARY KEY,
                    prev_hash TEXT NOT NULL DEFAULT '',
                    snapshot_hash TEXT NOT NULL,
                    signature TEXT NOT NULL,
                    signer_key_id TEXT NOT NULL,
                    created_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_security_snapshot_chain_created ON security_snapshot_chain(created_at)",
                """CREATE TABLE IF NOT EXISTS operation_budgets (
                    op_type TEXT NOT NULL,
                    day_key TEXT NOT NULL,
                    count INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (op_type, day_key)
                )""",
            ],
            # 35: compromise recovery, thread participant bindings, policy change log,
            #     quarantine forensics columns, event stream
            [
                """CREATE TABLE IF NOT EXISTS compromise_recovery_sessions (
                    session_id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    initiated_by TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_compromise_sessions_status ON compromise_recovery_sessions(status, updated_at)",
                """CREATE TABLE IF NOT EXISTS compromise_recovery_steps (
                    session_id TEXT NOT NULL,
                    step_name TEXT NOT NULL,
                    step_status TEXT NOT NULL,
                    detail TEXT,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (session_id, step_name)
                )""",
                """CREATE TABLE IF NOT EXISTS thread_participant_bindings (
                    thread_id TEXT NOT NULL,
                    webid TEXT NOT NULL,
                    binding_source TEXT NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (thread_id, webid)
                )""",
                "CREATE INDEX IF NOT EXISTS idx_thread_participant_bindings_webid ON thread_participant_bindings(webid, updated_at)",
                """CREATE TABLE IF NOT EXISTS policy_change_log (
                    id TEXT PRIMARY KEY,
                    policy_id TEXT NOT NULL,
                    policy_version TEXT NOT NULL,
                    policy_sha256 TEXT NOT NULL,
                    loaded_from TEXT,
                    changed_by TEXT,
                    changed_at REAL NOT NULL
                )""",
                "CREATE INDEX IF NOT EXISTS idx_policy_change_log_time ON policy_change_log(changed_at)",
                # Quarantine forensics columns
                "ALTER TABLE federation_quarantine ADD COLUMN payload_sha256 TEXT",
                "ALTER TABLE federation_quarantine ADD COLUMN source_ip TEXT",
                "ALTER TABLE federation_quarantine ADD COLUMN released_at REAL",
                "ALTER TABLE federation_quarantine ADD COLUMN dropped_at REAL",
            ],
            # 36: pod capability profiles + notification fallback events
            [
                """CREATE TABLE IF NOT EXISTS pod_capability_profiles (
                    pod_origin TEXT PRIMARY KEY,
                    notifications_supported INTEGER NOT NULL DEFAULT 0,
                    channel_types_json TEXT NOT NULL DEFAULT '[]',
                    auth_requirements_json TEXT NOT NULL DEFAULT '[]',
                    last_verified_at REAL NOT NULL,
                    verification_source TEXT NOT NULL DEFAULT 'runtime_probe'
                )""",
                """CREATE TABLE IF NOT EXISTS notification_fallback_events (
                    id TEXT PRIMARY KEY,
                    pod_origin TEXT NOT NULL,
                    reason_code TEXT NOT NULL,
                    detail TEXT,
                    created_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_notification_fallback_events_origin
                   ON notification_fallback_events(pod_origin, created_at)""",
            ],
            # 37: peer attestations, scoped operation budgets, policy tier transitions,
            #     event stream cursors
            [
                """CREATE TABLE IF NOT EXISTS peer_attestations (
                    peer_did TEXT PRIMARY KEY,
                    attestation_json TEXT NOT NULL,
                    attestation_hash TEXT NOT NULL,
                    verified INTEGER NOT NULL DEFAULT 0,
                    verified_at REAL,
                    expires_at REAL NOT NULL,
                    created_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_peer_attestations_expires
                   ON peer_attestations(expires_at)""",
                """CREATE TABLE IF NOT EXISTS operation_budget_scopes (
                    op_type TEXT NOT NULL,
                    scope_key TEXT NOT NULL,
                    day_key TEXT NOT NULL,
                    count INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (op_type, scope_key, day_key)
                )""",
                """CREATE INDEX IF NOT EXISTS idx_operation_budget_scopes_day
                   ON operation_budget_scopes(day_key, op_type)""",
                """CREATE TABLE IF NOT EXISTS policy_tier_transitions (
                    id TEXT PRIMARY KEY,
                    from_tier TEXT NOT NULL,
                    to_tier TEXT NOT NULL,
                    trigger_type TEXT NOT NULL,
                    trigger_detail TEXT,
                    actor_webid TEXT,
                    created_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_policy_tier_transitions_time
                   ON policy_tier_transitions(created_at)""",
                """CREATE TABLE IF NOT EXISTS event_stream_cursors (
                    consumer_id TEXT PRIMARY KEY,
                    last_sequence INTEGER NOT NULL,
                    updated_at REAL NOT NULL
                )""",
            ],
            # 38: security SLO snapshots + drill results
            [
                """CREATE TABLE IF NOT EXISTS security_slo_snapshots (
                    id TEXT PRIMARY KEY,
                    window_start REAL NOT NULL,
                    window_end REAL NOT NULL,
                    metrics_json TEXT NOT NULL,
                    evaluated_at REAL NOT NULL
                )""",
                """CREATE TABLE IF NOT EXISTS security_drill_results (
                    drill_id TEXT PRIMARY KEY,
                    drill_type TEXT NOT NULL,
                    status TEXT NOT NULL,
                    duration_seconds INTEGER,
                    findings_json TEXT NOT NULL,
                    executed_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_security_drill_results_time
                   ON security_drill_results(executed_at)""",
            ],
            # 39: evidence verification records for WORM + external auditor support
            [
                """CREATE TABLE IF NOT EXISTS evidence_verification_records (
                    id TEXT PRIMARY KEY,
                    evidence_type TEXT NOT NULL,
                    evidence_id TEXT NOT NULL,
                    verifier TEXT NOT NULL,
                    status TEXT NOT NULL,
                    detail TEXT,
                    verified_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_evidence_verification_records_time
                   ON evidence_verification_records(verified_at)""",
            ],
            # 40: DM forward-secret session tables (X3DH + chain ratchet)
            [
                """CREATE TABLE IF NOT EXISTS dm_sessions (
                    session_id TEXT PRIMARY KEY,
                    peer_webid TEXT NOT NULL,
                    owner_webid TEXT NOT NULL,
                    root_key_b64 TEXT NOT NULL,
                    send_chain_key_b64 TEXT NOT NULL,
                    recv_chain_key_b64 TEXT NOT NULL,
                    send_count INTEGER NOT NULL DEFAULT 0,
                    recv_count INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_dm_sessions_peer_owner
                   ON dm_sessions(peer_webid, owner_webid)""",
                """CREATE TABLE IF NOT EXISTS dm_prekeys (
                    prekey_id INTEGER PRIMARY KEY,
                    owner_webid TEXT NOT NULL,
                    pub_b64 TEXT NOT NULL,
                    priv_wrapped_b64 TEXT NOT NULL,
                    one_time INTEGER NOT NULL DEFAULT 1,
                    used INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_dm_prekeys_owner_used
                   ON dm_prekeys(owner_webid, used)""",
            ],
            # 41: persistent rate-limit buckets (survive process restart)
            [
                """CREATE TABLE IF NOT EXISTS rate_limit_buckets (
                    bucket_key TEXT PRIMARY KEY,
                    count INTEGER NOT NULL,
                    window_start REAL NOT NULL,
                    updated_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_updated
                   ON rate_limit_buckets(updated_at)""",
            ],
            # 42: delivery and read receipts
            [
                """CREATE TABLE IF NOT EXISTS message_receipts (
                    message_id TEXT NOT NULL,
                    receiver_webid TEXT NOT NULL,
                    delivered_at TEXT,
                    read_at TEXT,
                    PRIMARY KEY (message_id, receiver_webid)
                )""",
                """CREATE INDEX IF NOT EXISTS idx_message_receipts_read_at
                   ON message_receipts(read_at)""",
            ],
            # 43: contact verification (safety numbers)
            [
                """CREATE TABLE IF NOT EXISTS contact_verifications (
                    peer_webid TEXT PRIMARY KEY,
                    safety_numbers TEXT NOT NULL,
                    verified_at REAL NOT NULL,
                    verified_by TEXT NOT NULL
                )""",
            ],
            # 44: sender keys (group E2E) + WebPush subscriptions
            [
                """CREATE TABLE IF NOT EXISTS sender_keys (
                    room_id TEXT NOT NULL,
                    sender_webid TEXT NOT NULL,
                    chain_key_b64 TEXT NOT NULL,
                    iteration INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (room_id, sender_webid)
                )""",
                """CREATE INDEX IF NOT EXISTS idx_sender_keys_room
                   ON sender_keys(room_id)""",
                """CREATE TABLE IF NOT EXISTS push_subscriptions (
                    subscription_id TEXT PRIMARY KEY,
                    owner_webid TEXT NOT NULL,
                    endpoint TEXT NOT NULL,
                    p256dh_b64 TEXT NOT NULL,
                    auth_b64 TEXT NOT NULL,
                    created_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_push_subscriptions_owner
                   ON push_subscriptions(owner_webid)""",
            ],
            # 45: device registrations, SPK rotation columns, message seq numbers
            [
                """CREATE TABLE IF NOT EXISTS device_registrations (
                    device_id TEXT PRIMARY KEY,
                    owner_webid TEXT NOT NULL,
                    device_pub_b64 TEXT NOT NULL,
                    attestation_b64 TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    last_seen_at REAL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_device_registrations_owner
                   ON device_registrations(owner_webid)""",
                "ALTER TABLE dm_prekeys ADD COLUMN spk_created_at REAL DEFAULT 0",
                "ALTER TABLE dm_prekeys ADD COLUMN expired INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE messages ADD COLUMN seq INTEGER",
                """CREATE INDEX IF NOT EXISTS idx_messages_thread_seq
                   ON messages(thread_id, seq)""",
                """CREATE TABLE IF NOT EXISTS room_seq_counters (
                    thread_id TEXT PRIMARY KEY,
                    next_seq INTEGER NOT NULL DEFAULT 0
                )""",
            ],
            # 46: multi-device sessions, device deliveries, sender-key epochs,
            #     idempotency ops, contact verification sync, catch-up watermarks
            [
                "ALTER TABLE dm_sessions ADD COLUMN owner_device_id TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE dm_sessions ADD COLUMN peer_device_id TEXT NOT NULL DEFAULT ''",
                """CREATE INDEX IF NOT EXISTS idx_dm_sessions_device_scope
                   ON dm_sessions(owner_webid, owner_device_id, peer_webid, peer_device_id, updated_at)""",
                """CREATE TABLE IF NOT EXISTS dm_device_deliveries (
                    message_id TEXT NOT NULL,
                    to_webid TEXT NOT NULL,
                    to_device_id TEXT NOT NULL,
                    delivered_at TEXT,
                    read_at TEXT,
                    PRIMARY KEY (message_id, to_webid, to_device_id)
                )""",
                """CREATE INDEX IF NOT EXISTS idx_dm_device_deliveries_to
                   ON dm_device_deliveries(to_webid, to_device_id, delivered_at)""",
                "ALTER TABLE sender_keys ADD COLUMN epoch INTEGER NOT NULL DEFAULT 1",
                """CREATE INDEX IF NOT EXISTS idx_sender_keys_room_epoch
                   ON sender_keys(room_id, sender_webid, epoch, updated_at)""",
                """CREATE TABLE IF NOT EXISTS idempotency_ops (
                    op_id TEXT PRIMARY KEY,
                    op_type TEXT NOT NULL,
                    actor_webid TEXT NOT NULL,
                    actor_device_id TEXT,
                    result_code TEXT NOT NULL,
                    created_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_idempotency_ops_actor
                   ON idempotency_ops(actor_webid, actor_device_id, created_at)""",
                "ALTER TABLE contact_verifications ADD COLUMN verified_on_device_id TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE contact_verifications ADD COLUMN verification_version INTEGER NOT NULL DEFAULT 1",
                """CREATE TABLE IF NOT EXISTS catchup_watermarks (
                    owner_webid TEXT NOT NULL,
                    owner_device_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    last_seq INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (owner_webid, owner_device_id, thread_id)
                )""",
            ],
            # 47: session recovery attempts, device recovery codes,
            #     message delivery state, device primary flag
            [
                """CREATE TABLE IF NOT EXISTS dm_session_recovery_attempts (
                    thread_id TEXT NOT NULL,
                    session_id TEXT,
                    actor_webid TEXT NOT NULL,
                    attempt_no INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (thread_id, actor_webid, attempt_no)
                )""",
                """CREATE INDEX IF NOT EXISTS idx_dm_session_recovery_attempts_thread
                   ON dm_session_recovery_attempts(thread_id, updated_at)""",
                """CREATE TABLE IF NOT EXISTS device_recovery_codes (
                    code_id TEXT PRIMARY KEY,
                    owner_webid TEXT NOT NULL,
                    code_hash TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    used_at REAL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_device_recovery_codes_owner
                   ON device_recovery_codes(owner_webid, created_at)""",
                "ALTER TABLE device_registrations ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE message_receipts ADD COLUMN state TEXT",
            ],
            # 48: WireGuard overlay state — local identity, peers, connectivity events
            [
                """CREATE TABLE IF NOT EXISTS wg_local_identity (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    pubkey_b64 TEXT NOT NULL,
                    priv_wrapped_b64 TEXT NOT NULL,
                    created_at REAL NOT NULL
                )""",
                """CREATE TABLE IF NOT EXISTS wg_peers (
                    peer_webid TEXT PRIMARY KEY,
                    peer_pubkey_b64 TEXT NOT NULL,
                    endpoint_hint TEXT,
                    allowed_ips TEXT NOT NULL,
                    path_mode TEXT NOT NULL DEFAULT 'unknown',
                    last_handshake_at REAL,
                    updated_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_wg_peers_mode
                   ON wg_peers(path_mode, updated_at)""",
                """CREATE TABLE IF NOT EXISTS wg_connectivity_events (
                    id TEXT PRIMARY KEY,
                    peer_webid TEXT NOT NULL,
                    old_mode TEXT,
                    new_mode TEXT NOT NULL,
                    reason TEXT,
                    created_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_wg_connectivity_events_peer
                   ON wg_connectivity_events(peer_webid, created_at)""",
            ],
            # 49: STUN sessions + UDP hole punch attempt tracking
            [
                """CREATE TABLE IF NOT EXISTS stun_sessions (
                    id TEXT PRIMARY KEY,
                    external_ip TEXT NOT NULL,
                    external_port INTEGER NOT NULL,
                    stun_server TEXT NOT NULL,
                    discovered_at REAL NOT NULL,
                    expires_at REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_stun_sessions_expires
                   ON stun_sessions(expires_at)""",
                """CREATE TABLE IF NOT EXISTS hole_punch_attempts (
                    id TEXT PRIMARY KEY,
                    peer_webid TEXT NOT NULL,
                    local_ip TEXT NOT NULL,
                    local_port INTEGER NOT NULL,
                    peer_ip TEXT,
                    peer_port INTEGER,
                    state TEXT NOT NULL DEFAULT 'pending',
                    initiated_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    completed_at REAL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_hole_punch_attempts_peer
                   ON hole_punch_attempts(peer_webid, state, updated_at)""",
            ],
            # 50: actor binding for hole punch attempts + owner binding for STUN sessions
            [
                "ALTER TABLE hole_punch_attempts ADD COLUMN initiator_webid TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE hole_punch_attempts ADD COLUMN responder_webid TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE hole_punch_attempts ADD COLUMN attempt_nonce TEXT NOT NULL DEFAULT ''",
                """CREATE INDEX IF NOT EXISTS idx_hole_punch_attempts_actor
                   ON hole_punch_attempts(initiator_webid, responder_webid, state, updated_at)""",
                "ALTER TABLE stun_sessions ADD COLUMN owner_webid TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE stun_sessions ADD COLUMN owner_device_id TEXT NOT NULL DEFAULT ''",
                """CREATE INDEX IF NOT EXISTS idx_stun_sessions_owner_expires
                   ON stun_sessions(owner_webid, expires_at)""",
            ],
            # 51: E2E session pod checkpoint ETag tracking
            [
                "ALTER TABLE dm_sessions ADD COLUMN pod_checkpoint_etag TEXT",
            ],
            # 52: room_federated_members table
            """CREATE TABLE IF NOT EXISTS room_federated_members (
                room_id      TEXT NOT NULL,
                member_did   TEXT NOT NULL,
                gateway_url  TEXT NOT NULL,
                joined_at    REAL NOT NULL DEFAULT (unixepoch('now','subsec')),
                PRIMARY KEY (room_id, member_did)
            )""",
            # 53: room bans and mutes
            [
                """CREATE TABLE IF NOT EXISTS room_bans (
                    room_id    TEXT NOT NULL,
                    banned_did TEXT NOT NULL,
                    banned_by  TEXT NOT NULL,
                    banned_at  REAL NOT NULL DEFAULT (unixepoch('now','subsec')),
                    reason     TEXT,
                    PRIMARY KEY (room_id, banned_did)
                )""",
                """CREATE TABLE IF NOT EXISTS room_mutes (
                    room_id    TEXT NOT NULL,
                    muted_did  TEXT NOT NULL,
                    muted_by   TEXT NOT NULL,
                    muted_at   REAL NOT NULL DEFAULT (unixepoch('now','subsec')),
                    expires_at REAL,
                    PRIMARY KEY (room_id, muted_did)
                )""",
            ],
            # 54: relay-node mailbox (sealed store-and-forward for unreachable gateways)
            [
                """CREATE TABLE IF NOT EXISTS relay_mailbox (
                    blob_id       TEXT PRIMARY KEY,
                    recipient_did TEXT NOT NULL,
                    sealed_blob   TEXT NOT NULL,
                    received_at   REAL NOT NULL DEFAULT (unixepoch('now','subsec')),
                    expires_at    REAL NOT NULL
                )""",
                """CREATE INDEX IF NOT EXISTS idx_relay_mailbox_recipient
                   ON relay_mailbox(recipient_did)""",
            ],
            # 55: custom room emoji (R59G) — small images scoped to a room,
            # rendered for :name: tokens. Federates as per-emoji relay deltas.
            [
                """CREATE TABLE IF NOT EXISTS room_emoji (
                    room_id  TEXT NOT NULL,
                    name     TEXT NOT NULL,
                    mime     TEXT NOT NULL,
                    data_b64 TEXT NOT NULL,
                    added_by TEXT NOT NULL,
                    added_at REAL NOT NULL DEFAULT (unixepoch('now','subsec')),
                    PRIMARY KEY (room_id, name)
                )""",
            ],
            # 56: TTL on device recovery codes. Legacy rows keep a NULL
            # expires_at and are treated as non-expiring for back-compat.
            "ALTER TABLE device_recovery_codes ADD COLUMN expires_at REAL",
            # 57: composite key (peer_webid, verified_by) for contact_verifications
            # so multiple accounts on one gateway do not clobber or read each
            # other's safety-number rows. SQLite can't alter a PK in place, so
            # recreate the table and copy existing rows over.
            [
                """CREATE TABLE IF NOT EXISTS contact_verifications_v57 (
                    peer_webid TEXT NOT NULL,
                    safety_numbers TEXT NOT NULL,
                    verified_at REAL NOT NULL,
                    verified_by TEXT NOT NULL,
                    verified_on_device_id TEXT NOT NULL DEFAULT '',
                    verification_version INTEGER NOT NULL DEFAULT 1,
                    PRIMARY KEY (peer_webid, verified_by)
                )""",
                """INSERT OR REPLACE INTO contact_verifications_v57
                   (peer_webid, safety_numbers, verified_at, verified_by,
                    verified_on_device_id, verification_version)
                   SELECT peer_webid, safety_numbers, verified_at, verified_by,
                          verified_on_device_id, verification_version
                   FROM contact_verifications""",
                "DROP TABLE contact_verifications",
                "ALTER TABLE contact_verifications_v57 RENAME TO contact_verifications",
            ],
            # 58: composite key (owner_webid, prekey_id) for dm_prekeys. prekey_id
            # is minted client-side, so the old global INTEGER PRIMARY KEY let one
            # owner's INSERT OR REPLACE evict another owner's row on an id collision
            # (DoS of E2E session setup). Scope the identity per owner. This is a
            # destructive rebuild, so it runs through _run_rebuild_migration: the
            # copy is verified before the original is dropped.
            {
                "rebuild": "dm_prekeys",
                "temp": "dm_prekeys_v58",
                "pre": [
                    "DROP TABLE IF EXISTS dm_prekeys_v58",
                    """CREATE TABLE dm_prekeys_v58 (
                        prekey_id        INTEGER NOT NULL,
                        owner_webid      TEXT NOT NULL,
                        pub_b64          TEXT NOT NULL,
                        priv_wrapped_b64 TEXT NOT NULL,
                        one_time         INTEGER NOT NULL DEFAULT 1,
                        used             INTEGER NOT NULL DEFAULT 0,
                        created_at       REAL NOT NULL,
                        spk_created_at   REAL DEFAULT 0,
                        expired          INTEGER NOT NULL DEFAULT 0,
                        PRIMARY KEY (owner_webid, prekey_id)
                    )""",
                ],
                "copy": """INSERT OR IGNORE INTO dm_prekeys_v58
                           (prekey_id, owner_webid, pub_b64, priv_wrapped_b64,
                            one_time, used, created_at, spk_created_at, expired)
                           SELECT prekey_id, owner_webid, pub_b64, priv_wrapped_b64,
                                  one_time, used, created_at, spk_created_at, expired
                           FROM dm_prekeys""",
                "post": [
                    """CREATE INDEX IF NOT EXISTS idx_dm_prekeys_owner_used
                       ON dm_prekeys(owner_webid, used)""",
                ],
            },
            # 59: the local account that sent an outgoing friend request, so the
            # relationship saved when it is accepted records its owner (the
            # /devices roster is scoped to that owner).
            [
                "ALTER TABLE pending_invites ADD COLUMN sender_webid TEXT NOT NULL DEFAULT ''",
            ],
            # 60: a room topic, set by the owner or an admin.
            [
                "ALTER TABLE rooms ADD COLUMN topic TEXT NOT NULL DEFAULT ''",
            ],
            # 61: dm_threads keyed by (owner_webid, thread_id). With thread_id
            # alone, the second account on a gateway to use a thread id lost its
            # row (INSERT OR IGNORE), and both parties of a same-gateway DM could
            # not each own the thread. Existing rows keep their ids.
            {
                "rebuild": "dm_threads",
                "temp": "dm_threads_v61",
                "pre": [
                    "DROP TABLE IF EXISTS dm_threads_v61",
                    """CREATE TABLE dm_threads_v61 (
                        thread_id    TEXT NOT NULL,
                        peer_webid   TEXT NOT NULL,
                        display_name TEXT,
                        owner_webid  TEXT NOT NULL DEFAULT '',
                        created_at   REAL NOT NULL,
                        PRIMARY KEY (owner_webid, thread_id)
                    )""",
                ],
                "copy": """INSERT OR IGNORE INTO dm_threads_v61
                           (thread_id, peer_webid, display_name, owner_webid, created_at)
                           SELECT thread_id, peer_webid, display_name, owner_webid, created_at
                           FROM dm_threads""",
                "post": [
                    "CREATE INDEX IF NOT EXISTS idx_dm_threads_thread ON dm_threads(thread_id)",
                ],
            },
            # 62: rebuild the search index from messages. Before the update
            # trigger existed, edits left old text indexed and later deletes
            # could not remove it; 'rebuild' rereads the content table.
            [
                "INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')",
            ],
            # 63: relay_delivery_chain keyed by its own row id. With relay_id as
            # the key, INSERT OR IGNORE kept only a relay's first status.
            {
                "rebuild": "relay_delivery_chain",
                "temp": "relay_delivery_chain_v63",
                "pre": [
                    "DROP TABLE IF EXISTS relay_delivery_chain_v63",
                    """CREATE TABLE relay_delivery_chain_v63 (
                        id         INTEGER PRIMARY KEY AUTOINCREMENT,
                        relay_id   TEXT NOT NULL,
                        peer_did   TEXT NOT NULL,
                        status     TEXT NOT NULL,
                        prev_hash  TEXT NOT NULL DEFAULT '',
                        entry_hash TEXT NOT NULL,
                        created_at REAL NOT NULL
                    )""",
                ],
                "copy": """INSERT INTO relay_delivery_chain_v63
                           (relay_id, peer_did, status, prev_hash, entry_hash, created_at)
                           SELECT relay_id, peer_did, status, prev_hash, entry_hash, created_at
                           FROM relay_delivery_chain ORDER BY created_at""",
                "post": [
                    "CREATE INDEX IF NOT EXISTS idx_relay_delivery_chain_peer"
                    " ON relay_delivery_chain(peer_did, created_at)",
                ],
            },
            # 64: a mirror keeps the departed owner's row as its route to the
            # host; departed hides that row from member lists.
            [
                "ALTER TABLE room_federated_members ADD COLUMN departed INTEGER NOT NULL DEFAULT 0",
            ],
            # 65: the identities that own this gateway, kept across restarts.
            # The did is wrapped under the store key, so a row cannot be added
            # without it.
            [
                """CREATE TABLE IF NOT EXISTS owner_devices (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    did_wrapped TEXT NOT NULL,
                    via         TEXT NOT NULL DEFAULT '',
                    added_at    REAL NOT NULL
                )""",
            ],
            # 66: accepted offline device fanout must survive gateway restart.
            [
                """CREATE TABLE pending_device_fanout (
                    queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    from_webid TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    to_webid TEXT NOT NULL,
                    to_device_id TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    byte_count INTEGER NOT NULL,
                    created_at REAL NOT NULL,
                    UNIQUE(from_webid, message_id, to_webid, to_device_id)
                )""",
                "CREATE INDEX pending_device_fanout_recipient ON pending_device_fanout(to_webid, to_device_id, queue_id)",
            ],
            # 67: content-free commit receipts reject conflicting late retries.
            [
                """CREATE TABLE committed_device_fanout (
                    from_webid TEXT NOT NULL, message_id TEXT NOT NULL,
                    to_webid TEXT NOT NULL, to_device_id TEXT NOT NULL,
                    envelope_digest TEXT NOT NULL, queue_id INTEGER NOT NULL, committed_at REAL NOT NULL,
                    PRIMARY KEY(from_webid, message_id, to_webid, to_device_id)
                )""",
            ],
            # 68: durable inline ciphertext and content-free exact retry receipts.
            [
                """CREATE TABLE IF NOT EXISTS native_media (
                    queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    from_webid TEXT NOT NULL, message_id TEXT NOT NULL,
                    to_webid TEXT NOT NULL, media_digest TEXT NOT NULL,
                    envelope_digest TEXT NOT NULL, event_json TEXT,
                    status TEXT NOT NULL DEFAULT 'pending', incoming INTEGER NOT NULL DEFAULT 0,
                    byte_count INTEGER NOT NULL, created_at REAL NOT NULL,
                    UNIQUE(from_webid, message_id)
                )""",
                "CREATE INDEX IF NOT EXISTS native_media_recipient_pending ON native_media(to_webid, queue_id) WHERE event_json IS NOT NULL",
                "CREATE INDEX IF NOT EXISTS native_media_sender_pending ON native_media(from_webid, queue_id) WHERE event_json IS NOT NULL",
            ],
            # 69: distinguish durable header consumption from ciphertext custody.
            [
                "ALTER TABLE native_media ADD COLUMN header_digest TEXT",
                "ALTER TABLE native_media ADD COLUMN header_committed INTEGER NOT NULL DEFAULT 0",
                "UPDATE native_media SET header_committed=1 WHERE status='committed'",
            ],
            # 70: bounded, immutable native ciphertext parts. Reserve their full
            # declared size at manifest admission in the existing custody budget.
            [
                "ALTER TABLE native_media ADD COLUMN transport TEXT NOT NULL DEFAULT 'inline'",
                "ALTER TABLE native_media ADD COLUMN cipher_digest TEXT",
                "ALTER TABLE native_media ADD COLUMN total_bytes INTEGER",
                "ALTER TABLE native_media ADD COLUMN chunk_count INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE native_media ADD COLUMN custody_complete INTEGER NOT NULL DEFAULT 1",
                "ALTER TABLE native_media ADD COLUMN manifest_digest TEXT",
                "ALTER TABLE native_media ADD COLUMN recipient_pub TEXT",
                """CREATE TABLE IF NOT EXISTS native_media_parts (
                    queue_id INTEGER NOT NULL, seq INTEGER NOT NULL,
                    data BLOB NOT NULL, digest TEXT NOT NULL,
                    PRIMARY KEY(queue_id,seq)
                )""",
                """CREATE TRIGGER IF NOT EXISTS native_media_clear_parts
                    AFTER UPDATE OF event_json ON native_media WHEN NEW.event_json IS NULL
                    BEGIN DELETE FROM native_media_parts WHERE queue_id=NEW.queue_id; END""",
                """CREATE TRIGGER IF NOT EXISTS native_media_delete_parts
                    AFTER DELETE ON native_media
                    BEGIN DELETE FROM native_media_parts WHERE queue_id=OLD.queue_id; END""",
            ],
            # 71: bind adapted chunk manifests without changing an accepted
            # inline envelope's original retry/receipt identity.
            ["ALTER TABLE native_media ADD COLUMN chunk_identity_digest TEXT"],
            # 72: ordered caption actions retain their original file provenance
            # without changing the file's immutable envelope/receipt identity.
            [
                "ALTER TABLE native_media ADD COLUMN native_parent_id TEXT",
                "ALTER TABLE native_media ADD COLUMN native_sequence INTEGER NOT NULL DEFAULT 0",
                "CREATE UNIQUE INDEX native_edit_order ON native_media(from_webid,native_parent_id,native_sequence) WHERE transport='edit'",
            ],
            # 73: per-device X-Wing keys, signed by the device (and its account cert)
            [
                "ALTER TABLE device_e2e_keys ADD COLUMN xwing_pub TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE device_e2e_keys ADD COLUMN xwing_sig TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE device_e2e_keys ADD COLUMN device_cert TEXT NOT NULL DEFAULT ''",
            ],
            # 74: end-to-end encrypted native rooms (set once at creation, never cleared)
            "ALTER TABLE rooms ADD COLUMN e2e INTEGER NOT NULL DEFAULT 0",
            # 75: hole punching and the WireGuard overlay were removed
            [
                "DROP TABLE IF EXISTS hole_punch_attempts",
                "DROP TABLE IF EXISTS stun_sessions",
                "DROP TABLE IF EXISTS wg_connectivity_events",
                "DROP TABLE IF EXISTS wg_peers",
                "DROP TABLE IF EXISTS wg_local_identity",
            ],
            # 76: the gateway-side DM ratchet, prekeys and room sender keys were
            # removed; the clients do all message encryption.
            [
                "DROP TABLE IF EXISTS dm_sessions",
                "DROP TABLE IF EXISTS dm_prekeys",
                "DROP TABLE IF EXISTS sender_keys",
            ],
            # 77: tables of the removed security-operations console and other
            # features that no code wrote to any more.
            [
                "DROP TABLE IF EXISTS audit_logs",
                "DROP TABLE IF EXISTS catchup_watermarks",
                "DROP TABLE IF EXISTS compromise_recovery_sessions",
                "DROP TABLE IF EXISTS compromise_recovery_steps",
                "DROP TABLE IF EXISTS credential_anomalies",
                "DROP TABLE IF EXISTS device_recovery_codes",
                "DROP TABLE IF EXISTS dm_session_recovery_attempts",
                "DROP TABLE IF EXISTS dpop_seen_jti",
                "DROP TABLE IF EXISTS event_stream_cursors",
                "DROP TABLE IF EXISTS evidence_verification_records",
                "DROP TABLE IF EXISTS notification_fallback_events",
                "DROP TABLE IF EXISTS operation_budget_scopes",
                "DROP TABLE IF EXISTS peer_attestations",
                "DROP TABLE IF EXISTS peer_trust_disputes",
                "DROP TABLE IF EXISTS pending_admin_actions",
                "DROP TABLE IF EXISTS pod_capability_profiles",
                "DROP TABLE IF EXISTS policy_change_log",
                "DROP TABLE IF EXISTS policy_tier_transitions",
                "DROP TABLE IF EXISTS relay_queue",
                "DROP TABLE IF EXISTS retention_locks",
                "DROP TABLE IF EXISTS room_seq_counters",
                "DROP TABLE IF EXISTS security_drill_results",
                "DROP TABLE IF EXISTS security_slo_snapshots",
                "DROP TABLE IF EXISTS security_snapshot_chain",
                "DROP TABLE IF EXISTS thread_participant_bindings",
                "DROP TABLE IF EXISTS trust_revocation_links",
            ],
            # 78: tables written but never read. room_read_receipts also
            # recorded reads of members who had turned receipts off.
            [
                "DROP TABLE IF EXISTS room_read_receipts",
                "DROP TABLE IF EXISTS room_unread_counts",
                "DROP TABLE IF EXISTS dm_device_deliveries",
                "DROP TABLE IF EXISTS import_provenance",
                "DROP TABLE IF EXISTS peer_gateway_change_requests",
                "DROP TABLE IF EXISTS peer_gateway_health",
                "DROP TABLE IF EXISTS webhook_delivery_logs",
            ],
            # 79: clear pre-CNSA-2.0 device KEM keys (1216 B X-Wing) so devices
            # republish 1665 B MLKEM1024-P384 keys cleanly.
            [
                "UPDATE device_e2e_keys SET xwing_pub = '', xwing_sig = '' WHERE length(xwing_pub) > 0 AND length(xwing_pub) != 2220",
            ],
            # 80: purge stored gateway file bytes so existing databases retain
            # zero file payloads after gateway file custody removal.
            [
                "DROP TRIGGER IF EXISTS native_media_clear_parts",
                "DROP TRIGGER IF EXISTS native_media_delete_parts",
                "DROP TABLE IF EXISTS native_media_parts",
                "UPDATE native_media SET event_json = NULL, byte_count = 0 WHERE transport != 'edit'",
                "DELETE FROM message_files",
            ],
            # 81: per-peer pins for sealed relay envelopes (docs/RELAY_ENVELOPE.md):
            # the peer gateway's ML-DSA-87 key, the highest inbound key epoch
            # accepted, and the sticky PXE capability flag.
            [
                """CREATE TABLE IF NOT EXISTS peer_pq_pins (
                    peer_did TEXT PRIMARY KEY,
                    pq_sig_pub TEXT NOT NULL,
                    source TEXT NOT NULL DEFAULT 'tofu',
                    pinned_at REAL NOT NULL,
                    max_epoch INTEGER NOT NULL DEFAULT -1,
                    pxe_capable INTEGER NOT NULL DEFAULT 0,
                    key_changed INTEGER NOT NULL DEFAULT 0,
                    changed_pq_sig_pub TEXT NOT NULL DEFAULT '',
                    changed_at REAL
                )""",
            ],
            # 82: sealed relay envelopes, continued: admission keys per peer
            # (the key we gave it, the key it gave us), the slot list written
            # to admission.keys (real keys and decoys), the verified inbound key
            # descriptors cached across restarts, and whether a peer has been
            # seen sending us PXE1 (the receive-side downgrade rule).
            [
                """CREATE TABLE IF NOT EXISTS pxe_admission (
                    peer_did TEXT PRIMARY KEY,
                    issued_key TEXT NOT NULL DEFAULT '',
                    issued_sent INTEGER NOT NULL DEFAULT 0,
                    given_key TEXT NOT NULL DEFAULT '',
                    updated_at REAL
                )""",
                """CREATE TABLE IF NOT EXISTS pxe_admission_slots (
                    slot TEXT PRIMARY KEY
                )""",
                """CREATE TABLE IF NOT EXISTS peer_inbound_keys (
                    peer_did TEXT NOT NULL,
                    epoch INTEGER NOT NULL,
                    pub TEXT NOT NULL,
                    not_before INTEGER NOT NULL,
                    not_after INTEGER NOT NULL,
                    PRIMARY KEY (peer_did, epoch)
                )""",
                "ALTER TABLE peer_pq_pins ADD COLUMN pxe_inbound INTEGER NOT NULL DEFAULT 0",
            ],
        ]

        for version, migration in enumerate(migrations, start=1):
            if current >= version:
                continue
            try:
                with conn:
                    if migration is None:
                        pass
                    elif isinstance(migration, dict) and migration.get("rebuild"):
                        self._run_rebuild_migration(conn, migration)
                    elif isinstance(migration, list):
                        for stmt in migration:
                            try:
                                conn.execute(stmt)
                            except Exception as _mig_exc:
                                # Swallow only the expected "already applied" case
                                # (column/table already exists on a re-run); a genuine
                                # error must propagate so schema_version is NOT advanced
                                # past a migration that did not actually apply.
                                _m = str(_mig_exc).lower()
                                if "already exists" not in _m and "duplicate column" not in _m:
                                    raise
                    else:
                        try:
                            conn.execute(migration)
                        except Exception as _mig_exc:
                            _m = str(_mig_exc).lower()
                            if "already exists" not in _m and "duplicate column" not in _m:
                                raise
                    conn.execute("UPDATE schema_version SET version = ?", (version,))
                current = version
            except Exception as exc:
                # The code expects the full schema, so a half-migrated database is
                # treated like a failed integrity check: writes are refused
                # (E_DB_INTEGRITY) and /health reports it, instead of failing later
                # in unrelated places.
                logger.error("Migration %d failed, database writes are blocked: %s", version, exc)
                self._migration_error = f"migration {version}: {exc}"
                break

        self._ensure_query_indexes(conn)

        # R8: startup integrity check — sets _integrity_ok; callers may gate writes on this
        try:
            result = conn.execute("PRAGMA integrity_check").fetchone()
            if getattr(self, "_migration_error", ""):
                self._integrity_ok = False
                try:
                    self.save_security_event("db_migration_failed", "critical",
                                             details=self._migration_error[:500])
                except Exception:
                    pass
            elif result and result[0] == "ok":
                self._integrity_ok = True
            else:
                self._integrity_ok = False
                _ic_detail = result[0] if result else "no result"
                logger.error("Database integrity check failed: %s", _ic_detail)
                try:
                    self.save_security_event("db_integrity_failed", "critical", details=_ic_detail)
                except Exception:
                    pass
        except Exception as _ic_exc:
            self._integrity_ok = False
            logger.error("Database integrity check raised: %s", _ic_exc)
            try:
                self.save_security_event("db_integrity_failed", "critical", details=str(_ic_exc))
            except Exception:
                pass
    _MAILBOX_MAX_PER_DID = 500
    _MAILBOX_MAX_TOTAL = 50_000
    _REACTION_QUOTA = 50  # max distinct reactions per user per room
    _VALID_QUARANTINE_TRANSITIONS: dict = {
        "pending": {"released", "dropped"},
    }
    _REPLAY_CAP_DEFAULT = 50000
