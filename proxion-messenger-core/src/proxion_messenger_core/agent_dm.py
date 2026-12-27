"""Encrypted direct messages for :class:`~.gateway_client.GatewayClient`.

The agent is one device whose account is its own did:key. It publishes an
X25519 key and a signed MLKEM1024-P384 key, keeps one ratchet session per
contact (:mod:`dm_ratchet`) and a sealed copy of what it sent and received,
since a ratchet message can be opened only once.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import re
import uuid

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from . import dm_ratchet
from .device_xwing import device_xwing_bytes, verify_device_xwing
from .didkey import pub_key_to_did
from .pq_kem import kem1024_keypair
from .room_e2e import b64u, unb64u

logger = logging.getLogger(__name__)

LOCKED = "[could not decrypt]"
_ROOM_SOURCES = ("room", "local_room", "relay")
_WIRE = ("content", "nonce", "msg_num", "pn", "ratchet_pub", "e2e_v", "kem", "pq_pub", "pq_ct", "pq_ref")


class NoPeerKey(RuntimeError):
    """The contact has published no encryption key, so nothing is sent."""


def safety_number(a: str, b: str) -> str:
    """The number both people compare (web/e2e.js safetyNumber)."""
    digest = hashlib.sha256("|".join(sorted([a, b])).encode()).digest()
    return " ".join(str(int.from_bytes(digest[i * 4:i * 4 + 4], "big") % 100000).zfill(5) for i in range(6))


class AgentDMs:
    def __init__(self, store, agent):
        self._store = store
        self._agent = agent
        self.did = pub_key_to_did(agent.identity_pub_bytes)
        self._identity = X25519PrivateKey.from_private_bytes(agent.e2e_keys["dm_x25519"])
        self._kem_seed = agent.e2e_keys["kem_seed"]
        self.pub = b64u(self._identity.public_key().public_bytes_raw())
        self._client = None

    def attach(self, client) -> None:
        self._client = client
        client.add_event_handler(self.on_event)

    def device_key_record(self) -> dict:
        """What ``publish_device_xwing`` takes: the KEM key, signed by this device."""
        xwing = b64u(kem1024_keypair(self._kem_seed)[0])
        signature = self._agent.identity_key.sign(device_xwing_bytes(self.did, xwing))
        return {"xwing_pub": xwing, "xwing_sig": f"{self.did}|{base64.b64encode(signature).decode()}"}

    # ── contacts' keys ────────────────────────────────────────────────────────
    def _remember(self, peer: str, pub: str | None, xwing: str | None = None) -> dict | None:
        """Keep the contact's newest key. A changed key is noted and drops the
        verified mark; a known post-quantum key is never forgotten."""
        known = self._store.get("dm-peer", peer)
        if not pub or unb64u(pub, 32) is None:
            return known
        entry = dict(known or {"pub": pub, "xwing": None, "changed": False, "verified": False})
        if entry["pub"] != pub:
            entry.update(pub=pub, changed=True, verified=False)
        if xwing:
            entry["xwing"] = xwing
        if entry != known:
            self._store.put("dm-peer", peer, entry)
        return entry

    async def peer_keys(self, peer: str) -> dict | None:
        reply = await self._client._request("get_peer_device_keys", "peer_device_keys",
                                            match=lambda ev: ev.get("peer_webid") == peer,
                                            peer_webid=peer)
        for device in reply.get("devices") or []:
            if device.get("device_id") == peer:
                xwing = device.get("xwing_pub")
                if not verify_device_xwing(peer, xwing, device.get("xwing_sig")):
                    xwing = None
                return self._remember(peer, device.get("pub_b64u"), xwing)
        return self._store.get("dm-peer", peer)

    def status(self, peer: str) -> dict:
        entry = self._store.get("dm-peer", peer)
        if not entry:
            return {"encrypted": False}
        session = self._store.get("dm-session", peer)
        return {"encrypted": True, "post_quantum": bool(session and session.get("pq")),
                "safety_number": safety_number(self.pub, entry["pub"]),
                "verified": entry["verified"], "key_changed": entry["changed"]}

    def verify(self, peer: str, number: str) -> bool:
        entry = self._store.get("dm-peer", peer)
        if not entry or "".join(number.split()) != safety_number(self.pub, entry["pub"]).replace(" ", ""):
            return False
        self._store.put("dm-peer", peer, {**entry, "verified": True, "changed": False})
        return True

    # ── sending ───────────────────────────────────────────────────────────────
    async def send(self, peer: str, text: str) -> dict:
        keys = await self.peer_keys(peer)
        if not keys:
            raise NoPeerKey("no_encryption_key: this contact has published no key here, so nothing was sent")
        session, wire = dm_ratchet.encrypt(self._store.get("dm-session", peer), text,
                                           peer_pub=keys["pub"], peer_xwing=keys["xwing"])
        # Saved before sending: a message key is never used twice.
        self._store.put("dm-session", peer, session)
        message_id = str(uuid.uuid4())
        # The thread the contact already writes in; else named as web/profile.js does.
        thread = self._store.get("dm-thread-of", peer) or "local-" + re.sub(r"[^a-zA-Z0-9]", "-", peer)
        echo = await self._client._request("local_dm", "message", target_webid=peer, thread_id=thread,
                                           message_id=message_id, e2e=True, x25519_pub=self.pub,
                                           match=lambda ev: ev.get("message_id") == message_id, **wire)
        self._store.put("dm-text", message_id, {"text": text})
        self._note_thread(echo.get("thread_id"), peer)
        return {"message_id": message_id, "thread_id": echo.get("thread_id"),
                "content": text, "encrypted": True}

    # ── receiving ─────────────────────────────────────────────────────────────
    async def on_event(self, event: dict) -> None:
        kind = event.get("type")
        if kind == "message_deleted" and event.get("message_id"):
            self._store.delete("dm-text", event["message_id"])
            return
        peer, message_id = event.get("from_webid"), event.get("message_id")
        if (kind != "message" or event.get("source") in _ROOM_SOURCES[:2] or event.get("room_id")
                or not (event.get("e2e") and event.get("nonce")) or not peer or not message_id
                or peer == self.did or self._store.get("dm-text", message_id)):
            return
        known = self._store.get("dm-peer", peer)
        if not known or not known["xwing"]:
            known = await self.peer_keys(peer)
        entry = self._remember(peer, event.get("x25519_pub")) or known
        if not entry:
            logger.warning("encrypted DM from a contact with no key; left unread")
            return
        try:
            session, text = dm_ratchet.decrypt(
                self._store.get("dm-session", peer), {k: event[k] for k in _WIRE if k in event},
                identity=self._identity, kem_seed=self._kem_seed, peer_pub=entry["pub"],
                peer_requires_pq=bool(entry["xwing"]))
        except dm_ratchet.RatchetError as exc:
            logger.warning("could not decrypt a DM: %s", exc)
            return
        self._store.put_many([("dm-session", peer, session), ("dm-text", message_id, {"text": text})])
        self._note_thread(event.get("thread_id"), peer)

    # ── threads ───────────────────────────────────────────────────────────────
    def _note_thread(self, thread_id: str | None, peer: str) -> None:
        """The gateway lists a thread only for whoever started it, so the agent
        keeps its own record of the ones it has written or read in."""
        if thread_id:
            self._store.put("dm-thread-of", peer, thread_id)
        if thread_id and not self._store.get("dm-thread", thread_id):
            self._store.put("dm-thread", thread_id, {"thread_id": thread_id, "peer_webid": peer})

    def threads(self, listed: list) -> list:
        """``listed`` (from the gateway) plus the threads only the agent knows."""
        seen = {t.get("thread_id") for t in listed}
        return listed + [value for _, value in self._store.items("dm-thread")
                         if value["thread_id"] not in seen]

    def knows(self, message_id: str) -> bool:
        return bool(self._store.get("dm-text", message_id))

    def open_history(self, messages: list) -> list:
        out = []
        for m in messages:
            if m.get("e2e") and m.get("source") == "dm":
                cached = self._store.get("dm-text", m.get("message_id") or "")
                m = {**m, "content": cached["text"] if cached else LOCKED,
                     "encrypted": True, "locked": not cached}
            out.append(m)
        return out
