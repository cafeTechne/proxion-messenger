"""
SQLite-backed persistence for local (pod-free) relay mode.

Stores rooms, room membership, messages, display names, and DM threads so
that gateway restarts and browser reloads can fully restore session state.
"""
from __future__ import annotations

import json
import hashlib
import logging
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)




def derive_local_dm_thread_id(owner_webid: str, peer_webid: str, attempt: int = 0) -> str:
    """Thread id for owner's DM with peer when the plain ``local-<peer>`` id the
    web client picks is already taken by another account's conversation."""
    import hashlib
    import re
    base = "local-" + re.sub(r"[^a-zA-Z0-9]", "-", peer_webid or "")
    tag = hashlib.sha256((owner_webid or "").encode("utf-8")).hexdigest()[:12]
    tid = f"{base}-{tag}"
    return tid if not attempt else f"{tid}-{attempt + 1}"


def _rows_fit_pair(rows, a: str, b: str) -> bool:
    """True when every dm_threads row is a conversation between a and b. A
    legacy row with no owner only has to name one of them as its peer."""
    pair = {a, b}
    for r in rows:
        owner, peer = r["owner_webid"] or "", r["peer_webid"] or ""
        if not owner:
            if peer not in pair:
                return False
        elif {owner, peer} != pair:
            return False
    return True


class DmStoreMixin(object):
    # Accepted entries are never evicted for capacity. No automatic TTL: deletion
    # requires delivery acceptance or an explicit block/revocation/account purge.
    MAX_FANOUT_BYTES = 32 * 1024 * 1024
    MAX_FANOUT_COMMIT_RECEIPTS = 100000

    def enqueue_device_fanout(self, message_id: str, sender: str, owner: str,
                              device: str, payload: dict) -> bool:
        if (not all(isinstance(value, str) and 0 < len(value) <= 2048
                    for value in (message_id, sender, owner, device))
                or len(message_id) > 128 or not isinstance(payload, dict)):
            return False
        encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False)
        payload_bytes = len(encoded.encode("utf-8"))
        if payload_bytes > 131072:
            return False
        size = payload_bytes + sum(len(value.encode("utf-8")) for value in (message_id, sender, owner, device))
        with self._conn() as conn:
            if not conn.in_transaction:
                conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM blocks WHERE owner_webid=? AND blocked_webid=?", (owner, sender)).fetchone():
                return False
            if conn.execute("SELECT 1 FROM revocations WHERE cert_id=?", (f"device:{device}",)).fetchone():
                return False
            committed = conn.execute(
                "SELECT envelope_digest FROM committed_device_fanout WHERE from_webid=? AND message_id=? AND to_webid=? AND to_device_id=?",
                (sender, message_id, owner, device)).fetchone()
            if committed:
                return committed[0] == hashlib.sha256(encoded.encode("utf-8")).hexdigest()
            existing = conn.execute(
                "SELECT payload_json FROM pending_device_fanout WHERE from_webid=? AND message_id=? AND to_webid=? AND to_device_id=?",
                (sender, message_id, owner, device)).fetchone()
            if existing:
                return existing[0] == encoded  # id collision never replaces accepted ciphertext
            count = conn.execute("SELECT COUNT(*) FROM pending_device_fanout WHERE to_webid=? AND to_device_id=?", (owner, device)).fetchone()[0]
            if count >= 100:
                return False
            if not count:
                targets = conn.execute("SELECT COUNT(*) FROM (SELECT 1 FROM pending_device_fanout GROUP BY to_webid,to_device_id)").fetchone()[0]
                if targets >= 500:
                    return False
            total = conn.execute("SELECT COALESCE(SUM(byte_count),0) FROM pending_device_fanout").fetchone()[0]
            if total + size > self.MAX_FANOUT_BYTES:
                return False
            receipts = conn.execute("SELECT COUNT(*) FROM committed_device_fanout").fetchone()[0]
            pending = conn.execute("SELECT COUNT(*) FROM pending_device_fanout").fetchone()[0]
            if receipts + pending >= self.MAX_FANOUT_COMMIT_RECEIPTS:
                return False  # reserve a small receipt slot for every accepted envelope
            conn.execute(
                "INSERT INTO pending_device_fanout(from_webid,message_id,to_webid,to_device_id,payload_json,byte_count,created_at) VALUES(?,?,?,?,?,?,?)",
                (sender, message_id, owner, device, encoded, size, time.time()))
        return True  # the outer connection context committed before acceptance

    def pending_device_fanout(self, owner: str, device: str, limit: int = 100) -> list[dict]:
        if not isinstance(limit, int) or not 1 <= limit <= 100:
            raise ValueError("invalid fanout read limit")
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT queue_id,message_id,from_webid,payload_json FROM pending_device_fanout WHERE to_webid=? AND to_device_id=? ORDER BY queue_id LIMIT ?",
                (owner, device, limit)).fetchall()
        return [{"queue_id": row["queue_id"], "message_id": row["message_id"],
                 "from_webid": row["from_webid"], "payload": json.loads(row["payload_json"]),
                 "envelope_digest": hashlib.sha256(row["payload_json"].encode("utf-8")).hexdigest()} for row in rows]

    def acknowledge_device_fanout(self, owner: str, device: str, queue_id: int,
                                   sender: str, message_id: str, digest: str) -> bool:
        """Only an authenticated recipient's exact durable envelope can drain."""
        if (type(queue_id) is not int or queue_id < 1 or not isinstance(digest, str)
                or len(digest) != 64):
            return False
        with self._conn() as conn:
            if not conn.in_transaction:
                conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT payload_json FROM pending_device_fanout WHERE queue_id=? AND to_webid=? AND to_device_id=? AND from_webid=? AND message_id=?",
                (queue_id, owner, device, sender, message_id)).fetchone()
            if not row:
                committed = conn.execute(
                    "SELECT 1 FROM committed_device_fanout WHERE from_webid=? AND message_id=? AND to_webid=? AND to_device_id=? AND envelope_digest=? AND queue_id=?",
                    (sender, message_id, owner, device, digest, queue_id)).fetchone()
                return bool(committed)
            if hashlib.sha256(row[0].encode("utf-8")).hexdigest() != digest:
                return False
            conn.execute("INSERT OR IGNORE INTO committed_device_fanout VALUES(?,?,?,?,?,?,?)",
                         (sender, message_id, owner, device, digest, queue_id, time.time()))
            conn.execute("DELETE FROM pending_device_fanout WHERE queue_id=?", (queue_id,))
        return True

    def device_fanout_committed(self, owner, device, sender, message_id, payload) -> bool:
        encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False)
        with self._conn() as conn:
            row = conn.execute(
                "SELECT envelope_digest FROM committed_device_fanout WHERE from_webid=? AND message_id=? AND to_webid=? AND to_device_id=?",
                (sender, message_id, owner, device)).fetchone()
        return bool(row and row[0] == hashlib.sha256(encoded.encode("utf-8")).hexdigest())

    def has_device_fanout(self, owner: str, device: str, queue_id: int) -> bool:
        with self._conn() as conn:
            return conn.execute("SELECT 1 FROM pending_device_fanout WHERE queue_id=? AND to_webid=? AND to_device_id=?",
                                (queue_id, owner, device)).fetchone() is not None

    def remove_device_fanout(self, owner: str, device: str, queue_id: int) -> bool:
        with self._conn() as conn:
            return conn.execute("DELETE FROM pending_device_fanout WHERE queue_id=? AND to_webid=? AND to_device_id=?",
                                (queue_id, owner, device)).rowcount == 1


    def save_dm_thread(
        self,
        thread_id: str,
        peer_webid: str,
        display_name: Optional[str] = None,
        owner_webid: str = '',
    ) -> None:
        with self._conn() as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO dm_threads
                    (thread_id, peer_webid, display_name, owner_webid, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (thread_id, peer_webid, display_name, owner_webid, time.time()),
            )
            if display_name:
                conn.execute(
                    "UPDATE dm_threads SET display_name = ? WHERE thread_id = ? AND owner_webid = ?",
                    (display_name, thread_id, owner_webid),
                )

    def get_dm_thread_rows(self, thread_id: str) -> list[dict]:
        """Every account's dm_threads row for *thread_id* (one per owner)."""
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM dm_threads WHERE thread_id = ?", (thread_id,)
            ).fetchall()
            return [dict(r) for r in rows]

    def dm_thread_parties(self, thread_id: str) -> Optional[set]:
        """The identities a DM thread is between, or None when no dm_threads
        row exists or a legacy owner-less row leaves the owner unknown."""
        rows = self.get_dm_thread_rows(thread_id)
        if not rows or any(not r["owner_webid"] for r in rows):
            return None
        parties = set()
        for r in rows:
            parties.add(r["owner_webid"])
            if r["peer_webid"]:
                parties.add(r["peer_webid"])
        return parties

    def resolve_local_dm_thread(
        self, owner_webid: str, peer_webid: str, thread_id: str, reserved: bool = False,
    ) -> Optional[str]:
        """The thread id owner's DM with peer is stored under.

        The client names the thread (``local-<peer>``), so two accounts on one
        gateway DMing the same peer pick the same id. Keep the client's id when
        it is free or already this pair's conversation; otherwise use owner's
        existing thread with peer, or a per-owner id. *reserved* marks an id
        that is not a DM at all (a room). Returns None if no id is usable."""
        if not reserved and _rows_fit_pair(self.get_dm_thread_rows(thread_id), owner_webid, peer_webid):
            return thread_id
        for t in self.get_dm_threads(owner_webid=owner_webid):
            tid = t["thread_id"]
            if (t["peer_webid"] == peer_webid and tid != thread_id
                    and _rows_fit_pair(self.get_dm_thread_rows(tid), owner_webid, peer_webid)):
                return tid
        for attempt in range(5):
            tid = derive_local_dm_thread_id(owner_webid, peer_webid, attempt)
            if _rows_fit_pair(self.get_dm_thread_rows(tid), owner_webid, peer_webid):
                return tid
        return None

    def get_dm_threads(self, owner_webid: str = '') -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM dm_threads WHERE owner_webid = ? ORDER BY created_at ASC",
                (owner_webid,)
            ).fetchall()
            return [dict(r) for r in rows]

    def set_thread_mute(self, owner_webid: str, mute_key: str, muted: bool) -> None:
        """Mute/unmute a thread for a user (server-side, so offline push honors it).
        mute_key = the peer's webid (DM) or room_id (room)."""
        with self._conn() as conn:
            if muted:
                conn.execute(
                    "INSERT OR REPLACE INTO thread_mutes (owner_webid, mute_key, updated_at) VALUES (?,?,?)",
                    (owner_webid, mute_key, int(time.time())),
                )
            else:
                conn.execute(
                    "DELETE FROM thread_mutes WHERE owner_webid = ? AND mute_key = ?",
                    (owner_webid, mute_key),
                )

    def is_thread_muted(self, owner_webid: str, mute_key: str) -> bool:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT 1 FROM thread_mutes WHERE owner_webid = ? AND mute_key = ?",
                (owner_webid, mute_key),
            ).fetchone()
        return row is not None

    def get_muted_keys(self, owner_webid: str) -> list[str]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT mute_key FROM thread_mutes WHERE owner_webid = ?", (owner_webid,)
            ).fetchall()
        return [r[0] for r in rows]

    # ── Per-owner blocklist (send-path isolation) ──
    def set_block(self, owner_webid: str, blocked_webid: str, blocked: bool) -> None:
        """Record/clear that owner_webid blocks blocked_webid."""
        with self._conn() as conn:
            if blocked:
                conn.execute(
                    "INSERT OR REPLACE INTO blocks (owner_webid, blocked_webid, created_at) VALUES (?,?,?)",
                    (owner_webid, blocked_webid, int(time.time())),
                )
                conn.execute("DELETE FROM pending_device_fanout WHERE to_webid=? AND from_webid=?", (owner_webid, blocked_webid))
                conn.execute("UPDATE native_media SET event_json=NULL,byte_count=0,status='blocked' WHERE status IN ('pending','forwarded') AND ((to_webid=? AND from_webid=?) OR (to_webid=? AND from_webid=?))", (owner_webid, blocked_webid, blocked_webid, owner_webid))
            else:
                conn.execute(
                    "DELETE FROM blocks WHERE owner_webid = ? AND blocked_webid = ?",
                    (owner_webid, blocked_webid),
                )

    def is_blocked_by(self, owner_webid: str, blocked_webid: str) -> bool:
        """True if owner_webid has blocked blocked_webid."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT 1 FROM blocks WHERE owner_webid = ? AND blocked_webid = ?",
                (owner_webid, blocked_webid),
            ).fetchone()
        return row is not None

    def is_blocked_by_anyone(self, blocked_webid: str) -> bool:
        """True if ANY owner blocks blocked_webid (keeps the global-file union
        accurate when one owner unblocks a target another still blocks)."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT 1 FROM blocks WHERE blocked_webid = ? LIMIT 1", (blocked_webid,)
            ).fetchone()
        return row is not None

    def get_blocked_by(self, owner_webid: str) -> list[str]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT blocked_webid FROM blocks WHERE owner_webid = ?", (owner_webid,)
            ).fetchall()
        return [r[0] for r in rows]

    # ── Per-DM disappearing-message timers (DM thread ids aren't rooms) ──
    def set_dm_disappear_timer(self, thread_id: str, ms: int) -> None:
        with self._conn() as conn:
            if ms and ms > 0:
                conn.execute(
                    "INSERT OR REPLACE INTO dm_disappear_timers (thread_id, ms) VALUES (?,?)",
                    (thread_id, int(ms)),
                )
            else:
                conn.execute("DELETE FROM dm_disappear_timers WHERE thread_id = ?", (thread_id,))

    def get_dm_disappear_timer(self, thread_id: str) -> int:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT ms FROM dm_disappear_timers WHERE thread_id = ?", (thread_id,)
            ).fetchone()
        return int(row[0]) if row else 0

    def set_disappear_since(self, thread_id: str, since: Optional[str]) -> None:
        """Record (or clear, with None) when a thread's timer was turned on."""
        with self._conn() as conn:
            if since:
                conn.execute(
                    "INSERT OR REPLACE INTO disappear_timer_since (thread_id, since) VALUES (?,?)",
                    (thread_id, since),
                )
            else:
                conn.execute("DELETE FROM disappear_timer_since WHERE thread_id = ?", (thread_id,))

    def get_all_disappear_since(self) -> dict:
        with self._conn() as conn:
            rows = conn.execute("SELECT thread_id, since FROM disappear_timer_since").fetchall()
        return {r[0]: r[1] for r in rows}

    def get_all_dm_disappear_timers(self) -> dict:
        with self._conn() as conn:
            rows = conn.execute("SELECT thread_id, ms FROM dm_disappear_timers").fetchall()
        return {r[0]: int(r[1]) for r in rows}

    def get_all_dm_threads(self) -> list[dict]:
        """Every DM thread regardless of owner. Callers that used
        get_dm_threads() (no arg) to mean 'all threads' were silently getting
        only owner_webid='' rows (i.e. nothing)."""
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM dm_threads ORDER BY created_at ASC"
            ).fetchall()
            return [dict(r) for r in rows]
    def get_thread_integrity_state(self, thread_id: str) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT thread_id, last_seq_num, last_prev_hash, checked_at FROM thread_integrity_state WHERE thread_id = ?",
                (thread_id,),
            ).fetchone()
            return dict(row) if row else None
    def upsert_thread_integrity_state(
        self, thread_id: str, last_seq_num: int, last_prev_hash: str, checked_at: float
    ) -> None:
        with self._conn() as conn:
            conn.execute(
                """INSERT OR REPLACE INTO thread_integrity_state
                   (thread_id, last_seq_num, last_prev_hash, checked_at)
                   VALUES (?, ?, ?, ?)""",
                (thread_id, last_seq_num, last_prev_hash, checked_at),
            )
    def create_compromise_recovery_session(
        self,
        session_id: str,
        reason: str,
        initiated_by: str,
        steps: list,
    ) -> None:
        now = time.time()
        with self._conn() as conn:
            conn.execute(
                """INSERT OR IGNORE INTO compromise_recovery_sessions
                   (session_id, status, reason, initiated_by, created_at, updated_at)
                   VALUES (?, 'active', ?, ?, ?, ?)""",
                (session_id, reason, initiated_by, now, now),
            )
            for step in steps:
                conn.execute(
                    """INSERT OR IGNORE INTO compromise_recovery_steps
                       (session_id, step_name, step_status, updated_at)
                       VALUES (?, ?, 'pending', ?)""",
                    (session_id, step, now),
                )
    def get_compromise_recovery_session(self, session_id: str) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM compromise_recovery_sessions WHERE session_id = ?", (session_id,)
            ).fetchone()
            if row is None:
                return None
            session = dict(row)
            steps = conn.execute(
                "SELECT * FROM compromise_recovery_steps WHERE session_id = ? ORDER BY rowid",
                (session_id,),
            ).fetchall()
            session["steps"] = [dict(s) for s in steps]
            return session
    def list_compromise_recovery_sessions(self, status: Optional[str] = None, limit: int = 50) -> list:
        with self._conn() as conn:
            if status:
                rows = conn.execute(
                    "SELECT * FROM compromise_recovery_sessions WHERE status = ? ORDER BY updated_at DESC LIMIT ?",
                    (status, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM compromise_recovery_sessions ORDER BY updated_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            return [dict(r) for r in rows]
    def upsert_thread_participant_binding(self, thread_id: str, webid: str, binding_source: str) -> None:
        now = time.time()
        with self._conn() as conn:
            conn.execute(
                """INSERT OR REPLACE INTO thread_participant_bindings
                   (thread_id, webid, binding_source, updated_at)
                   VALUES (?, ?, ?, ?)""",
                (thread_id, webid, binding_source, now),
            )
    def get_thread_participants(self, thread_id: str) -> list:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT webid FROM thread_participant_bindings WHERE thread_id = ?", (thread_id,)
            ).fetchall()
            return [r[0] for r in rows]
    def is_thread_participant_binding(self, thread_id: str, webid: str) -> bool:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT 1 FROM thread_participant_bindings WHERE thread_id = ? AND webid = ? LIMIT 1",
                (thread_id, webid),
            ).fetchone()
            return row is not None
    def list_dm_thread_ids(self, owner_webid: str) -> list[str]:
        """Return distinct DM thread_ids for messages owned by owner_webid."""
        with self._conn() as conn:
            try:
                rows = conn.execute(
                    """SELECT DISTINCT thread_id FROM messages
                       WHERE thread_type='dm' AND from_webid=?""",
                    (owner_webid,),
                ).fetchall()
                return [r["thread_id"] for r in rows]
            except Exception:
                return []
    def record_dm_delivery(
        self, message_id: str, to_webid: str, to_device_id: str
    ) -> None:
        with self._conn() as conn:
            try:
                conn.execute(
                    """INSERT OR IGNORE INTO dm_device_deliveries
                       (message_id, to_webid, to_device_id)
                       VALUES (?, ?, ?)""",
                    (message_id, to_webid, to_device_id),
                )
            except Exception:
                pass
    def mark_dm_delivered(
        self,
        message_id: str,
        to_webid: str,
        to_device_id: str,
        *,
        read: bool = False,
    ) -> None:
        with self._conn() as conn:
            try:
                now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                if read:
                    conn.execute(
                        """UPDATE dm_device_deliveries
                           SET delivered_at = COALESCE(delivered_at, ?), read_at = ?
                           WHERE message_id=? AND to_webid=? AND to_device_id=?""",
                        (now, now, message_id, to_webid, to_device_id),
                    )
                else:
                    conn.execute(
                        """UPDATE dm_device_deliveries
                           SET delivered_at = COALESCE(delivered_at, ?)
                           WHERE message_id=? AND to_webid=? AND to_device_id=?""",
                        (now, message_id, to_webid, to_device_id),
                    )
            except Exception:
                pass
    def get_dm_deliveries(self, message_id: str) -> list[dict]:
        with self._conn() as conn:
            try:
                rows = conn.execute(
                    "SELECT * FROM dm_device_deliveries WHERE message_id=?",
                    (message_id,),
                ).fetchall()
                return [dict(r) for r in rows]
            except Exception:
                return []
