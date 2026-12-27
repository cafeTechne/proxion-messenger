"""Encrypted rooms for :class:`~.gateway_client.GatewayClient`: notes which
rooms are encrypted, asks their owners for keys, and seals and opens messages.
An encrypted room is never written to in plain text, even before its key has
arrived.
"""

from __future__ import annotations

import asyncio
import logging

from . import room_e2e
from .didkey import pub_key_to_did

logger = logging.getLogger(__name__)

LOCKED = "[could not decrypt]"
_ROOM_SOURCES = ("room", "local_room", "relay")
HISTORY_FOR_KEYS = 500


def edit_binding(message_id: str) -> str:
    return message_id + "#edit"


class AgentRooms:
    def __init__(self, store, agent, *, key_wait: float = 8.0):
        self._store = store
        self.keys = room_e2e.MemberRoomKeys(
            store, agent.identity_key, pub_key_to_did(agent.identity_pub_bytes),
            agent.e2e_keys["kem_seed"])
        self._key_wait = key_wait
        self._client = None
        self._announced: set = set()
        self._ready: dict = {}

    @property
    def store(self):
        return self._store

    def attach(self, client) -> None:
        self._client = client
        client.add_event_handler(self.on_event)

    def reset(self) -> None:
        """A new connection: ask again for any key still missing."""
        self._announced.clear()

    # ── what the gateway says ────────────────────────────────────────────────
    def encrypted(self, room_id: str) -> bool:
        return bool(self._store.get("e2e-room", room_id)) or self.keys.status(room_id)["e2e"]

    def note_rooms(self, rooms) -> None:
        for room in rooms or []:
            room_id = room.get("id") or room.get("room_id")
            if room_id and room.get("e2e") is True and not room.get("pod_room"):
                self._store.put("e2e-room", room_id, True)

    def _ingest(self, room_id: str, content: str, sender: str) -> None:
        if self.keys.receive(room_id, content, sender) and self.keys.status(room_id)["ready"]:
            self._ready.setdefault(room_id, asyncio.Event()).set()

    async def on_event(self, event: dict) -> None:
        kind = event.get("type")
        if kind == "rooms":
            self.note_rooms(event.get("rooms"))
        elif kind == "room_joined":
            self.note_rooms([event])
        elif kind == "message" and event.get("source") in _ROOM_SOURCES:
            room_id = event.get("thread_id") or event.get("room_id")
            content = event.get("content")
            if room_id and room_e2e.is_key_control(content):
                self._ingest(room_id, content, event.get("from_webid"))

    def ingest_history(self, room_id: str, messages: list) -> None:
        for m in sorted(messages, key=lambda m: str(m.get("timestamp") or "")):
            if room_e2e.is_key_control(m.get("content")):
                self._ingest(room_id, m["content"], m.get("from_webid"))

    # ── keys ──────────────────────────────────────────────────────────────────
    async def announce(self, room_id: str) -> None:
        if room_id in self._announced or self.keys.status(room_id)["ready"]:
            return
        self._announced.add(room_id)
        try:
            await self._client._send_room_content(room_id, self.keys.keyreq_content(room_id))
        except Exception:
            self._announced.discard(room_id)
            raise

    async def require_key(self, room_id: str) -> None:
        """Wait briefly for the owner's answer; raise when there is none."""
        if self.keys.status(room_id)["ready"]:
            return
        ready = self._ready.setdefault(room_id, asyncio.Event())
        ready.clear()
        self.ingest_history(room_id, await self._client._history(room_id, HISTORY_FOR_KEYS))
        if self.keys.status(room_id)["ready"]:
            return
        await self.announce(room_id)
        try:
            await asyncio.wait_for(ready.wait(), self._key_wait)
        except asyncio.TimeoutError:
            raise room_e2e.RoomKeyUnavailable(
                "room_key_unavailable: this room is encrypted and its owner has not sent the key yet; "
                "try again once the owner is online") from None

    async def seal(self, room_id: str, message_id: str, text: str, *, edit: bool = False) -> str:
        await self.require_key(room_id)
        return self.keys.seal(room_id, edit_binding(message_id) if edit else message_id, text)

    # ── reading ───────────────────────────────────────────────────────────────
    def open_message(self, room_id: str, message: dict) -> dict:
        content = message.get("content")
        if not room_e2e.parse_message(content):
            return message
        message_id, sender = message.get("message_id"), message.get("from_webid")
        text = self.keys.open(room_id, content, message_id, sender)
        if text is None:
            text = self.keys.open(room_id, content, edit_binding(message_id or ""), sender)
        return {**message, "content": LOCKED if text is None else text,
                "encrypted": True, "locked": text is None}

    def open_history(self, room_id: str, messages: list) -> list:
        self.ingest_history(room_id, messages)
        return [self.open_message(room_id, m) for m in messages
                if not room_e2e.is_key_control(m.get("content"))]
