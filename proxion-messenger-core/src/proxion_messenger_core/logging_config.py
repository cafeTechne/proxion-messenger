"""Structured logging configuration for Proxion Gateway (R13.5)."""
from __future__ import annotations

import contextvars
import json
import logging
import logging.handlers
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from . import log_privacy

# Per-request ID context variable
REQUEST_ID: contextvars.ContextVar[str] = contextvars.ContextVar("request_id", default="")


class _JsonFormatter(log_privacy.RedactingFormatter):
    def format(self, record: logging.LogRecord) -> str:
        obj: dict = {
            "ts": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        rid = REQUEST_ID.get("")
        if rid:
            obj["request_id"] = rid
        for key in ("webid", "room_id", "msg_id", "peer", "from", "request_id"):
            val = record.__dict__.get(key)
            if val is not None:
                obj[key] = log_privacy.redact_value(val) if log_privacy.enabled() else val
        if record.exc_info:
            obj["exc"] = self.formatException(record.exc_info)
        return json.dumps(obj, ensure_ascii=False)


SEALED_LOG_FILE = "proxion.log.sealed"
SEALED_LOG_LABEL = "log"  # records use subkey(dek, "file:log")
_LEN = 4
_MAX_RECORD = 1 << 20


class SealedLogHandler(logging.Handler):
    """Append-only sealed log file.

    Each record is ``u32 length || seal_bytes(session_id || seq || text)``
    (AES-256-GCM under ``subkey(dek, "file:log")``), so every record
    authenticates on its own and the file is only ever appended to. The
    session id and sequence number let a reader spot records dropped from
    the middle or reordered within one run. A torn last record (crash mid
    append) is cut off when the file is next opened. Rotates by size like
    ``RotatingFileHandler`` (``.1`` .. ``.<backup_count>``).
    """

    def __init__(self, path, dek, max_bytes: int = 10_000_000, backup_count: int = 5):
        super().__init__()
        import secrets
        self._path = Path(path)
        self._dek = bytearray(dek)
        self._max_bytes = max_bytes
        self._backup_count = backup_count
        self._session = secrets.token_bytes(16)
        self._seq = 0
        self._path.parent.mkdir(parents=True, exist_ok=True)
        _repair_tail(self._path)
        self._fh = self._open()

    def _open(self):
        import os
        fd = os.open(str(self._path), os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_BINARY", 0), 0o600)
        return os.fdopen(fd, "ab", buffering=0)

    def _rotate(self) -> None:
        import os
        self._fh.close()
        for i in range(self._backup_count - 1, 0, -1):
            src = self._path.with_name(f"{self._path.name}.{i}")
            if src.exists():
                os.replace(src, self._path.with_name(f"{self._path.name}.{i + 1}"))
        if self._backup_count > 0:
            os.replace(self._path, self._path.with_name(f"{self._path.name}.1"))
        else:
            self._path.unlink()
        self._fh = self._open()

    def emit(self, record: logging.LogRecord) -> None:
        from .gateway_vault import seal_bytes
        try:
            text = self.format(record).encode("utf-8")
            self.acquire()
            try:
                body = seal_bytes(self._session + self._seq.to_bytes(8, "big") + text,
                                  self._dek, SEALED_LOG_LABEL)
                import os
                cur = os.fstat(self._fh.fileno()).st_size
                if self._max_bytes and cur and cur + len(body) + _LEN > self._max_bytes:
                    # Each file starts a fresh session at seq 0, so a reader can
                    # tell when records were cut from the front of a file.
                    self._rotate()
                    import secrets
                    self._session = secrets.token_bytes(16)
                    self._seq = 0
                    body = seal_bytes(self._session + self._seq.to_bytes(8, "big") + text,
                                      self._dek, SEALED_LOG_LABEL)
                self._seq += 1
                self._fh.write(len(body).to_bytes(_LEN, "big") + body)
            finally:
                self.release()
        except Exception:
            self.handleError(record)

    def close(self) -> None:
        from .gateway_vault import zeroize
        self.acquire()
        try:
            if not self._fh.closed:
                self._fh.close()
            zeroize(self._dek)
        finally:
            self.release()
        super().close()


def _repair_tail(path: Path) -> None:
    """Truncate a sealed log after its last complete record."""
    if not path.exists():
        return
    good = 0
    with open(path, "r+b") as fh:
        data_len = fh.seek(0, 2)
        fh.seek(0)
        while True:
            head = fh.read(_LEN)
            if len(head) < _LEN:
                break
            n = int.from_bytes(head, "big")
            if n > _MAX_RECORD or good + _LEN + n > data_len:
                break
            fh.seek(n, 1)
            good += _LEN + n
        if good != data_len:
            fh.truncate(good)


def read_sealed_log(path, dek) -> list[str]:
    """Open every record of a sealed log; VaultError on any tampered record
    or a gap or reordering within one session."""
    from .gateway_vault import VaultError, open_bytes
    out: list[str] = []
    seqs: dict[bytes, int] = {}
    data = Path(path).read_bytes()
    pos = 0
    while pos + _LEN <= len(data):
        n = int.from_bytes(data[pos:pos + _LEN], "big")
        blob = data[pos + _LEN:pos + _LEN + n]
        if len(blob) != n:
            raise VaultError("sealed log is truncated")
        plain = open_bytes(blob, dek, SEALED_LOG_LABEL)
        session, seq = plain[:16], int.from_bytes(plain[16:24], "big")
        if seqs.get(session, -1) + 1 != seq:
            raise VaultError("sealed log records are missing or out of order")
        seqs[session] = seq
        out.append(plain[24:].decode("utf-8"))
        pos += _LEN + n
    if pos != len(data):
        raise VaultError("sealed log is truncated")
    return out


def configure_logging(
    json_output: bool = False,
    log_level: str = "INFO",
    log_dir: Optional[str] = None,
    log_dek: Optional[bytes] = None,
) -> None:
    """Install console and (with ``log_dir``) file logging.

    With ``log_dek`` (the gateway vault DEK) the file log is the sealed
    ``proxion.log.sealed`` and no plaintext log file is written.
    """
    log_privacy.install()
    level = getattr(logging, log_level.upper(), logging.INFO)
    handlers: list[logging.Handler] = []

    # Console handler
    console = logging.StreamHandler()
    if json_output:
        console.setFormatter(_JsonFormatter())
    else:
        console.setFormatter(
            log_privacy.RedactingFormatter("%(asctime)s %(levelname)s %(name)s %(message)s")
        )
    handlers.append(console)

    # File handler (rotating, 10 MB × 5)
    if log_dir and log_dek:
        sealed = SealedLogHandler(Path(log_dir) / SEALED_LOG_FILE, log_dek)
        sealed.setFormatter(_JsonFormatter())
        handlers.append(sealed)
    elif log_dir:
        Path(log_dir).mkdir(parents=True, exist_ok=True)
        fh = logging.handlers.RotatingFileHandler(
            Path(log_dir) / "proxion.log",
            maxBytes=10_000_000,
            backupCount=5,
            encoding="utf-8",
        )
        fh.setFormatter(_JsonFormatter())
        handlers.append(fh)

    logging.basicConfig(level=level, handlers=handlers, force=True)
    logging.getLogger("websockets.server").setLevel(logging.CRITICAL)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)


class MemoryRingHandler(logging.Handler):
    """Keeps the last ``capacity`` records in memory and writes nothing to disk.

    Used while the gateway is locked: there is no key for the sealed log yet
    and a plaintext log file would leak. :func:`replay_into_sealed` hands the
    records to the sealed log after unlock.
    """

    def __init__(self, capacity: int = 2000):
        super().__init__()
        from collections import deque
        self.records: "deque[logging.LogRecord]" = deque(maxlen=capacity)

    def emit(self, record: logging.LogRecord) -> None:
        # Resolve the message now so later changes to args cannot alter it.
        try:
            record.msg = record.getMessage()
            record.args = None
        except Exception:
            pass
        self.records.append(record)


def configure_locked_logging(json_output: bool = False, log_level: str = "INFO") -> MemoryRingHandler:
    """Console logging plus an in-memory ring; no log file is opened."""
    configure_logging(json_output=json_output, log_level=log_level, log_dir=None)
    ring = MemoryRingHandler()
    logging.getLogger().addHandler(ring)
    return ring


def replay_into_sealed(ring: MemoryRingHandler) -> int:
    """Write the ring's records to the installed sealed log handler(s), then clear it.

    Returns the number of records written. The console already showed them,
    so they are not repeated there.
    """
    sealed = [h for h in logging.getLogger().handlers if isinstance(h, SealedLogHandler)]
    n = 0
    if sealed:
        for record in list(ring.records):
            for h in sealed:
                h.handle(record)
            n += 1
    ring.records.clear()
    return n
