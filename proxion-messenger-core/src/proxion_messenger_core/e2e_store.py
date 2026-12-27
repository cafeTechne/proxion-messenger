"""Sealed local state for a client that holds its own E2E keys (the MCP agent):
room keyrings, ratchet sessions, pinned peer keys and decrypted DMs.

Every row is AES-256-GCM under a key derived from the identity's ``state_key``.
Row ids (room ids, peer DIDs) are stored only as keyed tags.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import sqlite3
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA384
from cryptography.hazmat.primitives.kdf.hkdf import HKDF


class E2EStoreError(RuntimeError):
    """A stored row could not be opened (wrong identity or a damaged file)."""


class E2EStore:
    def __init__(self, path: str | Path, state_key: bytes):
        if len(state_key) != 32:
            raise ValueError("state_key must be 32 bytes")
        self._key = bytes(state_key)
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        self._db = sqlite3.connect(path)
        self._db.execute("PRAGMA secure_delete = ON")
        with self._db:
            self._db.execute("CREATE TABLE IF NOT EXISTS sealed ("
                             "tbl TEXT NOT NULL, tag BLOB NOT NULL, box BLOB NOT NULL, "
                             "PRIMARY KEY (tbl, tag))")

    def _tag(self, table: str, row_id: str) -> bytes:
        msg = json.dumps([table, row_id]).encode()
        return hmac.new(self._key, b"tag:" + msg, hashlib.sha384).digest()[:32]

    def _cipher(self, table: str, tag: bytes) -> tuple[AESGCM, bytes]:
        aad = b"proxion-agent-store-v1|" + table.encode() + b"|" + tag
        key = HKDF(SHA384(), 32, salt=b"proxion-agent-store-v1", info=aad).derive(self._key)
        return AESGCM(key), aad

    def _open(self, table: str, tag: bytes, box: bytes) -> tuple[str, object]:
        cipher, aad = self._cipher(table, tag)
        try:
            row_id, value = json.loads(cipher.decrypt(box[:12], box[12:], aad))
        except (InvalidTag, ValueError) as exc:
            raise E2EStoreError(f"cannot open a stored {table} row") from exc
        return row_id, value

    def put(self, table: str, row_id: str, value) -> None:
        self.put_many([(table, row_id, value)])

    def put_many(self, rows) -> None:
        """Write ``(table, row_id, value)`` rows in one transaction."""
        sealed = []
        for table, row_id, value in rows:
            tag = self._tag(table, row_id)
            cipher, aad = self._cipher(table, tag)
            nonce = os.urandom(12)
            plain = json.dumps([row_id, value], separators=(",", ":")).encode()
            sealed.append((table, tag, nonce + cipher.encrypt(nonce, plain, aad)))
        with self._db:
            self._db.executemany("INSERT OR REPLACE INTO sealed VALUES (?, ?, ?)", sealed)

    def get(self, table: str, row_id: str, default=None):
        tag = self._tag(table, row_id)
        row = self._db.execute("SELECT box FROM sealed WHERE tbl = ? AND tag = ?",
                               (table, tag)).fetchone()
        return self._open(table, tag, row[0])[1] if row else default

    def items(self, table: str) -> list:
        rows = self._db.execute("SELECT tag, box FROM sealed WHERE tbl = ? ORDER BY rowid",
                                (table,)).fetchall()
        return [self._open(table, tag, box) for tag, box in rows]

    def delete(self, table: str, row_id: str) -> None:
        with self._db:
            self._db.execute("DELETE FROM sealed WHERE tbl = ? AND tag = ?",
                             (table, self._tag(table, row_id)))

    def close(self) -> None:
        self._db.close()
