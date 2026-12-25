"""Owner-only WebSocket 64-bit disk streaming sink handlers (up to 2 TiB)."""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import os
from pathlib import Path

from .sealed_part import SealedPartError
from .stream_sink import (
    DIRECT_STREAM_MAX_BYTES,
    DIRECT_STREAM_MAX_SLICE_BYTES,
    NativeStreamSink,
    NativeStreamSource,
    _TRANSFER_ID_RE,
    sweep_stale_parts,
)

logger = logging.getLogger(__name__)


class StreamSinkGatewayMixin:
    _MAX_OPEN_STREAM_SINKS = 4
    _MAX_OPEN_STREAM_SOURCES = 4

    def _stream_data_dir(self) -> Path:
        db = getattr(self.config, "db_path", None)
        if db and db != ":memory:":
            data_dir = os.path.dirname(os.path.abspath(db)) or os.path.expanduser("~/.proxion")
        else:
            data_dir = os.path.expanduser("~/.proxion")
        return Path(data_dir)

    _STREAM_PART_SWEEP_FIRST_DELAY = 60.0
    _STREAM_PART_DEFAULT_MAX_AGE_DAYS = 14

    def _stream_part_max_age_seconds(self) -> float:
        raw = os.environ.get("PROXION_STREAM_PART_MAX_AGE_DAYS", "")
        try:
            days = float(raw) if raw else self._STREAM_PART_DEFAULT_MAX_AGE_DAYS
        except ValueError:
            days = self._STREAM_PART_DEFAULT_MAX_AGE_DAYS
        return max(1.0, days) * 86400

    def _sweep_stream_parts(self) -> int:
        """Remove partial downloads nobody resumed within the configured age."""
        sinks = getattr(self, "_stream_sinks", None) or {}
        in_use = {entry["sink"].part_path for entry in list(sinks.values())}
        removed = sweep_stale_parts(self._stream_downloads_dir(), self._stream_part_max_age_seconds(), in_use=in_use)
        if removed:
            logger.info("Removed %d abandoned partial downloads", removed)
        return removed

    async def _stream_part_sweep_loop(self) -> None:
        await asyncio.sleep(self._STREAM_PART_SWEEP_FIRST_DELAY)
        while True:
            try:
                await asyncio.get_running_loop().run_in_executor(None, self._sweep_stream_parts)
            except OSError:
                logger.warning("Partial download sweep failed")
            await asyncio.sleep(86400)

    def _stream_downloads_dir(self) -> Path:
        dl_dir = self._stream_data_dir() / "downloads"
        dl_dir.mkdir(parents=True, exist_ok=True)
        return dl_dir

    def _stream_uploads_dir(self) -> Path:
        up_dir = self._stream_data_dir() / "uploads"
        up_dir.mkdir(parents=True, exist_ok=True)
        return up_dir

    def _stream_sink_owner_allowed(self, websocket) -> bool:
        identity = self._client_webids.get(websocket)
        if not identity:
            return False
        return bool(self._is_owner_account(websocket, identity))

    async def _send_stream_sink_reply(self, websocket, payload: dict) -> None:
        try:
            await websocket.send(json.dumps(payload))
        except Exception:
            pass

    def _cleanup_stream_sinks(self, websocket) -> None:
        # A closed socket is usually a page reload: keep each part file so the
        # next session can verify its prefix and resume. Explicit abort deletes.
        sinks = getattr(self, "_stream_sinks", None)
        if sinks:
            for key in [k for k, entry in sinks.items() if entry["ws"] is websocket]:
                entry = sinks.pop(key, None)
                if entry:
                    try:
                        entry["sink"].suspend()
                    except Exception:
                        pass
        sources = getattr(self, "_stream_sources", None)
        if sources:
            for key in [k for k, entry in sources.items() if entry["ws"] is websocket]:
                entry = sources.pop(key, None)
                if entry:
                    try:
                        entry["source"].close()
                    except Exception:
                        pass

    async def _handle_stream_sink_open(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        transfer_id = data.get("transfer_id", "")
        if not self._stream_sink_owner_allowed(websocket):
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_AUTH",
            })
            return
        sinks = getattr(self, "_stream_sinks", None)
        if sinks is None:
            sinks = self._stream_sinks = {}
        filename = data.get("filename", "")
        expected_size = data.get("expected_size")
        if type(expected_size) is not int or not (0 <= expected_size <= DIRECT_STREAM_MAX_BYTES):
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_SIZE",
            })
            return
        if transfer_id not in sinks and len(sinks) >= self._MAX_OPEN_STREAM_SINKS:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_BUSY",
            })
            return
        try:
            if transfer_id in sinks:
                if sinks[transfer_id]["ws"] is not websocket:
                    raise PermissionError("Transfer already owned by another session")
                sink = sinks[transfer_id]["sink"]
            else:
                _sealer = getattr(self, "_sealer", None)
                sink = NativeStreamSink(self._stream_downloads_dir(), filename, transfer_id, expected_size,
                                        dek=_sealer.dek if _sealer is not None else None)
                sinks[transfer_id] = {"ws": websocket, "sink": sink}
        except (ValueError, PermissionError, OSError, SealedPartError) as exc:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id,
                "code": "E_INVALID", "message": str(exc),
            })
            return
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_sink_opened", "req_id": req_id, "transfer_id": transfer_id,
            "target": sink.target_path.name, "size": sink.size(),
        })

    async def _handle_stream_sink_write(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        transfer_id = data.get("transfer_id", "")
        sinks = getattr(self, "_stream_sinks", None) or {}
        entry = sinks.get(transfer_id)
        if not self._stream_sink_owner_allowed(websocket) or not entry or entry["ws"] is not websocket:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_AUTH",
            })
            return
        offset = data.get("offset")
        data_b64 = data.get("data_b64", "")
        digest = data.get("block_digest")
        if type(offset) is not int or offset < 0 or not isinstance(data_b64, str):
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_INVALID",
            })
            return
        # Max base64 length for a 4 MiB block is ceil(4 MiB / 3) * 4 = 5,592,408 chars.
        if len(data_b64) == 0 or len(data_b64) > ((DIRECT_STREAM_MAX_SLICE_BYTES + 2) // 3) * 4:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_SIZE",
            })
            return
        try:
            raw = base64.b64decode(data_b64, validate=True)
            written = entry["sink"].write(offset, raw, expected_block_digest=digest if isinstance(digest, str) else None)
        except (binascii.Error, ValueError, PermissionError, RuntimeError, OSError, SealedPartError) as exc:
            sinks.pop(transfer_id, None)
            try:
                entry["sink"].abort()
            except Exception:
                pass
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id,
                "code": "E_WRITE", "message": str(exc),
            })
            return
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_sink_written", "req_id": req_id, "transfer_id": transfer_id,
            "offset": offset, "bytes": written,
        })

    async def _handle_stream_sink_finalize(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        transfer_id = data.get("transfer_id", "")
        sinks = getattr(self, "_stream_sinks", None) or {}
        entry = sinks.get(transfer_id)
        if not self._stream_sink_owner_allowed(websocket) or not entry or entry["ws"] is not websocket:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_AUTH",
            })
            return
        try:
            final_path = entry["sink"].finalize()
            sinks.pop(transfer_id, None)
        except (ValueError, PermissionError, RuntimeError, OSError, SealedPartError) as exc:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id,
                "code": "E_FINALIZE", "message": str(exc),
            })
            return
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_sink_finalized", "req_id": req_id, "transfer_id": transfer_id,
            "filename": final_path.name,
        })

    def _owned_stream_sink(self, websocket, transfer_id):
        sinks = getattr(self, "_stream_sinks", None) or {}
        entry = sinks.get(transfer_id)
        if not self._stream_sink_owner_allowed(websocket) or not entry or entry["ws"] is not websocket:
            return None
        return entry

    async def _handle_stream_sink_read(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        transfer_id = data.get("transfer_id", "")
        entry = self._owned_stream_sink(websocket, transfer_id)
        if not entry:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_AUTH",
            })
            return
        offset = data.get("offset")
        length = data.get("length")
        if type(offset) is not int or type(length) is not int or offset < 0 or length < 0 or length > DIRECT_STREAM_MAX_SLICE_BYTES:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id, "code": "E_SIZE",
            })
            return
        try:
            chunk = entry["sink"].read(offset, length)
        except (ValueError, RuntimeError, OSError, SealedPartError) as exc:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_sink_error", "req_id": req_id, "transfer_id": transfer_id,
                "code": "E_READ", "message": str(exc),
            })
            return
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_sink_chunk", "req_id": req_id, "transfer_id": transfer_id,
            "offset": offset, "bytes": len(chunk), "data_b64": base64.b64encode(chunk).decode("ascii"),
        })

    async def _handle_stream_sink_suspend(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        transfer_id = data.get("transfer_id", "")
        entry = self._owned_stream_sink(websocket, transfer_id)
        if entry:
            self._stream_sinks.pop(transfer_id, None)
            try:
                entry["sink"].suspend()
            except OSError:
                pass
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_sink_suspended", "req_id": req_id, "transfer_id": transfer_id,
        })

    async def _handle_stream_sink_abort(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        transfer_id = data.get("transfer_id", "")
        sinks = getattr(self, "_stream_sinks", None) or {}
        entry = sinks.get(transfer_id)
        if entry and entry["ws"] is websocket:
            sinks.pop(transfer_id, None)
            entry["sink"].abort()
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_sink_aborted", "req_id": req_id, "transfer_id": transfer_id,
        })

    async def _handle_stream_source_open(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        source_id = data.get("source_id", "")
        if not self._stream_sink_owner_allowed(websocket):
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_source_error", "req_id": req_id, "source_id": source_id, "code": "E_AUTH",
            })
            return
        if not isinstance(source_id, str) or not _TRANSFER_ID_RE.match(source_id):
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_source_error", "req_id": req_id, "source_id": source_id, "code": "E_INVALID",
            })
            return
        sources = getattr(self, "_stream_sources", None)
        if sources is None:
            sources = self._stream_sources = {}
        if source_id not in sources and len(sources) >= self._MAX_OPEN_STREAM_SOURCES:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_source_error", "req_id": req_id, "source_id": source_id, "code": "E_BUSY",
            })
            return
        filename = data.get("filename", "")
        try:
            if source_id in sources:
                if sources[source_id]["ws"] is not websocket:
                    raise PermissionError("Source already owned by another session")
                src = sources[source_id]["source"]
            else:
                src = NativeStreamSource(self._stream_uploads_dir(), filename)
                sources[source_id] = {"ws": websocket, "source": src}
        except (FileNotFoundError, ValueError, PermissionError, OSError) as exc:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_source_error", "req_id": req_id, "source_id": source_id,
                "code": "E_INVALID", "message": str(exc),
            })
            return
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_source_opened", "req_id": req_id, "source_id": source_id,
            "filename": src.target_path.name, "size": src.size,
        })

    async def _handle_stream_source_read(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        source_id = data.get("source_id", "")
        sources = getattr(self, "_stream_sources", None) or {}
        entry = sources.get(source_id)
        if not self._stream_sink_owner_allowed(websocket) or not entry or entry["ws"] is not websocket:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_source_error", "req_id": req_id, "source_id": source_id, "code": "E_AUTH",
            })
            return
        offset = data.get("offset")
        length = data.get("length")
        if type(offset) is not int or type(length) is not int or offset < 0 or length < 0 or length > DIRECT_STREAM_MAX_SLICE_BYTES:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_source_error", "req_id": req_id, "source_id": source_id, "code": "E_SIZE",
            })
            return
        try:
            chunk = entry["source"].read_slice(offset, length)
        except (ValueError, PermissionError, RuntimeError, OSError) as exc:
            await self._send_stream_sink_reply(websocket, {
                "type": "stream_source_error", "req_id": req_id, "source_id": source_id,
                "code": "E_READ", "message": str(exc),
            })
            return
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_source_chunk", "req_id": req_id, "source_id": source_id,
            "offset": offset, "bytes": len(chunk),
            "data_b64": base64.b64encode(chunk).decode("ascii"),
        })

    async def _handle_stream_source_close(self, websocket, data: dict) -> None:
        req_id = data.get("req_id", "")
        source_id = data.get("source_id", "")
        sources = getattr(self, "_stream_sources", None) or {}
        entry = sources.get(source_id)
        if entry and entry["ws"] is websocket:
            sources.pop(source_id, None)
            entry["source"].close()
        await self._send_stream_sink_reply(websocket, {
            "type": "stream_source_closed", "req_id": req_id, "source_id": source_id,
        })
