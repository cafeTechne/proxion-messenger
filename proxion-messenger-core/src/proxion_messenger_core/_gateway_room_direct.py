"""Direct-file controls for native rooms.

A member offers a file with an ordinary room message that carries only its
metadata, then trades signed WebRTC signaling with each downloader through
these controls. The gateway passes each control to one device of one room
member and keeps nothing: no queue, no store, and never any file bytes.
"""
from __future__ import annotations

import json
import re

_DID = re.compile(r"did:key:z[1-9A-HJ-NP-Za-km-z]{40,60}")
_ROOM_ID = re.compile(r"[A-Za-z0-9._:-]{1,128}")
_REQUEST_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
CONTROL_MAX = 16384
PROOF_MAX = 2048


class RoomDirectMixin:
    @staticmethod
    def _room_direct_fields(data):
        """(room_id, to_webid, to_device_id, control, proof) or None."""
        room_id, to, device = data.get("room_id"), data.get("to_webid"), data.get("to_device_id")
        control, proof = data.get("control"), data.get("proof")
        if not (isinstance(room_id, str) and _ROOM_ID.fullmatch(room_id)
                and isinstance(to, str) and 0 < len(to) <= 256
                and isinstance(device, str) and _DID.fullmatch(device)
                and isinstance(control, str) and 0 < len(control.encode()) <= CONTROL_MAX
                and isinstance(proof, dict) and len(json.dumps(proof)) <= PROOF_MAX):
            return None
        return room_id, to, device, control, proof

    def _room_direct_members(self, room_id: str) -> set:
        """Current members of a room held here, local or federated."""
        known = set()
        if self._store:
            known |= set(self._store.get_room_members(room_id))
            known |= {m.get("member_did") for m in self._store.get_federated_room_members(room_id) or []
                      if not m.get("departed")}
        room = self._local_rooms.get(room_id) or {}
        known |= {self._client_webids.get(ws) for ws in room.get("members", ())}
        known.discard(None)
        known.discard("")
        return known

    async def _room_direct_deliver(self, room_id, sender, sender_device, to, device, control, proof) -> bool:
        event = json.dumps({"type": "room_direct_control", "room_id": room_id, "from_webid": sender,
                            "from_device_id": sender_device, "control": control, "proof": proof})
        delivered = False
        for ws in self._device_sockets(to, device):
            try:
                await ws.send(event)
                delivered = True
            except Exception:
                pass
        return delivered

    def _room_direct_allowed(self, room_id: str, sender: str, to: str) -> bool:
        if room_id not in self._local_rooms or sender == to:
            return False
        if self._store and self._store.is_room_banned(room_id, sender):
            return False
        members = self._room_direct_members(room_id)
        return sender in members and to in members

    async def _handle_room_direct_control(self, ws, data):
        request_id = data.get("request_id")
        request_id = request_id if isinstance(request_id, str) and _REQUEST_ID.fullmatch(request_id) else None

        async def reply(delivered):
            if request_id:
                await ws.send(json.dumps({"type": "room_direct_control_result", "request_id": request_id,
                                          "delivered": bool(delivered)}))
        fields = self._room_direct_fields(data)
        sender = self._client_webids.get(ws, "")
        sender_device = self._session_device_did.get(ws) or sender
        if (not fields or not sender or not _DID.fullmatch(sender_device)
                or not self._check_room_permission(ws, fields[0])
                or not self._room_direct_allowed(fields[0], sender, fields[1])):
            await reply(False)
            return
        room_id, to, device, control, proof = fields
        if self._sockets_for_exact(to):
            delivered = (not self._is_blocked_for(to, sender)
                         and await self._room_direct_deliver(room_id, sender, sender_device, to, device, control, proof))
        else:
            target = next(iter(self._member_gateways(room_id, to)), "") or self._room_host_gateway(room_id)
            delivered = bool(target) and await self._relay_ephemeral(target, {
                "content_type": "room_direct_control", "room_id": room_id, "from_webid": sender,
                "to_webid": to, "to_device_id": device, "from_device_id": sender_device,
                "control": control, "proof": proof})
        await reply(delivered)

    async def _handle_room_direct_relay(self, data):
        """Inbound control from another gateway (signature and sender binding
        already checked by /relay). Delivered here, or passed on by the room's
        host to the one gateway the target lives on."""
        fields = self._room_direct_fields(data)
        sender, sender_device = data.get("from_webid", ""), data.get("from_device_id")
        if not fields or not isinstance(sender_device, str) or not _DID.fullmatch(sender_device):
            return "400 Bad Request", '{"error":"invalid_room_direct"}'
        room_id, to, device, control, proof = fields
        if not self._room_direct_allowed(room_id, sender, to):
            return "200 OK", '{"status":"received"}'
        if self._sockets_for_exact(to):
            if not self._is_blocked_for(to, sender):
                await self._room_direct_deliver(room_id, sender, sender_device, to, device, control, proof)
        elif self._room_is_hosted_here(room_id):
            origin = {self._norm_gw_url(u) for u in self._member_gateways(room_id, sender)}
            for gw in self._member_gateways(room_id, to):
                if self._norm_gw_url(gw) not in origin:
                    await self._relay_ephemeral(gw, {
                        "content_type": "room_direct_control", "room_id": room_id, "from_webid": sender,
                        "to_webid": to, "to_device_id": device, "from_device_id": sender_device,
                        "control": control, "proof": proof})
                    break
        return "200 OK", '{"status":"received"}'
