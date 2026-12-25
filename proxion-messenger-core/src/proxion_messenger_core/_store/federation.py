"""
SQLite-backed persistence for local (pod-free) relay mode.

Stores rooms, room membership, messages, display names, and DM threads so
that gateway restarts and browser reloads can fully restore session state.
"""
from __future__ import annotations

import json
import logging
import time
from typing import Optional

logger = logging.getLogger(__name__)




class FederationStoreMixin(object):
    def seen_relay_nonce(self, nonce_key: str, ttl_seconds: int = 600) -> bool:
        """Return True if *nonce_key* was recorded within *ttl_seconds* seconds."""
        cutoff = time.time() - ttl_seconds
        with self._conn() as conn:
            try:
                row = conn.execute(
                    "SELECT seen_at FROM relay_seen_nonces WHERE nonce_key = ?",
                    (nonce_key,),
                ).fetchone()
                return row is not None and row["seen_at"] > cutoff
            except Exception:
                return False
    def record_relay_nonce(self, nonce_key: str) -> None:
        """Insert *nonce_key* with the current timestamp (ignore if already present)."""
        with self._conn() as conn:
            try:
                conn.execute(
                    "INSERT OR IGNORE INTO relay_seen_nonces (nonce_key, seen_at) VALUES (?, ?)",
                    (nonce_key, time.time()),
                )
            except Exception:
                pass
    def prune_relay_nonces(self, cutoff: float) -> None:
        """Delete nonce entries older than *cutoff* (Unix timestamp)."""
        with self._conn() as conn:
            try:
                conn.execute(
                    "DELETE FROM relay_seen_nonces WHERE seen_at < ?", (cutoff,)
                )
            except Exception:
                pass
    def has_seen_relay_id(self, dedup_key: str, ttl_seconds: int = 600) -> bool:
        """Return True if *dedup_key* was recorded within *ttl_seconds* seconds."""
        cutoff = time.time() - ttl_seconds
        with self._conn() as conn:
            try:
                row = conn.execute(
                    "SELECT seen_at FROM relay_seen_ids WHERE dedup_key = ?",
                    (dedup_key,),
                ).fetchone()
                return row is not None and row["seen_at"] > cutoff
            except Exception:
                return False
    def record_relay_id(self, dedup_key: str) -> None:
        """Record *dedup_key* with the current timestamp (ignore if already present)."""
        with self._conn() as conn:
            try:
                conn.execute(
                    "INSERT OR IGNORE INTO relay_seen_ids (dedup_key, seen_at) VALUES (?, ?)",
                    (dedup_key, time.time()),
                )
            except Exception:
                pass

    def forget_relay_id(self, dedup_key: str) -> None:
        """Drop *dedup_key* so a relay we turned away can be accepted on retry."""
        with self._conn() as conn:
            conn.execute("DELETE FROM relay_seen_ids WHERE dedup_key = ?", (dedup_key,))

    def prune_seen_relay_ids(self, cutoff_ts: float) -> None:
        """Delete dedup entries older than *cutoff_ts* (Unix timestamp)."""
        with self._conn() as conn:
            try:
                conn.execute(
                    "DELETE FROM relay_seen_ids WHERE seen_at < ?", (cutoff_ts,)
                )
            except Exception:
                pass
    def has_seen_invite_nonce(self, nonce: str, ttl_seconds: int = 86400) -> bool:
        cutoff = time.time() - ttl_seconds
        with self._conn() as conn:
            try:
                row = conn.execute(
                    "SELECT seen_at FROM invite_seen_nonces WHERE nonce = ?", (nonce,)
                ).fetchone()
                return row is not None and row["seen_at"] > cutoff
            except Exception:
                return False
    def record_invite_nonce(self, nonce: str) -> None:
        with self._conn() as conn:
            try:
                conn.execute(
                    "INSERT OR IGNORE INTO invite_seen_nonces (nonce, seen_at) VALUES (?, ?)",
                    (nonce, time.time()),
                )
            except Exception:
                pass
    def prune_invite_nonces(self, cutoff: float) -> None:
        with self._conn() as conn:
            try:
                conn.execute("DELETE FROM invite_seen_nonces WHERE seen_at < ?", (cutoff,))
            except Exception:
                pass
    def enqueue_mailbox(self, blob_id: str, recipient_did: str, sealed_blob: str,
                        expires_at: float) -> bool:
        """Store a sealed blob for a recipient. Returns False if a quota is exceeded."""
        with self._conn() as conn:
            total = conn.execute("SELECT COUNT(*) FROM relay_mailbox").fetchone()[0]
            if total >= self._MAILBOX_MAX_TOTAL:
                return False
            per = conn.execute(
                "SELECT COUNT(*) FROM relay_mailbox WHERE recipient_did=?", (recipient_did,)
            ).fetchone()[0]
            if per >= self._MAILBOX_MAX_PER_DID:
                return False
            conn.execute(
                "INSERT OR REPLACE INTO relay_mailbox (blob_id, recipient_did, sealed_blob, expires_at) VALUES (?,?,?,?)",
                (blob_id, recipient_did, sealed_blob, expires_at),
            )
        return True
    def drain_mailbox(self, recipient_did: str, limit: int = 200) -> list[dict]:
        """Return and DELETE up to *limit* non-expired blobs for the recipient."""
        import time as _t
        now = _t.time()
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT blob_id, sealed_blob FROM relay_mailbox WHERE recipient_did=? AND expires_at > ? ORDER BY received_at LIMIT ?",
                (recipient_did, now, limit),
            ).fetchall()
            result = [{"blob_id": r[0], "sealed_blob": r[1]} for r in rows]
            if result:
                ids = [r["blob_id"] for r in result]
                conn.executemany("DELETE FROM relay_mailbox WHERE blob_id=?", [(i,) for i in ids])
        return result
    def purge_expired_mailbox(self) -> int:
        import time as _t
        with self._conn() as conn:
            cur = conn.execute("DELETE FROM relay_mailbox WHERE expires_at <= ?", (_t.time(),))
            return cur.rowcount or 0
    def save_pending_invite(self, invite_dict: dict, target_did: str,
                            sender_webid: str = "") -> None:
        """Save a pending invite. sender_webid is the local account that sent it."""
        with self._conn() as conn:
            invitation_id = invite_dict.get("invitation_id") or invite_dict.get("id", str(int(time.time() * 1000)))
            conn.execute(
                """
                INSERT OR REPLACE INTO pending_invites
                    (invitation_id, invite_json, target_did, created_at, status, sender_webid)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    invitation_id,
                    json.dumps(invite_dict),
                    target_did,
                    int(time.time()),
                    "pending",
                    sender_webid or "",
                ),
            )
    def get_pending_invite_sender(self, invitation_id: str) -> str:
        """The local account that sent this invite, or '' when unknown."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT sender_webid FROM pending_invites WHERE invitation_id = ?",
                (invitation_id,),
            ).fetchone()
        return (row["sender_webid"] or "") if row else ""
    def get_pending_invite(self, invitation_id: str) -> Optional[dict]:
        """Returns invite_json parsed as dict, or None."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT invite_json FROM pending_invites WHERE invitation_id = ?",
                (invitation_id,),
            ).fetchone()
            if row:
                return json.loads(row["invite_json"])
            return None
    def list_pending_invites(self, status: str = "pending") -> list[dict]:
        """Returns list of invite_json dicts filtered by status."""
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT invite_json FROM pending_invites WHERE status = ? ORDER BY created_at DESC",
                (status,),
            ).fetchall()
            return [json.loads(r["invite_json"]) for r in rows]
    def pending_invitation_ids(self) -> list[str]:
        """Ids of the invites still open or answered (a locked gateway's snapshot)."""
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT invitation_id FROM pending_invites WHERE status IN ('pending', 'accepted')"
            ).fetchall()
        return [r["invitation_id"] for r in rows if r["invitation_id"]]
    def get_pending_invite_row(self, invitation_id: str) -> Optional[dict]:
        """The pending_invites row (invite, target_did, status, created_at) or None."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT invite_json, target_did, status, created_at FROM pending_invites "
                "WHERE invitation_id = ?",
                (invitation_id,),
            ).fetchone()
        if not row:
            return None
        try:
            invite = json.loads(row["invite_json"])
        except Exception:
            invite = {}
        return {"invite": invite, "target_did": row["target_did"] or "",
                "status": row["status"] or "", "created_at": row["created_at"] or 0}
    def cancel_pending_invites_for_peer(self, peer_did: str,
                                        created_before: Optional[float] = None) -> int:
        """Mark the still-pending invites to or from peer_did as 'revoked', so an
        acceptance of a request sent before the contact was removed cannot
        re-add them. Only invites created before ``created_before`` when given."""
        if not peer_did:
            return 0
        sql = ("UPDATE pending_invites SET status = 'revoked' "
               "WHERE target_did = ? AND status IN ('pending','accepting')")
        args: list = [peer_did]
        if created_before is not None:
            sql += " AND created_at <= ?"
            args.append(created_before)
        with self._conn() as conn:
            cur = conn.execute(sql, args)
            changed = cur.rowcount or 0
            conn.execute("DELETE FROM friend_acceptances WHERE invitation_id IN "
                         "(SELECT invitation_id FROM pending_invites WHERE target_did=? AND status='revoked')", (peer_did,))
            return changed
    def settle_pending_invites_for_peer(self, peer_did: str, status: str,
                                        exclude_id: str = "") -> list[str]:
        """Set every still-pending invite to or from peer_did (target_did holds
        the peer for both directions) to ``status``, except ``exclude_id``.
        Returns the invitation ids it changed."""
        if not peer_did:
            return []
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT invitation_id FROM pending_invites "
                "WHERE target_did = ? AND status IN ('pending','accepting') AND invitation_id != ?",
                (peer_did, exclude_id or ""),
            ).fetchall()
            ids = [r["invitation_id"] for r in rows]
            for iid in ids:
                self.mark_invite_status(iid, status)
        return ids
    def queue_friend_acceptance(self, invitation_id: str, payload: dict) -> bool:
        """Commit owner intent and its exact signed certificate before any POST."""
        with self._conn() as conn:
            changed = conn.execute("UPDATE pending_invites SET status='accepting' WHERE invitation_id=? AND status='pending'",
                                   (invitation_id,)).rowcount
            if not changed:
                return False
            conn.execute("INSERT INTO friend_acceptances(invitation_id,payload_json) VALUES (?,?)",
                         (invitation_id, json.dumps(payload)))
        return True

    def get_friend_acceptance(self, invitation_id: str) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute("SELECT a.* FROM friend_acceptances a JOIN pending_invites p USING(invitation_id) "
                               "WHERE a.invitation_id=? AND p.status='accepting'", (invitation_id,)).fetchone()
        return dict(row) if row else None

    def pending_friend_acceptances(self, limit: int = 8) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute("SELECT a.* FROM friend_acceptances a JOIN pending_invites p USING(invitation_id) "
                                "WHERE p.status='accepting' AND next_attempt<=? ORDER BY next_attempt,invitation_id LIMIT ?",
                                (time.time(), limit)).fetchall()
        return [dict(row) for row in rows]

    def retry_friend_acceptance(self, invitation_id: str) -> None:
        with self._conn() as conn:
            row = conn.execute("SELECT attempts FROM friend_acceptances WHERE invitation_id=?", (invitation_id,)).fetchone()
            if row:
                delay = min(30 * 2 ** min(row[0], 7), 3600)
                conn.execute("UPDATE friend_acceptances SET attempts=attempts+1,next_attempt=? WHERE invitation_id=?",
                             (time.time() + delay, invitation_id))

    def complete_friend_acceptance(self, invitation_id: str, certificate: dict, peer_did: str, owner: str) -> bool:
        with self._conn() as conn:
            if not conn.execute("SELECT 1 FROM pending_invites WHERE invitation_id=? AND status='accepting'",
                                (invitation_id,)).fetchone():
                return False
            self.save_relationship(certificate, peer_did=peer_did, owner_webid=owner)
            self.mark_invite_status(invitation_id, 'accepted')
        return True

    def save_invite_accept_receipt(self, invitation_id: str, acceptor: dict, certificate: dict, peer_did: str, owner: str) -> None:
        with self._conn() as conn:
            self.save_relationship(certificate, peer_did=peer_did, owner_webid=owner)
            self.mark_invite_status(invitation_id, 'accepted')
            self.record_invite_nonce(invitation_id)
            conn.execute("INSERT INTO invite_accept_receipts VALUES (?,?,?)",
                         (invitation_id, json.dumps(acceptor, sort_keys=True), certificate['certificate_id']))

    def matches_invite_accept_receipt(self, invitation_id: str, acceptor: dict) -> bool:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM invite_accept_receipts WHERE invitation_id=?", (invitation_id,)).fetchone()
        return bool(row and row['acceptor_certificate'] == json.dumps(acceptor, sort_keys=True)
                    and self.get_relationship_by_cert_id(row['relationship_id']))

    def mark_invite_status(self, invitation_id: str, status: str) -> None:
        """UPDATE status."""
        with self._conn() as conn:
            conn.execute(
                "UPDATE pending_invites SET status = ? WHERE invitation_id = ?",
                (status, invitation_id),
            )
            if status != 'accepting':
                conn.execute("DELETE FROM friend_acceptances WHERE invitation_id=?", (invitation_id,))
    def save_peer_gateway(self, did: str, gateway_url: str) -> None:
        with self._conn() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO peer_gateways (did, gateway_url, updated_at) VALUES (?, ?, ?)",
                (did, gateway_url, time.time()),
            )
    def get_peer_gateway(self, did: str) -> Optional[str]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT gateway_url FROM peer_gateways WHERE did = ?", (did,)
            ).fetchone()
            return row["gateway_url"] if row else None
    def get_all_peer_gateways(self) -> dict:
        with self._conn() as conn:
            rows = conn.execute("SELECT did, gateway_url FROM peer_gateways").fetchall()
            return {r["did"]: r["gateway_url"] for r in rows}
    def enqueue_relay(self, relay_id: str, to_webid: str, to_gateway_url: str, payload: dict,
                      expires_at: Optional[float] = None) -> None:
        """Queue a relay for retry. It expires after a day unless expires_at says otherwise."""
        with self._conn() as conn:
            _now = time.time()
            conn.execute(
                """
                INSERT OR IGNORE INTO pending_relays
                    (id, to_webid, to_gateway_url, payload_json, created_at, expires_at, status)
                VALUES (?, ?, ?, ?, ?, ?, 'pending')
                """,
                (relay_id, to_webid, to_gateway_url, json.dumps(payload), _now,
                 float(expires_at) if expires_at else _now + 86400),
            )
    def has_pending_relay(self, relay_id: str) -> bool:
        """Whether relay_id is still queued for delivery."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT 1 FROM pending_relays WHERE id = ? AND status = 'pending'", (relay_id,)
            ).fetchone()
        return row is not None
    def take_pending_relay(self, relay_id: str) -> bool:
        """Remove a queued relay before it is sent. True when one was queued."""
        with self._conn() as conn:
            cur = conn.execute(
                "DELETE FROM pending_relays WHERE id = ? AND status = 'pending'", (relay_id,))
            return bool(cur.rowcount)
    def get_pending_relays(self, limit: int = 50) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                """
                SELECT * FROM pending_relays
                WHERE status = 'pending'
                  AND (expires_at = 0 OR expires_at > ?)
                ORDER BY created_at ASC
                LIMIT ?
                """,
                (time.time(), limit),
            ).fetchall()
            return [dict(r) for r in rows]
    def take_expired_relays(self, limit: int = 50) -> list[dict]:
        """Still-pending relays past expires_at, removed and returned so the
        sender can be told. get_pending_relays skips them, so without this sweep
        they stayed 'pending' (and the sender's message stayed "queued") forever."""
        with self._conn() as conn:
            rows = conn.execute(
                """
                SELECT * FROM pending_relays
                WHERE status = 'pending' AND expires_at > 0 AND expires_at <= ?
                ORDER BY created_at ASC
                LIMIT ?
                """,
                (time.time(), limit),
            ).fetchall()
            for r in rows:
                conn.execute("DELETE FROM pending_relays WHERE id = ?", (r["id"],))
            return [dict(r) for r in rows]
    def take_pending_relays_to(self, to_webid: str, limit: int = 500) -> list[dict]:
        """Still-pending relays addressed to to_webid (a contact who removed us),
        returned so the caller can fail them and tell each sender."""
        if not to_webid:
            return []
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM pending_relays WHERE status = 'pending' AND to_webid = ? "
                "ORDER BY created_at ASC LIMIT ?",
                (to_webid, limit),
            ).fetchall()
            return [dict(r) for r in rows]
    # A queued relay holds the whole payload (message text, file bytes), so the
    # row is deleted once it is delivered or given up on. The delivery outcome
    # is kept in relay_delivery_chain, which carries no payload.
    def mark_relay_delivered(self, relay_id: str) -> None:
        with self._conn() as conn:
            conn.execute("DELETE FROM pending_relays WHERE id = ?", (relay_id,))
    def mark_relay_permanently_failed(self, relay_id: str) -> None:
        with self._conn() as conn:
            conn.execute("DELETE FROM pending_relays WHERE id = ?", (relay_id,))
    def prune_finished_relays(self) -> int:
        """Delete queue rows that are no longer pending (delivered or failed rows
        written before they were deleted on the spot). Returns rows removed."""
        with self._conn() as conn:
            cur = conn.execute("DELETE FROM pending_relays WHERE status != 'pending'")
            return cur.rowcount

    # ── Per-destination-gateway reachability health (R94) ──────────────────
    def retarget_pending_relays(self, to_webid: str, gateway_url: str) -> None:
        """Send relays still queued for *to_webid* to its new gateway URL."""
        with self._conn() as conn:
            conn.execute(
                "UPDATE pending_relays SET to_gateway_url = ? WHERE to_webid = ? AND status = 'pending'",
                (gateway_url.rstrip("/"), to_webid),
            )

    def approve_peer_gateway_change(self, peer_did: str, expected_new_url: Optional[str] = None) -> bool:
        """Approve the pending gateway change for peer_did. Returns True if a pin was updated."""
        with self._conn() as conn:
            pin = conn.execute(
                "SELECT * FROM peer_gateway_pins WHERE peer_did = ? AND pending_change = 1", (peer_did,)
            ).fetchone()
            if not pin or (expected_new_url is not None and pin["last_seen_gateway_url"] != expected_new_url):
                return False
            changed = conn.execute(
                """UPDATE peer_gateway_pins SET
                   pinned_gateway_url = last_seen_gateway_url,
                   pinned_at = last_seen_at,
                   pending_change = 0
                   WHERE peer_did = ? AND pending_change = 1 AND last_seen_gateway_url = ?""",
                (peer_did, pin["last_seen_gateway_url"]),
            )
            if changed.rowcount != 1:
                return False
            return True

    def reject_peer_gateway_change(self, peer_did: str, expected_new_url: Optional[str] = None) -> bool:
        """Drop the pending gateway change for peer_did and keep the pinned URL.
        Returns True if a pending change was cleared."""
        with self._conn() as conn:
            pin = conn.execute(
                "SELECT * FROM peer_gateway_pins WHERE peer_did = ? AND pending_change = 1", (peer_did,)
            ).fetchone()
            if not pin or (expected_new_url is not None and pin["last_seen_gateway_url"] != expected_new_url):
                return False
            changed = conn.execute(
                """UPDATE peer_gateway_pins SET
                   last_seen_gateway_url = pinned_gateway_url,
                   pending_change = 0
                   WHERE peer_did = ? AND pending_change = 1 AND last_seen_gateway_url = ?""",
                (peer_did, pin["last_seen_gateway_url"]),
            )
            if changed.rowcount != 1:
                return False
            return True

    def list_pending_peer_gateway_changes(self) -> list:
        """Pins whose peer was seen at a new, unproven gateway URL."""
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM peer_gateway_pins WHERE pending_change = 1 ORDER BY last_seen_at DESC"
            ).fetchall()
            return [dict(r) for r in rows]

    def append_relay_delivery_event(self, relay_id: str, peer_did: str, status: str) -> None:
        import hashlib as _hl
        with self._conn() as conn:
            prev_row = conn.execute(
                "SELECT entry_hash FROM relay_delivery_chain WHERE peer_did = ?"
                " ORDER BY created_at DESC, id DESC LIMIT 1",
                (peer_did,),
            ).fetchone()
            prev_hash = prev_row[0] if prev_row else ""
            now = time.time()
            raw = f"{relay_id}|{peer_did}|{status}|{prev_hash}|{now}"
            entry_hash = _hl.sha256(raw.encode()).hexdigest()
            try:
                conn.execute(
                    """INSERT INTO relay_delivery_chain
                       (relay_id, peer_did, status, prev_hash, entry_hash, created_at)
                       VALUES (?, ?, ?, ?, ?, ?)""",
                    (relay_id, peer_did, status, prev_hash, entry_hash, now),
                )
            except Exception:
                pass
    def _invite_bucket_start(self, now: float, window_seconds: int) -> float:
        return now - (now % window_seconds)
    def increment_invite_pair_counter(self, from_did: str, to_did: str, now: float) -> int:
        """Increment DID-pair invite counter and return new count."""
        pair_key = f"{from_did}:{to_did}"
        bucket = self._invite_bucket_start(now, 86400)
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO invite_pair_counters (pair_key, bucket_start, count) VALUES (?, ?, 1) "
                "ON CONFLICT(pair_key, bucket_start) DO UPDATE SET count = count + 1",
                (pair_key, bucket),
            )
            row = conn.execute(
                "SELECT SUM(count) FROM invite_pair_counters WHERE pair_key = ? AND bucket_start >= ?",
                (pair_key, now - 86400),
            ).fetchone()
            return (row[0] or 0) if row else 0
    def increment_invite_source_counter(self, source_ip: str, now: float) -> int:
        """Increment source-IP invite-accept counter and return new count."""
        bucket = self._invite_bucket_start(now, 3600)
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO invite_source_counters (source_ip, bucket_start, count) VALUES (?, ?, 1) "
                "ON CONFLICT(source_ip, bucket_start) DO UPDATE SET count = count + 1",
                (source_ip, bucket),
            )
            row = conn.execute(
                "SELECT SUM(count) FROM invite_source_counters WHERE source_ip = ? AND bucket_start >= ?",
                (source_ip, now - 3600),
            ).fetchone()
            return (row[0] or 0) if row else 0
    def prune_invite_counters(self, now: float) -> None:
        """Remove invite counter rows older than their tracking window."""
        with self._conn() as conn:
            conn.execute(
                "DELETE FROM invite_pair_counters WHERE bucket_start < ?", (now - 86400,)
            )
            conn.execute(
                "DELETE FROM invite_source_counters WHERE bucket_start < ?", (now - 3600,)
            )
    def add_quarantine_item(
        self,
        id: str,
        item_type: str,
        source_identity: Optional[str],
        payload_json: str,
        reason: str,
        created_at: float,
        payload_sha256: Optional[str] = None,
        source_ip: Optional[str] = None,
    ) -> None:
        import hashlib as _hl_qi
        _sha = payload_sha256 or _hl_qi.sha256(payload_json.encode()).hexdigest()
        with self._conn() as conn:
            conn.execute(
                """INSERT OR IGNORE INTO federation_quarantine
                   (id, item_type, source_identity, payload_json, reason, created_at, payload_sha256, source_ip)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (id, item_type, source_identity, payload_json, reason, created_at, _sha, source_ip),
            )
    def has_duplicate_quarantine_payload(self, item_type: str, payload_sha256: str, window_s: float = 86400) -> bool:
        """Return True if an identical payload was quarantined within the window."""
        cutoff = time.time() - window_s
        with self._conn() as conn:
            row = conn.execute(
                """SELECT id FROM federation_quarantine
                   WHERE item_type = ? AND payload_sha256 = ? AND created_at >= ?
                   LIMIT 1""",
                (item_type, payload_sha256, cutoff),
            ).fetchone()
            return row is not None
    def increment_relay_attempt(self, relay_id: str) -> None:
        with self._conn() as conn:
            conn.execute(
                """
                UPDATE pending_relays
                SET attempt_count = attempt_count + 1, last_attempt_at = ?
                WHERE id = ?
                """,
                (time.time(), relay_id),
            )

    # ── peer pins for sealed relay envelopes (docs/RELAY_ENVELOPE.md) ──────
    #
    # One row per peer gateway did: the ML-DSA-87 key pinned for it (from a
    # signed invite or acceptance, else trust on first use from discovery),
    # the highest inbound key epoch accepted from it, and whether it ever
    # served a verified descriptor with caps.pxe = 1 (sticky: never cleared).
    # A different key for a pinned did sets key_changed; sealing to that peer
    # stops until the owner accepts the new key.

    def get_peer_pq_pin(self, peer_did: str) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM peer_pq_pins WHERE peer_did = ?", (peer_did,)
            ).fetchone()
            return dict(row) if row else None

    def pin_peer_pq_sig(self, peer_did: str, pq_sig_pub: str, source: str = "tofu") -> str:
        """Pin *pq_sig_pub* for *peer_did* unless another key is pinned.

        The caller has verified the binding to the did. Returns ``"pinned"``
        (first pin), ``"same"`` (already pinned), ``"changed"`` (a different key
        is pinned: the row is flagged, newly or for another key than last time)
        or ``"still_changed"`` (already flagged for this same key).
        """
        now = time.time()
        with self._conn() as conn:
            row = conn.execute(
                "SELECT pq_sig_pub, key_changed, changed_pq_sig_pub FROM peer_pq_pins WHERE peer_did = ?",
                (peer_did,),
            ).fetchone()
            if row is None:
                conn.execute(
                    "INSERT INTO peer_pq_pins (peer_did, pq_sig_pub, source, pinned_at) VALUES (?, ?, ?, ?)",
                    (peer_did, pq_sig_pub, source, now),
                )
                return "pinned"
            if row["pq_sig_pub"] == pq_sig_pub:
                return "same"
            if row["key_changed"] and row["changed_pq_sig_pub"] == pq_sig_pub:
                return "still_changed"
            conn.execute(
                "UPDATE peer_pq_pins SET key_changed = 1, changed_pq_sig_pub = ?, changed_at = ? WHERE peer_did = ?",
                (pq_sig_pub, now, peer_did),
            )
            return "changed"

    def peer_pq_seal_blocked(self, peer_did: str) -> bool:
        """Whether sealing to *peer_did* is stopped because its pinned key changed."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT key_changed FROM peer_pq_pins WHERE peer_did = ?", (peer_did,)
            ).fetchone()
            return bool(row and row["key_changed"])

    def list_peer_pq_key_changes(self) -> list:
        """Every pinned peer whose key changed and still awaits the owner's decision."""
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT peer_did, changed_pq_sig_pub FROM peer_pq_pins WHERE key_changed = 1"
            ).fetchall()
            return [dict(r) for r in rows]

    def accept_peer_pq_key_change(self, peer_did: str, expected_pq_sig_pub: str) -> bool:
        """The owner accepted the new key: pin it and clear the flag. Only the key
        the row was flagged for is accepted, so a stale prompt cannot pin another."""
        with self._conn() as conn:
            cur = conn.execute(
                """UPDATE peer_pq_pins
                   SET pq_sig_pub = changed_pq_sig_pub, source = 'accepted', pinned_at = ?,
                       key_changed = 0, changed_pq_sig_pub = '', changed_at = NULL
                   WHERE peer_did = ? AND key_changed = 1 AND changed_pq_sig_pub = ?""",
                (time.time(), peer_did, expected_pq_sig_pub),
            )
            if cur.rowcount > 0:
                # Descriptors verified under the old key are not used again.
                conn.execute("DELETE FROM peer_inbound_keys WHERE peer_did = ?", (peer_did,))
            return cur.rowcount > 0

    def note_peer_inbound_key(self, peer_did: str, epoch: int, pxe: bool) -> None:
        """Record a verified inbound key descriptor: raise the highest epoch, set
        the PXE flag when *pxe* (a missing capability never clears it)."""
        with self._conn() as conn:
            conn.execute(
                """UPDATE peer_pq_pins
                   SET max_epoch = MAX(max_epoch, ?), pxe_capable = MAX(pxe_capable, ?)
                   WHERE peer_did = ?""",
                (int(epoch), 1 if pxe else 0, peer_did),
            )

    def peer_pxe_capable(self, peer_did: str) -> bool:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT pxe_capable FROM peer_pq_pins WHERE peer_did = ?", (peer_did,)
            ).fetchone()
            return bool(row and row["pxe_capable"])

    def note_peer_pxe_inbound(self, peer_did: str) -> bool:
        """Record that *peer_did* sent us a PXE1 envelope (sticky). Only a pinned
        peer is recorded. Returns True when the flag is set now."""
        with self._conn() as conn:
            conn.execute("UPDATE peer_pq_pins SET pxe_inbound = 1 WHERE peer_did = ? AND pxe_inbound = 0",
                         (peer_did,))
            row = conn.execute("SELECT pxe_inbound FROM peer_pq_pins WHERE peer_did = ?",
                               (peer_did,)).fetchone()
            return bool(row and row["pxe_inbound"])

    def peer_pxe_downgrade_guarded(self, peer_did: str) -> bool:
        """Whether a plaintext relay from *peer_did* is a downgrade: the peer is
        recorded PXE-capable and has sent us PXE1 before (so it knows we are)."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT pxe_capable, pxe_inbound FROM peer_pq_pins WHERE peer_did = ?", (peer_did,)
            ).fetchone()
            return bool(row and row["pxe_capable"] and row["pxe_inbound"])

    # ── verified inbound key descriptors (the sender's cache) ──────────────

    def replace_peer_inbound_keys(self, peer_did: str, keys: list) -> None:
        """Keep exactly *keys* ``[(epoch, pub_b64u, not_before, not_after)]`` for *peer_did*."""
        with self._conn() as conn:
            conn.execute("DELETE FROM peer_inbound_keys WHERE peer_did = ?", (peer_did,))
            conn.executemany(
                "INSERT OR REPLACE INTO peer_inbound_keys (peer_did, epoch, pub, not_before, not_after)"
                " VALUES (?, ?, ?, ?, ?)",
                [(peer_did, int(e), str(p), int(nb), int(na)) for e, p, nb, na in keys[:8]],
            )

    def all_peer_inbound_keys(self, not_after_min: int = 0, limit: int = 4096 * 4) -> dict:
        """``{peer_did: [(epoch, pub_b64u, not_before, not_after)]}`` still valid at
        *not_after_min*; older rows are deleted."""
        out: dict = {}
        with self._conn() as conn:
            conn.execute("DELETE FROM peer_inbound_keys WHERE not_after < ?", (int(not_after_min),))
            for row in conn.execute(
                    "SELECT peer_did, epoch, pub, not_before, not_after FROM peer_inbound_keys"
                    " ORDER BY peer_did, epoch LIMIT ?", (int(limit),)):
                out.setdefault(row["peer_did"], []).append(
                    (row["epoch"], row["pub"], row["not_before"], row["not_after"]))
        return out

    # ── admission keys (docs/RELAY_ENVELOPE.md "Admission") ────────────────
    #
    # issued_key: the key this gateway gave the peer (it tags envelopes to us
    # with it); issued_sent: the peer took the control message that carries it.
    # given_key: the key the peer gave us (we tag envelopes to it). The slot
    # list is what admission.keys holds: the issued keys and decoys.

    def get_pxe_admission(self, peer_did: str) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM pxe_admission WHERE peer_did = ?", (peer_did,)).fetchone()
            return dict(row) if row else None

    def issue_pxe_admission_key(self, peer_did: str, key_b64u: str) -> None:
        """Set the key we give *peer_did* (not yet sent)."""
        with self._conn() as conn:
            conn.execute(
                """INSERT INTO pxe_admission (peer_did, issued_key, issued_sent, updated_at)
                   VALUES (?, ?, 0, ?)
                   ON CONFLICT(peer_did) DO UPDATE SET issued_key = excluded.issued_key,
                       issued_sent = 0, updated_at = excluded.updated_at""",
                (peer_did, key_b64u, time.time()),
            )

    def mark_pxe_admission_sent(self, peer_did: str, key_b64u: str) -> None:
        with self._conn() as conn:
            conn.execute(
                "UPDATE pxe_admission SET issued_sent = 1 WHERE peer_did = ? AND issued_key = ?",
                (peer_did, key_b64u),
            )

    def unsent_pxe_admission_peers(self, limit: int = 256) -> list:
        with self._conn() as conn:
            return [r["peer_did"] for r in conn.execute(
                "SELECT peer_did FROM pxe_admission WHERE issued_key != '' AND issued_sent = 0 LIMIT ?",
                (int(limit),))]

    def issued_pxe_admission_keys(self) -> list:
        with self._conn() as conn:
            return [r["issued_key"] for r in conn.execute(
                "SELECT issued_key FROM pxe_admission WHERE issued_key != ''")]

    def set_given_pxe_admission_key(self, peer_did: str, key_b64u: str) -> None:
        """Keep the key *peer_did* gave us (replacing an earlier one)."""
        with self._conn() as conn:
            conn.execute(
                """INSERT INTO pxe_admission (peer_did, given_key, updated_at) VALUES (?, ?, ?)
                   ON CONFLICT(peer_did) DO UPDATE SET given_key = excluded.given_key,
                       updated_at = excluded.updated_at""",
                (peer_did, key_b64u, time.time()),
            )

    def given_pxe_admission_keys(self) -> dict:
        with self._conn() as conn:
            return {r["peer_did"]: r["given_key"] for r in conn.execute(
                "SELECT peer_did, given_key FROM pxe_admission WHERE given_key != ''")}

    def drop_pxe_admission(self, peer_did: str) -> Optional[str]:
        """Forget both keys of *peer_did*. Returns the issued key that was dropped."""
        with self._conn() as conn:
            row = conn.execute("SELECT issued_key FROM pxe_admission WHERE peer_did = ?",
                               (peer_did,)).fetchone()
            conn.execute("DELETE FROM pxe_admission WHERE peer_did = ?", (peer_did,))
            return (row["issued_key"] or None) if row else None

    def pxe_admission_slots(self) -> list:
        with self._conn() as conn:
            return [r["slot"] for r in conn.execute("SELECT slot FROM pxe_admission_slots")]

    def replace_pxe_admission_slots(self, slots: list) -> None:
        with self._conn() as conn:
            conn.execute("DELETE FROM pxe_admission_slots")
            conn.executemany("INSERT OR IGNORE INTO pxe_admission_slots (slot) VALUES (?)",
                             [(s,) for s in slots])
