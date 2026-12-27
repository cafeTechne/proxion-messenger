"""Async WebSocket client for the Proxion gateway.

A minimal, dependency-light client that speaks the same WebSocket protocol the
browser app uses: connect, receive the ``config`` event, ``register`` a
did:key identity (answering an ``auth_challenge`` by signing the nonce with the
Ed25519 identity key when the gateway requires auth), then issue commands and
await their typed responses.

This is the transport the MCP server (mcp_server.py) drives so an AI agent can
participate in Proxion as a first-class, signed identity. Going through the
gateway means the agent is subject to the very same consent, contact and
membership gating a human client is, with no separate code path to keep in sync.

One reader task owns the socket. Requests are serialized (one command in flight
at a time) and wait for a matching response; every other event goes, in arrival
order, to the registered handlers. The queue is bounded: if handlers fall too
far behind, the connection is closed so the caller reconnects and resyncs,
rather than silently losing events.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import uuid

from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from .persist import AgentState
from .didkey import pub_key_to_did
from .agent_dm import AgentDMs, NoPeerKey
from .room_e2e import RoomKeyUnavailable

logger = logging.getLogger(__name__)

EVENT_QUEUE_LIMIT = 5000


def gateway_ssl_context(cafile: str | None = None):
    """TLS context for a ``wss://`` gateway: system roots, plus ``cafile``.

    Verification stays on. A self-signed gateway cert is trusted by pointing
    ``cafile`` at it, never by turning checks off.
    """
    import ssl
    ctx = ssl.create_default_context()
    if cafile:
        ctx.load_verify_locations(cafile=cafile)
        # The self-signed gateway cert is a leaf used as its own trust anchor;
        # strict mode (default since Python 3.13) rejects that shape.
        ctx.verify_flags &= ~getattr(ssl, "VERIFY_X509_STRICT", 0)
    return ctx


class GatewayError(RuntimeError):
    """A gateway command returned an ``error`` event or auth failed."""


class GatewayClient:
    """A single authenticated client connection to a Proxion gateway.

    Parameters
    ----------
    url:
        WebSocket URL of the gateway: ``ws://127.0.0.1:7474`` for the desktop
        app's gateway, ``wss://127.0.0.1:7474`` for ``python run_gateway.py``
        (which serves TLS with a self-signed cert by default).
    agent:
        The :class:`AgentState` whose Ed25519 identity this client registers as.
    display_name:
        Human-readable name announced on register (truncated to 100 chars).
    cafile:
        For a ``wss://`` URL, a PEM file to trust in addition to the system
        roots, e.g. the gateway's self-signed ``<data dir>/tls/cert.pem``.
    """

    def __init__(self, url: str, agent: AgentState, display_name: str = "Proxion Agent",
                 cafile: str | None = None, queue_limit: int = EVENT_QUEUE_LIMIT,
                 rooms=None):
        self._url = url
        self._cafile = cafile
        self._agent = agent
        self._display_name = display_name
        self._ws = None
        self._handlers: list = []               # async callables taking one event
        self._queue_limit = queue_limit
        self._events: asyncio.Queue | None = None
        self._waiter: tuple | None = None       # (types, match, future)
        self._tasks: list = []
        self._lock = asyncio.Lock()             # one command in flight at a time
        pub = agent.identity_pub.public_bytes(Encoding.Raw, PublicFormat.Raw)
        self.did = pub_key_to_did(pub)
        # AgentRooms (agent_e2e.py) for a client that holds E2E keys.
        self.rooms = rooms
        self._room_e2e: dict = {}               # room id -> encrypted, fixed at creation
        # AgentDMs (agent_dm.py), with the same keys and sealed store.
        self.dms = None
        if rooms is not None:
            rooms.attach(self)
            self.dms = AgentDMs(rooms.store, agent)
            self.dms.attach(self)

    # ── connection / handshake ────────────────────────────────────────────────
    async def connect(self, timeout: float = 10.0) -> None:
        """Open the socket and complete registration (signing the challenge)."""
        import websockets
        kwargs = {}
        if self._url.startswith("wss://"):
            kwargs["ssl"] = gateway_ssl_context(self._cafile)
        self._ws = await websockets.connect(self._url, **kwargs)
        self._events = asyncio.Queue(maxsize=self._queue_limit)
        if self.rooms is not None:
            self.rooms.reset()
        self._tasks = [asyncio.ensure_future(self._read_loop(self._ws)),
                       asyncio.ensure_future(self._dispatch_loop(self._events))]

        reg = {"cmd": "register", "did": self.did, "display_name": self._display_name}
        if getattr(self._agent, "webid", None):
            reg["webid"] = self._agent.webid
        if self.dms is not None:
            reg["x25519_pub"] = self.dms.pub
        resp = await self._exchange(reg, {"auth_challenge", "registered", "auth_failed"}, timeout)
        if resp.get("type") == "auth_challenge":
            resp = await self._answer_challenge(resp["nonce"], timeout)
        if resp.get("type") == "auth_failed":
            raise GatewayError(f"auth failed: {resp.get('reason', 'unknown')}")
        if resp.get("type") != "registered":
            raise GatewayError("registration did not complete")
        if self.dms is not None:
            # Its answer also follows anything held for us while we were away.
            await self._request("publish_device_xwing", "device_xwing_published",
                                **self.dms.device_key_record())
            await self._settle()

    async def _answer_challenge(self, nonce: str, timeout: float) -> dict:
        sig = self._agent.identity_key.sign(nonce.encode())
        sig_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=").decode()
        return await self._exchange(
            {"cmd": "auth_response", "nonce": nonce, "signature": sig_b64},
            {"registered", "auth_failed"}, timeout)

    @property
    def connected(self) -> bool:
        return self._ws is not None

    def add_event_handler(self, handler) -> None:
        """Call ``await handler(event)`` for every event that is not the response
        to a request, one at a time and in arrival order. A handler may issue
        requests. Register before :meth:`connect` to see the initial snapshot."""
        self._handlers.append(handler)

    async def close(self) -> None:
        ws, self._ws = self._ws, None
        tasks, self._tasks = self._tasks, []
        current = asyncio.current_task()
        for task in tasks:
            if task is not current:
                task.cancel()
        self._fail_waiter("connection closed")
        if ws is not None:
            await ws.close()

    # ── low-level send / receive ──────────────────────────────────────────────
    async def _raw_send(self, payload: dict) -> None:
        if self._ws is None:
            raise GatewayError("not connected")
        await self._ws.send(json.dumps(payload))

    def _fail_waiter(self, reason: str) -> None:
        if self._waiter and not self._waiter[2].done():
            self._waiter[2].set_exception(GatewayError(reason))

    async def _read_loop(self, ws) -> None:
        reason = "connection closed"
        try:
            async for raw in ws:
                ev = json.loads(raw)
                waiter = self._waiter
                if waiter and not waiter[2].done():
                    types, match, future = waiter
                    if ev.get("type") in types and (match is None or match(ev)):
                        future.set_result(ev)
                        continue
                    if ev.get("type") == "error":
                        future.set_exception(GatewayError(
                            ev.get("message") or ev.get("reason") or "gateway error"))
                        continue
                if self._handlers:
                    try:
                        self._events.put_nowait(ev)
                    except asyncio.QueueFull:
                        reason = "event queue overflow; reconnect to resync"
                        logger.warning("gateway client: %s", reason)
                        break
                    await asyncio.sleep(0)      # let the dispatcher keep pace
        except Exception as exc:
            reason = f"connection lost: {exc}"
        finally:
            if self._ws is ws:
                self._ws = None
                self._fail_waiter(reason)
                await ws.close()

    async def _dispatch_loop(self, events: asyncio.Queue) -> None:
        while True:
            ev = await events.get()
            try:
                for handler in self._handlers:
                    try:
                        await handler(ev)
                    except Exception:
                        logger.exception("gateway client: handler failed for %r", ev.get("type"))
            finally:
                events.task_done()

    async def _settle(self) -> None:
        """Wait until the events received so far have been handled. Not for use
        inside a handler."""
        if self._events is not None and self._handlers:
            await self._events.join()

    async def _exchange(self, payload: dict, types: set, timeout: float, match=None) -> dict:
        """Send ``payload`` and wait for the first later event that fits."""
        future = asyncio.get_running_loop().create_future()
        self._waiter = (types, match, future)
        try:
            await self._raw_send(payload)
            return await asyncio.wait_for(future, timeout)
        except asyncio.TimeoutError:
            raise GatewayError(f"timed out waiting for {sorted(types)!r}") from None
        finally:
            self._waiter = None

    async def _request(self, cmd: str, expect: str, timeout: float = 8.0,
                       match=None, **fields) -> dict:
        """Send a command and await the response of the expected type."""
        async with self._lock:
            return await self._exchange({"cmd": cmd, **fields}, {expect}, timeout, match)

    # ── high-level operations (mapped to MCP tools) ───────────────────────────
    async def whoami(self) -> dict:
        return {"did": self.did, "display_name": self._display_name,
                "webid": getattr(self._agent, "webid", None)}

    async def list_rooms(self) -> list:
        resp = await self._request("get_rooms", "rooms")
        rooms = resp.get("rooms", [])
        if self.rooms is not None:
            self.rooms.note_rooms(rooms)
        return rooms

    async def list_dms(self) -> list:
        resp = await self._request("get_dms", "dms")
        dms = resp.get("dms", [])
        if self.dms is not None:
            await self._settle()
            dms = self.dms.threads(dms)
        return dms

    async def create_room(self, name: str) -> dict:
        resp = await self._request("chat_room_create", "room_created", name=name)
        return {"room_id": resp.get("room_id"), "code": resp.get("code")}

    async def join_room(self, code: str) -> dict:
        resp = await self._request("join_room", "room_joined", code=code)
        if self.rooms is not None:
            self.rooms.note_rooms([resp])
            if resp.get("e2e") is True:
                await self.rooms.announce(resp["room_id"])
        return {"room_id": resp.get("room_id"), "name": resp.get("name")}

    async def _encrypted_room(self, room_id: str) -> bool:
        """Whether ``room_id`` needs sealing. Without keys (no :attr:`rooms`)
        an encrypted room is refused rather than written in plain text."""
        if self.rooms is not None and self.rooms.encrypted(room_id):
            return True
        if room_id not in self._room_e2e:
            listed = await self.list_rooms()
            found = [r.get("e2e") is True for r in listed if (r.get("id") or r.get("room_id")) == room_id]
            if found:
                self._room_e2e[room_id] = found[0]
        flagged = self._room_e2e.get(room_id, False)
        if flagged and self.rooms is None:
            raise GatewayError("this room is encrypted; set PROXION_AGENT_STATE so the agent can hold keys")
        return flagged

    async def _send_room_content(self, room_id: str, content: str, message_id: str | None = None) -> dict:
        # The sender picks the id (encrypted rooms bind it into the ciphertext),
        # and it tells this echo apart from another member's message.
        message_id = message_id or str(uuid.uuid4())
        return await self._request("send_room", "message", room_id=room_id, content=content,
                                   message_id=message_id,
                                   match=lambda ev: ev.get("message_id") == message_id)

    async def send_room(self, room_id: str, content: str) -> dict:
        message_id, wire = str(uuid.uuid4()), content
        if await self._encrypted_room(room_id):
            wire = await self.rooms.seal(room_id, message_id, content)
        resp = await self._send_room_content(room_id, wire, message_id)
        return {"message_id": resp.get("message_id"), "content": content}

    async def send_dm(self, target_did: str, content: str) -> dict:
        """Send a gateway-local DM to a contact's did:key. Subject to the same
        contact/consent gating the gateway enforces for any client. With keys
        (:attr:`dms`) it is encrypted, or not sent at all."""
        if self.dms is not None:
            try:
                return await self.dms.send(target_did, content)
            except NoPeerKey as exc:
                raise GatewayError(str(exc)) from None
        resp = await self._request("local_dm", "message", target_webid=target_did, content=content)
        return {"message_id": resp.get("message_id"), "content": resp.get("content", content)}

    async def _history(self, thread_id: str, limit: int) -> list:
        resp = await self._request("get_local_history", "local_history",
                                   thread_id=thread_id, limit=limit)
        return resp.get("messages", [])

    async def read_history(self, thread_id: str, limit: int = 50) -> list:
        await self._settle()
        messages = await self._history(thread_id, limit)
        if self.rooms is None:
            return messages
        messages = self.dms.open_history(messages)
        if self.rooms.encrypted(thread_id):
            try:
                await self.rooms.require_key(thread_id)
            except RoomKeyUnavailable:
                pass    # shown as locked
        return self.rooms.open_history(thread_id, messages)

    async def search(self, query: str) -> list:
        resp = await self._request("search", "search_results", query=query)
        results = resp.get("results", [])
        if self.rooms is None:
            return results
        # The gateway only sees ciphertext for encrypted rooms: search those here.
        needle = query.casefold()
        for room in await self.list_rooms():
            room_id = room.get("id") or room.get("room_id")
            if room_id and self.rooms.encrypted(room_id):
                results += [{**m, "thread_id": room_id}
                            for m in await self.read_history(room_id, 200)
                            if not m.get("locked") and needle in str(m.get("content", "")).casefold()]
        for thread in await self.list_dms():
            thread_id = thread.get("thread_id")
            if thread_id:
                results += [{**m, "thread_id": thread_id}
                            for m in await self.read_history(thread_id, 200)
                            if m.get("encrypted") and not m.get("locked")
                            and needle in m["content"].casefold()]
        return results

    async def edit_message(self, thread_id: str, message_id: str, text: str) -> dict:
        """Edit a previously sent message in a room or DM thread. Only the
        original sender may edit their own message; the gateway rejects
        anyone else's attempt."""
        if self.dms is not None and self.dms.knows(message_id) and not self.rooms.encrypted(thread_id):
            raise GatewayError("editing an encrypted direct message is not supported; delete it and send again")
        wire = text
        if await self._encrypted_room(thread_id):
            wire = await self.rooms.seal(thread_id, message_id, text, edit=True)
        resp = await self._request("edit_local_message", "message_edited",
                                   thread_id=thread_id, message_id=message_id, content=wire,
                                   match=lambda ev: ev.get("message_id") == message_id)
        return {"message_id": resp.get("message_id"), "content": text}

    async def delete_message(self, thread_id: str, message_id: str) -> dict:
        """Delete a previously sent message in a room or DM thread. Only the
        original sender may delete their own message."""
        resp = await self._request("delete_local_message", "message_deleted",
                                   thread_id=thread_id, message_id=message_id,
                                   match=lambda ev: ev.get("message_id") == message_id)
        return {"message_id": resp.get("message_id"), "thread_id": resp.get("thread_id")}

    async def react(self, thread_id: str, message_id: str, emoji: str) -> dict:
        """React to a message with an emoji, in a room or a DM thread.

        The gateway keys a reaction target by room_id for a room or cert_id
        for a DM thread, so thread_id is sent as both: whichever one matches
        the caller's actual thread is the one the gateway uses, the same
        thread_id addressing read_history and edit_message already rely on.
        """
        resp = await self._request("add_reaction", "reaction_added",
                                   room_id=thread_id, cert_id=thread_id,
                                   message_id=message_id, emoji=emoji,
                                   match=lambda ev: ev.get("message_id") == message_id)
        return {"message_id": resp.get("message_id"), "emoji": resp.get("emoji")}

    async def e2e_status(self, contact: str) -> dict:
        """Whether DMs with ``contact`` are encrypted, and the safety number."""
        if self.dms is None:
            return {"encrypted": False, "reason": "this agent has no saved identity to hold keys"}
        await self.dms.peer_keys(contact)
        return self.dms.status(contact)

    async def verify_contact(self, contact: str, safety_number: str) -> dict:
        """Mark a contact's key as checked, if the number they read out matches."""
        if self.dms is None or not self.dms.verify(contact, safety_number):
            raise GatewayError("the safety number does not match this contact's key")
        return self.dms.status(contact)

    async def get_room_members(self, room_id: str) -> list:
        resp = await self._request("get_room_members", "room_members", room_id=room_id)
        return resp.get("members", [])
