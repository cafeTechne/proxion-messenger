"""FileTransferMixin — stored room file history and media dimensions."""
from __future__ import annotations

import base64
import json

WS_MAX_FRAME_BYTES = 4 * 1024 * 1024   # websockets.serve max_size

# Optional natural pixel size of an image/video attachment, so receivers can
# reserve its box before it decodes. Never required; anything that is not an
# int in 1..MAX_MEDIA_DIM (bools excluded) is dropped rather than rejected.
MAX_MEDIA_DIM = 16384


def media_dims(src) -> dict:
    """Return {"width": w, "height": h} when both are valid, else {}."""
    if not isinstance(src, dict):
        return {}
    w, h = src.get("width"), src.get("height")

    def _ok(v) -> bool:
        return isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= MAX_MEDIA_DIM

    return {"width": w, "height": h} if _ok(w) and _ok(h) else {}


def sanitize_file_dims(file_obj):
    """Strip width/height from a relayed file object unless both are valid."""
    if not isinstance(file_obj, dict):
        return file_obj
    clean = {k: v for k, v in file_obj.items() if k not in ("width", "height")}
    clean.update(media_dims(file_obj))
    return clean


class FileTransferMixin:

    def _file_delivery_allowed(self, recipient_webid: str, sender_webid: str) -> bool:
        """Whether a LOCAL file-transfer signal may be delivered to recipient_webid.

        The chunked file path forwarded straight to the target's sockets with no
        relationship or block check, so on a multi-account gateway a blocked or
        unrelated user could push file_offer/file_chunk at any victim — the gate
        the DM path (_handle_local_dm) and the cross-gateway file relay
        (_handle_file_relay) already enforce. Same auth gating as those paths:
        only meaningful when registration proved identity. Under loopback
        single-user dev the browser registers under a session DID (not the
        account DID), so the check is both unenforceable and wrong, hence skipped.
        """
        if not self._auth_enforced():
            return True
        if not self._store:
            return True
        if not (sender_webid and self._store.get_relationship_by_did(sender_webid)):
            return False
        if sender_webid in getattr(self, "_revoked_dids", set()):
            return False
        if self._is_blocked_for(recipient_webid, sender_webid):
            return False
        return True

    # ── Stored room files (history) ──────────────────────────────────────────
    # A room file message keeps its bytes in the store (message_files). History
    # carries only the metadata so it stays small; the browser then asks for the
    # bytes with get_files, which is checked against room membership. E2E DM
    # files are never stored: their history entry is marked unavailable and the
    # browser fills it from its own local copy.

    MAX_GET_FILES = 20

    def _attach_history_files(self, thread_id: str, msgs: list, is_room: bool) -> None:
        if not self._store or not msgs:
            return
        metas = {}
        if is_room:
            metas = self._store.get_message_file_meta(
                thread_id, [m.get("message_id", "") for m in msgs])
        for m in msgs:
            mid = m.get("message_id", "")
            if mid in metas:
                m["file"] = {**metas[mid], "stored": True}
            elif mid.startswith("file-") and str(m.get("content", "")).startswith("📎"):
                name = str(m["content"])[len("📎"):].strip()
                m["file"] = {"filename": name, "unavailable": True}

    def _may_read_room_file(self, websocket, thread_id: str) -> bool:
        room = self._local_rooms.get(thread_id)
        if room is None:
            return False
        if websocket in room.get("members", set()):
            return True
        caller = self._client_webids.get(websocket)
        return bool(caller and self._store and caller in self._store.get_room_members(thread_id))

    async def _handle_get_files(self, websocket, data: dict) -> None:
        ids = data.get("message_ids")
        if not isinstance(ids, list):
            await websocket.send(json.dumps({"type": "error", "code": "E_SCHEMA", "message": "message_ids"}))
            return
        for mid in ids[:self.MAX_GET_FILES]:
            if not isinstance(mid, str) or not mid or len(mid) > 128:
                continue
            rec = self._store.get_message_file(mid) if self._store else None
            # Unknown id and not-a-member answer the same, so the reply does not
            # reveal that a file exists in a room the caller is not in.
            if not rec or not self._may_read_room_file(websocket, rec["thread_id"]):
                await websocket.send(json.dumps({
                    "type": "file_data", "message_id": mid, "available": False}))
                continue
            data_b64 = base64.b64encode(rec.pop("data")).decode()
            thread_id = rec.pop("thread_id")
            await websocket.send(json.dumps({
                "type": "file_data", "message_id": mid, "thread_id": thread_id,
                "available": True, "file": {**rec, "data_b64": data_b64},
            }))
