"""MiscHandlerMixin — presence, identity, session, pod-mgmt, and utility command handlers.

Mixin class: add to ProxionGateway's MRO so all methods share `self`.
Requires on self: _client_webids, _user_presence, _display_names, _store,
                  _webid_sockets, _session_meta, _voice_sessions, _pod_webid,
                  _pod_url, dm_clients, room_memberships, agent, config, stash,
                  read_state, blocklist, broadcast(), _any_socket(),
                  _ws_public_url(), _proxion_address(), _make_turn_creds(),
                  _connect_css_sync(), _reconnect_stored_pod_sync(),
                  _ensure_pod_room_containers().
"""
from __future__ import annotations

from .command_validation import contact_request_correlation

from .network import async_validate_url
import asyncio
import hashlib
import json
import logging
import re
from datetime import datetime, timezone

logger = logging.getLogger("proxion_messenger_core.gateway")

_PUSH_SUB_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")


class MiscHandlerMixin:

    async def _push_presence_to_contacts(self, webid: str, event: dict) -> None:
        """Send a presence event to *webid*'s own sessions and its contacts on this
        gateway, not every connected socket. A raw broadcast leaked presence state
        and the free-text status_message to non-contacts on a multi-account
        gateway, contradicting get_all_presence which already filters to
        relationships."""
        recipients = {webid}
        if self._store:
            try:
                for rel in (self._store.list_relationships(webid) or []):
                    peer = rel.get("peer_did") or ""
                    if peer:
                        recipients.add(peer)
            except Exception:
                pass
        payload = json.dumps(event, default=str)
        seen = set()
        for wid in recipients:
            for ws in self._sockets_for(wid):
                if id(ws) in seen:
                    continue
                seen.add(id(ws))
                try:
                    await ws.send(payload)
                except Exception:
                    pass

    async def _handle_set_presence(self, websocket, data: dict) -> None:
        status = data.get("status", "online")
        status_message = data.get("status_message", "").strip()
        if len(status_message) > 100:
            status_message = status_message[:100]

        webid = self._client_webids.get(websocket)

        if webid and status in ("online", "away", "busy", "offline"):
            now = datetime.now(timezone.utc).isoformat()
            old_presence = self._user_presence.get(webid, {})
            last_active = old_presence.get("last_active_at", now) if status != "offline" else now

            self._user_presence[webid] = {
                "status": status,
                "status_message": status_message,
                "updated_at": now,
                "last_active_at": last_active
            }
            _presence_event = {
                "type": "presence_update",
                "webid": webid,
                "status": status,
                "status_message": status_message,
                "updated_at": now,
                "last_active_at": last_active
            }
            await self._push_presence_to_contacts(webid, _presence_event)

        from .presence import set_presence
        _pc_entry = self._any_pod_client_entry()
        if _pc_entry:
            _, client = _pc_entry
            try:
                set_presence(client, status, webid if webid else "unknown")
                logger.info(f"Presence set to: {status}")
            except Exception as e:
                logger.debug(f"Failed to set presence on pod: {e}")

        # Relay presence to the caller's contacts on other gateways (fire-and-forget)
        if webid and status in ("online", "away", "busy", "offline"):
            asyncio.create_task(self._relay_presence_to_contacts(webid, status, status_message))

        await websocket.send(json.dumps({"type": "presence_set", "status": status, "status_message": status_message}))

    async def _relay_presence_to_contacts(self, webid: str, status: str,
                                          status_message: str = "",
                                          display_name: str = "") -> None:
        """Send *webid*'s presence (and current display name) to the gateways of
        its contacts that live elsewhere.

        Federated contacts know this side by the GATEWAY did (relationships are
        keyed gateway to gateway), so the relay speaks as the gateway did; the
        receiver binds from_webid to the envelope signer. Contacts with a live
        session on this gateway already got the local presence_update."""
        if not webid or not self._store or status not in ("online", "away", "busy", "offline"):
            return
        try:
            rels = self._store.list_relationships(webid) or []
        except Exception:
            return
        if not display_name:
            try:
                display_name = self._store.get_display_name(webid) or ""
            except Exception:
                display_name = ""
        gateways = set()
        for rel in rels:
            peer = rel.get("peer_did") or ""
            if not peer or self._sockets_for(peer):
                continue
            gw = self._resolve_peer_gateway(peer)
            if gw:
                gateways.add(gw.replace("wss://", "https://").replace("ws://", "http://").rstrip("/"))
        if not gateways:
            return
        now_iso = datetime.now(timezone.utc).isoformat()
        for gw in gateways:
            payload = {
                "content_type": "presence",
                "from_webid": self._own_gateway_did(),
                "status": status,
                "status_message": (status_message or "")[:100],
                "updated_at": now_iso,
            }
            if display_name:
                payload["display_name"] = display_name.strip()[:100]
            try:
                await self._relay_ephemeral(gw, payload)
            except Exception:
                logger.debug("presence relay to %s failed", gw, exc_info=True)

    async def _handle_resolve_did(self, websocket, data: dict) -> None:
        did = data.get("did", "").strip()
        try:
            from .didkey import did_to_pub_key
            did_to_pub_key(did)
            await websocket.send(json.dumps({
                "type": "did_resolved",
                "did": did,
                "webid": did,
            }))
        except Exception as exc:
            await websocket.send(json.dumps({
                "type": "error",
                "message": f"Cannot resolve DID: {exc}",
            }))

    async def _handle_get_presence(self, websocket, data: dict) -> None:
        webid = data.get("webid")
        if webid and webid in self._user_presence:
            presence = self._user_presence[webid]
            await websocket.send(json.dumps({
                "type": "presence",
                "webid": webid,
                "status": presence["status"],
                "status_message": presence.get("status_message", ""),
                "updated_at": presence["updated_at"],
                "last_active_at": presence.get("last_active_at", presence["updated_at"])
            }))
        else:
            now = datetime.now(timezone.utc).isoformat()
            await websocket.send(json.dumps({
                "type": "presence",
                "webid": webid,
                "status": "offline",
                "status_message": "",
                "updated_at": now,
                "last_active_at": now
            }))

    async def _handle_get_all_presence(self, websocket, data: dict) -> None:
        caller_webid = self._client_webids.get(websocket, "")
        # Collect the caller's known contacts from the relationship store.
        allowed: set = {caller_webid}
        if self._store and caller_webid:
            try:
                for rel in (self._store.list_relationships(caller_webid) or []):
                    # LocalStore.list_relationships returns dicts with 'peer_did'
                    peer = rel.get("peer_did") or ""
                    if peer:
                        allowed.add(peer)
            except Exception as exc:
                logger.debug("Failed to fetch relationships for presence filter: %s", exc)
                pass
        filtered = {wid: data for wid, data in self._user_presence.items() if wid in allowed}
        await websocket.send(json.dumps({
            "type": "all_presence",
            "presence": filtered
        }, default=str))

    # NOTE: the real _handle_join_voice_channel lives in VoiceHandlerMixin
    # (_gateway_voice.py) and wins via MRO (VoiceHandlerMixin is first in the
    # ProxionGateway bases). A duplicate stub used to sit here that broadcast a
    # presence event with the GATEWAY's DID (not the joiner's) and tracked no
    # membership — dead, shadowed, and a latent hazard if the mixin order ever
    # changed. Removed.

    async def _handle_get_identity(self, websocket, data: dict) -> None:
        client_did = self._client_webids.get(websocket, "")
        resp = {
            "type": "identity",
            "webid": self.agent.identity_pub_bytes.hex(),
            "pub_hex": self.agent.identity_pub_bytes.hex(),
            "did": client_did,
            "turn_url": self.config.turn_url,
        }
        # Send time-limited TURN credentials instead of the raw shared secret
        turn_creds = self._make_turn_creds(client_did or "anon")
        if turn_creds:
            resp["turn"] = turn_creds
        await websocket.send(json.dumps(resp))

    async def _handle_block(self, websocket, data: dict) -> None:
        webid = data.get("webid")
        if not webid:
            return
        canonical = self._canonical_block_id(webid)   # R90 B: one identity form
        owner = self._client_webids.get(websocket, "")
        # Per-owner now that the receive path enforces per-owner (R90 B). The global union
        # file is no longer mirrored (that was the cross-owner leak); it is written only
        # when there is no store, so a store-less gateway still enforces something.
        if owner and self._store:
            self._store.set_block(owner, canonical, True)
        else:
            self.blocklist.block(canonical)
        logger.info(f"Blocked WebID: {webid}")

    async def _handle_unblock(self, websocket, data: dict) -> None:
        webid = data.get("webid")
        if not webid:
            return
        canonical = self._canonical_block_id(webid)
        owner = self._client_webids.get(websocket, "")
        if owner and self._store:
            self._store.set_block(owner, canonical, False)
        # Also clear the legacy union file if no owner still blocks them, so unblocking a
        # pre-R90 (owner-less) block actually takes effect. Cover both stored forms.
        if not (self._store and self._store.is_blocked_by_anyone(canonical)):
            self.blocklist.unblock(canonical)
            self.blocklist.unblock(webid)
        logger.info(f"Unblocked WebID: {webid}")

    async def _handle_list_blocks(self, websocket, data: dict) -> None:
        """Return the caller-owner's block list so the client can show block
        state, render a manage-blocks list, and mirror it to the pod."""
        owner = self._client_webids.get(websocket, "")
        webids = self._store.get_blocked_by(owner) if (owner and self._store) else []
        await websocket.send(json.dumps({"type": "blocks", "webids": webids}))

    async def _handle_tunnel_status(self, websocket, data: dict) -> None:
        """Report the public-tunnel state so the client can offer / reflect it.

        Owner-only (F7): the state and URL reveal the gateway's public reach, so
        a remote peer reaching a live tunnel (who can register a self-claimed
        did:key) must not be able to read it."""
        from .tunnel import find_cloudflared
        if not self._is_tunnel_owner(websocket):
            await websocket.send(json.dumps({
                "type": "error", "code": "E_FORBIDDEN", "message": "gateway_owner_only"}))
            return
        if self._tunnel is not None:
            st = self._tunnel.status()
        else:
            st = {"state": "stopped" if find_cloudflared() else "absent",
                  "url": None, "error": None}
        await websocket.send(json.dumps({"type": "tunnel_status", **st}))

    async def _handle_start_tunnel(self, websocket, data: dict) -> None:
        """Open a cloudflared quick tunnel so a phone can reach this gateway over
        HTTPS, then hand back the URL + address. SECURITY (R97): auth is forced on
        BEFORE the tunnel becomes reachable, because cloudflared forwards from
        localhost and the loopback default would otherwise skip auth."""
        from .tunnel import TunnelManager, find_cloudflared
        # Owner-only (F7): a party reaching a live tunnel can register a
        # self-claimed did:key but must not be able to spin a public ingress.
        if not self._is_tunnel_owner(websocket):
            await websocket.send(json.dumps({
                "type": "error", "code": "E_FORBIDDEN", "message": "gateway_owner_only"}))
            return
        caller = self._client_webids.get(websocket, "")
        if not caller:
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return
        # A tunnel already running OR still starting is busy: a second concurrent
        # start must not spawn another cloudflared (F3). Treating "starting" as
        # busy rejects the fast-path racer; the lock below covers the narrow
        # window before self._tunnel is set.
        if self._tunnel is not None and self._tunnel.status().get("state") in ("running", "starting"):
            await self._reply_tunnel_busy(websocket)
            return
        if not find_cloudflared():
            await websocket.send(json.dumps({
                "type": "tunnel_status", "state": "absent", "url": None,
                "install_hint": "Install cloudflared to connect a phone."}))
            return
        # Serialize the whole start transition so two concurrent starts cannot
        # interleave inside TunnelManager.start (F3). At no point may a tunnel be
        # forwarding while _force_auth is False.
        async with self._serialize_tunnel():
            # Re-check under the lock: another start may have won the race between
            # the pre-check above and acquiring the lock.
            if self._tunnel is not None and self._tunnel.status().get("state") in ("running", "starting"):
                await self._reply_tunnel_busy(websocket)
                return
            # Snapshot THIS call's own prior state in locals (not the shared
            # _tunnel_prev_* attrs) so an overlapping cycle cannot corrupt the
            # restore. Force auth on BEFORE the tunnel goes live.
            prev_force_auth = self._force_auth
            prev_public_url = self.config.public_url
            self._force_auth = True
            mgr = TunnelManager()
            self._tunnel = mgr
            # Record for stop_tunnel's restore now that this call owns the tunnel.
            self._tunnel_prev_force_auth = prev_force_auth
            self._tunnel_prev_public_url = prev_public_url
            port = self.config.http_port or 8080
            st = await mgr.start(port)
            if st.get("state") == "running":
                self._tunnel_owner_ws = websocket
                self.config.public_url = st["url"]
                logger.info("Public tunnel up at %s (auth forced on)", st["url"])
                await websocket.send(json.dumps({
                    "type": "tunnel_ready", "url": st["url"],
                    "ws_url": self._ws_public_url(), "address": self._proxion_address()}))
            else:
                # Failed start: roll back the forced auth + public_url so we never
                # leave auth forced with nothing exposed, but only if THIS call
                # still owns the tunnel (never null one a later start took over).
                # Kill the cloudflared this call spawned so it is not orphaned.
                if self._tunnel is mgr:
                    self._force_auth = prev_force_auth
                    self.config.public_url = prev_public_url
                    self._tunnel = None
                await mgr.stop()
                await websocket.send(json.dumps({"type": "tunnel_status", **st}))

    async def _reply_tunnel_busy(self, websocket) -> None:
        """Answer a start_tunnel that arrived while a tunnel is already up or
        coming up: hand back the ready URL when running, else the current
        (starting) status. Never spawns a second cloudflared."""
        st = self._tunnel.status()
        if st.get("state") == "running":
            await websocket.send(json.dumps({
                "type": "tunnel_ready", "url": st["url"],
                "ws_url": self._ws_public_url(), "address": self._proxion_address()}))
        else:
            await websocket.send(json.dumps({"type": "tunnel_status", **st}))

    async def _handle_stop_tunnel(self, websocket, data: dict) -> None:
        """Tear the tunnel down and restore the pre-tunnel public URL + auth mode.

        Only restores when a tunnel was actually active: otherwise a cold
        stop_tunnel would clobber a legitimately configured PROXION_PUBLIC_URL
        (and force_auth) with the init-default None/False.

        Owner-only (F7): a remote peer over the tunnel/federation must not be
        able to tear it down (DoS)."""
        if not self._is_tunnel_owner(websocket):
            await websocket.send(json.dumps({
                "type": "error", "code": "E_FORBIDDEN", "message": "gateway_owner_only"}))
            return
        # Serialize against start_tunnel so a stop cannot interleave a start's
        # auth-force / public_url mutations (F3).
        async with self._serialize_tunnel():
            if self._tunnel is not None:
                mgr = self._tunnel
                self._tunnel = None
                self._tunnel_owner_ws = None
                await mgr.stop()
                self.config.public_url = self._tunnel_prev_public_url
                self._force_auth = self._tunnel_prev_force_auth
                logger.info("Public tunnel stopped; auth/public_url restored")
        await websocket.send(json.dumps({"type": "tunnel_status", "state": "stopped",
                                         "url": None, "error": None}))

    async def _handle_set_thread_mute(self, websocket, data: dict) -> None:
        """Record a thread mute server-side so OFFLINE push respects it. mute_key is
        the peer's webid (DM) or room_id (room)."""
        owner = self._client_webids.get(websocket, "")
        mute_key = data.get("mute_key", "")
        if not owner or not mute_key or not self._store:
            return
        muted = bool(data.get("muted", False))
        self._store.set_thread_mute(owner, mute_key, muted)
        # Linked devices: the client's own thread id travels too, so the
        # account's other devices mute the same sidebar entry.
        thread_id = data.get("thread_id")
        if isinstance(thread_id, str) and 0 < len(thread_id) <= 256:
            if muted and self._store.count_account_sync(owner, "mute:") >= self.ACCOUNT_SYNC_MAX_MUTES:
                return
            self._store.set_account_sync(owner, "mute:" + thread_id, "1" if muted else None)
            await self._push_account_sync(websocket, owner, {"mutes": {thread_id: muted}})

    # ── Account settings sync across linked devices ────────────────────────
    # A linked device registers AS the account once its delegation cert
    # verifies, so _client_webids is the account identity for every device of
    # it. Reads and writes are scoped to that identity only, never to an id
    # named in the payload, and changes go to the account's other sessions.
    ACCOUNT_SYNC_PREFS = frozenset({
        "proxion_receipts_enabled", "proxion_link_previews_enabled",
        "proxion_locale", "proxion_theme",
    })
    ACCOUNT_SYNC_MAX_VALUE = 32
    ACCOUNT_SYNC_MAX_MUTES = 2000

    async def _push_account_sync(self, websocket, owner: str, change: dict) -> None:
        payload = json.dumps({"type": "account_sync", "webid": owner, **change})
        for ws in list(self._webid_sockets.get(owner, ()) or ()):
            if ws is websocket or self._client_webids.get(ws) != owner:
                continue
            try:
                await ws.send(payload)
            except Exception:
                pass

    async def _handle_get_account_sync(self, websocket, data: dict) -> None:
        owner = self._client_webids.get(websocket, "")
        if not owner:
            return
        entries = self._store.get_account_sync(owner) if self._store else {}
        prefs = {k[5:]: v for k, v in entries.items()
                 if k.startswith("pref:") and k[5:] in self.ACCOUNT_SYNC_PREFS}
        muted = sorted(k[5:] for k in entries if k.startswith("mute:"))
        name = ((self._store.get_display_name(owner) if self._store else None)
                or self._display_names.get(websocket, ""))
        await websocket.send(json.dumps({
            "type": "account_sync", "full": True, "webid": owner,
            "display_name": name or "", "prefs": prefs, "muted_threads": muted,
        }))

    async def _handle_set_account_pref(self, websocket, data: dict) -> None:
        owner = self._client_webids.get(websocket, "")
        key, value = data.get("key"), data.get("value")
        if (not owner or not self._store or key not in self.ACCOUNT_SYNC_PREFS
                or not isinstance(value, str) or len(value) > self.ACCOUNT_SYNC_MAX_VALUE):
            return
        self._store.set_account_sync(owner, "pref:" + key, value)
        if key == "proxion_receipts_enabled":
            self._client_receipts_prefs[owner] = value != "0"
        await self._push_account_sync(websocket, owner, {"prefs": {key: value}})

    async def _handle_get_message(self, websocket, data: dict) -> None:
        message_id = data.get("message_id", "")
        if self._store and message_id:
            rows = self._store.get_messages_by_ids([message_id])
            if rows:
                msg = rows[0]
                thread_id = msg.get("thread_id")
                # Verify the caller is authorized to read this message
                if thread_id:
                    caller_webid = self._client_webids.get(websocket, "")
                    # Check room membership first
                    is_room = self._strip_thread_prefix(thread_id)
                    if self._check_room_permission(websocket, is_room):
                        pass  # Authorized: room member
                    elif msg.get("from_webid") == caller_webid:
                        pass  # Authorized: message sender
                    elif caller_webid and self._store and any(
                        t["thread_id"] == thread_id
                        for t in self._store.get_dm_threads(owner_webid=caller_webid)
                    ):
                        pass  # Authorized: DM thread participant
                    else:
                        logger.warning("Rejecting unauthorized get_message for %s from %s", message_id, websocket)
                        await websocket.send(json.dumps({"type": "error", "message": "Unauthorized"}))
                        return

                # R7: Single-message integrity check against stored thread checkpoint
                _msg_integrity_warning = None
                if self._store and thread_id:
                    _checkpoint = self._store.get_thread_integrity_state(thread_id)
                    if _checkpoint:
                        _msg_seq = msg.get("seq_num") or 0
                        _msg_prev = msg.get("prev_hash") or ""
                        _ckpt_seq = _checkpoint.get("last_seq_num", 0)
                        _ckpt_hash = _checkpoint.get("last_prev_hash", "")
                        if _msg_seq and _ckpt_seq and _msg_seq < _ckpt_seq:
                            _msg_integrity_warning = {
                                "type": "seq_num",
                                "first_offending_message_id": message_id,
                            }
                            self._store.save_security_event(
                                "thread_integrity_break", "warning",
                                webid=caller_webid or None,
                                ip=None,
                                details=f"get_message: seq_num={_msg_seq} < checkpoint={_ckpt_seq} thread={thread_id}",
                            )

                _fetched_payload = {
                    "type": "message_fetched",
                    "message": msg,
                }
                if _msg_integrity_warning:
                    _fetched_payload["integrity_warning"] = _msg_integrity_warning
                await websocket.send(json.dumps(_fetched_payload))
            else:
                await websocket.send(json.dumps({
                    "type": "message_fetched",
                    "message": None,
                    "message_id": message_id,
                }))

    async def _handle_get_receipts(self, websocket, data: dict) -> None:
        thread_id = data.get("thread_id")
        message_id = data.get("message_id")

        try:
            from . import receipts
            receipt_list = await receipts.get_read_receipts(
                self.read_state.pod_client,
                thread_id,
                message_id
            )
            await websocket.send(json.dumps({
                "type": "receipts",
                "thread_id": thread_id,
                "message_id": message_id,
                "receipts": [
                    {
                        "message_id": r.message_id,
                        "reader_webid": r.reader_webid,
                        "read_at": r.read_at
                    }
                    for r in receipt_list
                ]
            }))
        except Exception as exc:
            logger.warning(f"Failed to get receipts: {exc}")
            await websocket.send(json.dumps({
                "type": "error",
                "message": f"Failed to get receipts: {exc}"
            }))

    async def _handle_create_invite(self, websocket, data: dict) -> None:
        room_id = data.get("room_id")
        if not room_id or room_id not in self.room_memberships:
            await websocket.send(json.dumps({"type": "error", "message": "Unknown room"}))
        else:
            try:
                from .invites import create_invite as _create_invite
                rec = await _create_invite(
                    self.stash,
                    room_id,
                    str(self.agent.webid),
                    expires_hours=max(1, min(int(data.get("expires_hours") or 24), 720)),
                    max_uses=max(0, int(data.get("max_uses") or 0)),
                )
                await websocket.send(json.dumps({
                    "type": "invite_created",
                    "code": rec.code,
                    "expires_iso": rec.expires_iso,
                    "room_id": rec.room_id,
                }))
            except (TypeError, ValueError):
                await websocket.send(json.dumps({"type": "error", "message": "Invalid invite parameters"}))

    async def _handle_join_by_invite(self, websocket, data: dict) -> None:
        code = data.get("code", "")
        from .invites import use_invite as _use_invite
        rec = await _use_invite(self.stash, code)
        if rec is None:
            await websocket.send(json.dumps({"type": "error", "message": "Invalid or expired invite"}))
        else:
            await websocket.send(json.dumps({"type": "invite_accepted", "room_id": rec.room_id}))

    async def _handle_get_notifications(self, websocket, data: dict) -> None:
        if not self._client_webids.get(websocket):
            await websocket.send(json.dumps({"type": "notifications", "notifications": []}))
            return
        from .notifications import get_notifications as _get_notifs
        unread_only = bool(data.get("unread_only", False))
        try:
            limit = min(int(data.get("limit", 50)), 200)
        except (TypeError, ValueError):
            limit = 50
        notifs = await _get_notifs(self.stash, unread_only=unread_only, limit=limit)
        await websocket.send(json.dumps({
            "type": "notifications",
            "notifications": [
                {"id": n.id, "event_type": n.event_type, "title": n.title,
                 "body": n.body, "created_iso": n.created_iso, "read": n.read}
                for n in notifs
            ],
        }))

    async def _handle_mark_notification_read(self, websocket, data: dict) -> None:
        if not self._client_webids.get(websocket):
            return
        from .notifications import mark_notification_read as _mark_notif
        nid = data.get("notification_id", "")
        found = await _mark_notif(self.stash, nid)
        if found:
            await websocket.send(json.dumps({"type": "notification_read", "id": nid}))
        else:
            await websocket.send(json.dumps({"type": "error", "message": "Notification not found"}))

    async def _handle_set_identity(self, websocket, data: dict) -> None:
        display_name = data.get("display_name", "").strip()[:100]
        if display_name:
            self._display_names[websocket] = display_name
            webid = self._client_webids.get(websocket)
            if webid and self._store:
                self._store.save_display_name(webid, display_name)
            if webid:
                for ws in list(self._webid_sockets.get(webid, ()) or ()):
                    if self._client_webids.get(ws) == webid:
                        self._display_names[ws] = display_name
                await self._push_account_sync(websocket, webid, {"display_name": display_name})
                # Contacts on other gateways learn the new name with a presence
                # relay, so their contacts list and DM header follow the rename.
                _pres = self._user_presence.get(webid, {})
                asyncio.create_task(self._relay_presence_to_contacts(
                    webid, _pres.get("status", "online"), _pres.get("status_message", ""),
                    display_name=display_name))

    async def _handle_connect_css(self, websocket, data: dict) -> None:
        # Only the gateway owner (whose identity matches self.agent) may reconfigure pod connectivity.
        caller_did = self._client_webids.get(websocket, "")
        from .didkey import pub_key_to_did
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if caller_did != gateway_did:
            await websocket.send(json.dumps({
                "type": "css_error",
                "message": "Only the gateway owner can configure pod connectivity.",
            }))
            return
        css_url  = data.get("css_url", "").rstrip("/")
        email    = data.get("email", "")
        password = data.get("password", "")
        if not (css_url and email and password):
            await websocket.send(json.dumps({
                "type": "css_error",
                "message": "css_url, email, and password are required",
            }))
            return
        from .relay import _validate_relay_target
        if not (await async_validate_url(_validate_relay_target, css_url)):
            await websocket.send(json.dumps({
                "type": "css_error",
                "message": (
                    "css_url resolves to a private or disallowed address. "
                    "Set PROXION_ALLOW_PRIVATE_RELAY=1 to connect to a local pod."
                ),
            }))
            return
        else:
            try:
                creds, pod_url, webid = await asyncio.get_event_loop().run_in_executor(
                    None, self._connect_css_sync, css_url, email, password
                )
                await websocket.send(json.dumps({
                    "type": "css_connected",
                    "pod_url": pod_url,
                    "webid": webid,
                    "proxion_address": self._proxion_address(),
                }))
                asyncio.create_task(self._ensure_pod_room_containers())
            except Exception as exc:
                logger.warning(f"connect_css failed: {exc}")
                await websocket.send(json.dumps({
                    "type": "css_error",
                    "message": str(exc),
                }))

    async def _handle_disconnect_pod(self, websocket, data: dict) -> None:
        self._pod_url = None
        self._pod_webid = None
        self.dm_clients.clear()
        # Delete persisted credentials so the gateway does not auto-reconnect
        # to the pod after a browser reload or gateway restart (sign-out).
        if self.config.db_path:
            from pathlib import Path
            cred_path = Path(self.config.db_path).parent / "pod_creds.json"
            cred_path.unlink(missing_ok=True)
        await websocket.send(json.dumps({"type": "pod_disconnected"}))

    async def _handle_reconnect_pod(self, websocket, data: dict) -> None:
        try:
            result = await asyncio.get_event_loop().run_in_executor(
                None, self._reconnect_stored_pod_sync
            )
            if result:
                creds, pod_url, webid = result
                await websocket.send(json.dumps({
                    "type": "css_connected",
                    "pod_url": pod_url,
                    "webid": webid,
                    "proxion_address": self._proxion_address(),
                }))
            else:
                await websocket.send(json.dumps({
                    "type": "css_error",
                    "message": "No stored pod credentials found.",
                }))
        except Exception as exc:
            logger.warning(f"reconnect_pod failed: {exc}")
            await websocket.send(json.dumps({"type": "css_error", "message": str(exc)}))

    async def _handle_get_my_address(self, websocket, data: dict) -> None:
        from .didkey import pub_key_to_did
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        proxion_addr = self._proxion_address()
        http_url = self._gateway_http_url()
        import urllib.parse
        invite_link = f"{http_url}/invite?from={urllib.parse.quote(proxion_addr)}" if http_url else ""
        short_token = getattr(self, "_short_invite_token", "")
        short_invite_url = f"{http_url}/i/{short_token}" if (http_url and short_token) else ""
        await websocket.send(json.dumps({
            "type": "my_address",
            "did": gateway_did,
            "gateway_url": self._ws_public_url(),
            "gateway_http_url": http_url,
            "proxion_address": proxion_addr,
            "invite_link": invite_link,
            "short_invite_url": short_invite_url,
        }))

    async def _handle_get_relationships(self, websocket, data: dict) -> None:
        rels = []
        caller_webid = self._client_webids.get(websocket, "")
        if self._store:
            _seen_peers: set = set()
            for cert_dict in self._store.list_relationships(owner_webid=caller_webid):
                cert_id = cert_dict.get("certificate_id") or cert_dict.get("id")
                peer_did = cert_dict.get("peer_did") or ""
                # Newest first: a person re-added after a removal on their side
                # holds two live certs here; list them once, by the newest.
                if peer_did:
                    if peer_did in _seen_peers:
                        continue
                    _seen_peers.add(peer_did)
                rels.append({
                    "certificate_id": cert_id,
                    "peer_did": peer_did,
                    "expires_at": cert_dict.get("expires_at"),
                    "display_name": self._store.get_display_name(peer_did) if peer_did else None,
                    # The peer's browser E2E key only; a gateway seal key is never
                    # served here (the client would encrypt DMs to it).
                    "x25519_pub": self._store.get_peer_browser_e2e_key(peer_did) if peer_did else None,
                })
        await websocket.send(json.dumps({"type": "relationships", "contacts": rels}))

    async def _handle_pod_status(self, websocket, data: dict) -> None:
        connected = bool(self._pod_webid and self._pod_url)
        try:
            from .solid_migration import migration_store
            snap = migration_store.snapshot()
            auth_mode_active = snap.get("auth_mode_active", "legacy")
            auth_mode_fallback_count = snap.get("auth_mode_fallback_count", 0)
            auth_mode_last_failure_code = snap.get("auth_mode_last_failure_code")
        except Exception:
            auth_mode_active = "legacy"
            auth_mode_fallback_count = 0
            auth_mode_last_failure_code = None
        await websocket.send(json.dumps({
            "type": "pod_status",
            "connected": connected,
            "pod_url": self._pod_url or "",
            "webid": self._pod_webid or "",
            "auth_mode_active": auth_mode_active,
            "auth_mode_fallback_count": auth_mode_fallback_count,
            "auth_mode_last_failure_code": auth_mode_last_failure_code,
        }))

    async def _handle_screenshare_started(self, websocket, data: dict) -> None:
        session_id = data.get("session_id", "")
        sess = self._voice_sessions.get(session_id)
        if not sess:
            return
        # Only a party to the call may toggle its screenshare indicator; a
        # non-participant who guessed the session id could otherwise spoof it
        # (the other voice signaling handlers all enforce this).
        if websocket not in (sess.get("caller_ws"), sess.get("callee_ws")):
            return
        other = sess.get("callee_ws") if sess.get("caller_ws") is websocket else sess.get("caller_ws")
        if other:
            try:
                await other.send(json.dumps({
                    "type": "screenshare_started",
                    "session_id": session_id,
                    "from_webid": self._client_webids.get(websocket, ""),
                }))
            except Exception:
                pass

    async def _handle_screenshare_stopped(self, websocket, data: dict) -> None:
        session_id = data.get("session_id", "")
        sess = self._voice_sessions.get(session_id)
        if not sess:
            return
        # Only a party to the call may toggle its screenshare indicator; a
        # non-participant who guessed the session id could otherwise spoof it
        # (the other voice signaling handlers all enforce this).
        if websocket not in (sess.get("caller_ws"), sess.get("callee_ws")):
            return
        other = sess.get("callee_ws") if sess.get("caller_ws") is websocket else sess.get("caller_ws")
        if other:
            try:
                await other.send(json.dumps({
                    "type": "screenshare_stopped",
                    "session_id": session_id,
                }))
            except Exception:
                pass

    async def _handle_list_sessions(self, websocket, data: dict) -> None:
        webid = self._client_webids.get(websocket)
        if not webid:
            return
        sessions = []
        for ws in list(self._webid_sockets.get(webid, set())):
            meta = self._session_meta.get(ws, {})
            sessions.append({
                "session_id": meta.get("session_id", ""),
                "connected_at": meta.get("connected_at", ""),
                "ip_addr": meta.get("ip_addr", ""),
                "user_agent_hash": meta.get("user_agent_hash", ""),
                "first_seen_ip": meta.get("first_seen_ip", meta.get("ip_addr", "")),
                "last_seen_at": meta.get("last_seen_at", meta.get("connected_at", "")),
                "is_current": ws is websocket,
            })
        await websocket.send(json.dumps({"type": "session_list", "sessions": sessions}))

    async def _revoke_websockets(self, sockets, reason: str) -> None:
        """Add sockets to the revoked set and close them. Prevents race-condition commands."""
        for ws in sockets:
            self._revoked_sessions.add(ws)
            try:
                await ws.send(json.dumps({"type": "session_revoked", "reason": reason}))
                await ws.close()
            except Exception:
                pass

    async def _handle_revoke_session(self, websocket, data: dict) -> None:
        webid = self._client_webids.get(websocket)
        target_session_id = data.get("session_id", "")
        if not webid or not target_session_id:
            return
        target_ws = next(
            (ws for ws in list(self._webid_sockets.get(webid, set()))
             if self._session_meta.get(ws, {}).get("session_id") == target_session_id),
            None
        )
        if not target_ws:
            return
        await self._revoke_websockets([target_ws], "revoked_by_other_session")

    async def _handle_logout_all_devices(self, websocket, data: dict) -> None:
        """Close all other sessions for the calling identity. R11.3.1."""
        webid = self._client_webids.get(websocket)
        if not webid:
            return
        other_sockets = [ws for ws in list(self._webid_sockets.get(webid, set()))
                         if ws is not websocket]
        await self._revoke_websockets(other_sockets, "logout_all")
        await websocket.send(json.dumps({
            "type": "logout_all_complete",
            "revoked_count": len(other_sockets),
        }))

    async def _handle_delete_account(self, websocket, data: dict) -> None:
        """Delete the calling account's data from this gateway ("Delete identity").

        Only the account's own primary session may do this (a linked device
        cannot erase the account for every device), never for the gateway's own
        identity, and only with an explicit confirm. The caller leaves its rooms
        the normal way first, so ownership passes on and members are told."""
        from .didkey import pub_key_to_did
        webid = self._client_webids.get(websocket, "")

        async def _refuse(reason: str) -> None:
            await websocket.send(json.dumps({"type": "error", "cmd": "delete_account", "message": reason}))

        if not webid or data.get("confirm") != "delete":
            return await _refuse("confirm_required")
        if websocket in self._session_device_did:
            return await _refuse("linked_device")
        if webid == pub_key_to_did(self.agent.identity_pub_bytes):
            return await _refuse("gateway_identity")
        if not self._store:
            return await _refuse("no_store")
        for room_id, room in list(self._local_rooms.items()):
            if websocket in room.get("members", ()) or webid in self._store.get_room_members(room_id):
                await self._handle_leave_local_room(websocket, {"room_id": room_id})
        # Tell each contact's gateway the relationship is over, as removing them
        # one by one does, so their messages do not land in a later account here.
        _removed_at = datetime.now(timezone.utc).isoformat()
        for _rel in self._store.list_relationships(owner_webid=webid, include_ownerless=False):
            _peer = _rel.get("peer_did", "")
            if not _peer or self._sockets_for(_peer):
                continue
            _pg = self._resolve_peer_gateway(_peer)
            if _pg:
                asyncio.create_task(self._relay_ephemeral(_pg, {
                    "content_type": "contact_removed",
                    "from_webid": self._own_gateway_did(),
                    "to_webid": _peer,
                    "timestamp": _removed_at,
                }))
        _my_blocks = self._store.get_blocked_by(webid)
        counts = self._store.delete_account_data(webid)
        # blocklist.json is the gateway-wide legacy union of every account's
        # blocks. Drop this account's entries from it unless another account
        # here still blocks the same person.
        for _b in _my_blocks:
            if not self._store.is_blocked_by_anyone(_b):
                self.blocklist.unblock(_b)
        self._user_presence.pop(webid, None)
        self._relay_queue.pop(webid, None)
        self._did_pod_webids.pop(webid, None)
        try:
            self._store.save_security_event("account_deleted", "info", webid=webid,
                                            details=f"rows={sum(counts.values())}")
        except Exception:
            pass
        await websocket.send(json.dumps({"type": "account_deleted"}))
        await self._revoke_websockets(list(self._webid_sockets.get(webid, set())), "account_deleted")

    async def _handle_get_audit_logs(self, websocket, data: dict) -> None:
        """Return recent audit log entries. Restricted to the gateway owner."""
        from .didkey import pub_key_to_did
        caller_did = self._client_webids.get(websocket, "")
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if caller_did != gateway_did:
            await websocket.send(json.dumps({
                "type": "error",
                "message": "Only the gateway owner can access audit logs.",
            }))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "audit_logs", "logs": []}))
            return
        event_type = data.get("event_type") or None
        try:
            limit = min(int(data.get("limit", 100)), 500)
        except (TypeError, ValueError):
            limit = 100
        logs = self._store.get_audit_logs(event_type=event_type, limit=limit)
        result = {"type": "audit_logs", "logs": logs}
        if data.get("verify_chain"):
            chain_result = self._store.verify_audit_chain(limit=5000)
            result["chain_ok"] = chain_result["ok"]
            result["chain_break_at"] = chain_result["break_at"]
            result["chain_error"] = chain_result["error"]
        await websocket.send(json.dumps(result, default=str))

    async def _handle_get_security_events(self, websocket, data: dict) -> None:
        """Return recent security events. Restricted to the gateway owner."""
        from .didkey import pub_key_to_did
        caller_did = self._client_webids.get(websocket, "")
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if caller_did != gateway_did:
            await websocket.send(json.dumps({
                "type": "error",
                "code": "E_FORBIDDEN",
                "message": "Only the gateway owner can access security events.",
            }))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "security_events", "events": []}))
            return
        event_type = data.get("event_type") or None
        try:
            limit = min(int(data.get("limit", 100)), 500)
        except (TypeError, ValueError):
            limit = 100
        events = self._store.get_security_events(event_type=event_type, limit=limit)
        await websocket.send(json.dumps({"type": "security_events", "events": events}, default=str))

    async def _handle_get_security_summary(self, websocket, data: dict) -> None:
        """Owner-only: return security event rollups for the past N hours (Round 6)."""
        from .didkey import pub_key_to_did
        caller_did = self._client_webids.get(websocket, "")
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if caller_did != gateway_did:
            await websocket.send(json.dumps({"type": "error", "code": "E_FORBIDDEN", "message": "Owner only"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "security_summary", "hours": 24,
                                              "rate_limits_triggered": 0, "schema_rejects": 0,
                                              "relay_replay_rejects": 0, "auth_lockouts": 0, "webhook_failures": 0}))
            return
        try:
            hours = max(1, min(int(data.get("hours", 24)), 168))
        except (TypeError, ValueError):
            hours = 24
        summary = self._store.get_security_summary(hours=hours)
        await websocket.send(json.dumps({"type": "security_summary", **summary}))

    async def _handle_get_runtime_security_state(self, websocket, data: dict) -> None:
        """Owner-only: return runtime security state for operator diagnostics."""
        from .didkey import pub_key_to_did
        caller_did = self._client_webids.get(websocket, "")
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if caller_did != gateway_did:
            await websocket.send(json.dumps({"type": "error", "code": "E_FORBIDDEN", "message": "Owner only"}))
            return
        import os as _os
        safe_mode = _os.environ.get("PROXION_SAFE_MODE", "0") == "1"
        schema_version = self._store._SCHEMA_VERSION if self._store else None
        relay_nonce_count = 0
        relay_id_count = 0
        if self._store:
            try:
                import sqlite3 as _sq
                conn = _sq.connect(self._store.db_path)
                relay_nonce_count = conn.execute("SELECT COUNT(*) FROM relay_seen_nonces").fetchone()[0]
                relay_id_count = conn.execute("SELECT COUNT(*) FROM relay_seen_ids").fetchone()[0]
                conn.close()
            except Exception:
                pass
        last_purge = getattr(self, "_last_retention_purge_at", None)
        _lockout_limit = getattr(self, "_AUTH_FAIL_LIMIT", 5)
        auth_lockout_count = sum(
            1 for v in getattr(self, "_auth_fail_counts", {}).values()
            if v.get("count", 0) >= _lockout_limit
        )
        await websocket.send(json.dumps({
            "type": "runtime_security_state",
            "safe_mode": safe_mode,
            "schema_version": schema_version,
            "relay_nonce_cache_size": relay_nonce_count,
            "relay_id_cache_size": relay_id_count,
            "last_retention_purge_at": last_purge,
            "auth_lockout_active_count": auth_lockout_count,
        }, default=str))

    async def _handle_get_degraded_mode_state(self, websocket, data: dict) -> None:
        """Owner-only: return degraded mode state for operator diagnostics (Round 7)."""
        from .didkey import pub_key_to_did
        caller_did = self._client_webids.get(websocket, "")
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if caller_did != gateway_did:
            await websocket.send(json.dumps({"type": "error", "code": "E_FORBIDDEN", "message": "Owner only"}))
            return
        _breakers = getattr(self, "_webhook_breakers", {})
        _open_breakers = {wh_id: b for wh_id, b in _breakers.items() if b.get("opened_at") is not None}
        import time as _t_dg
        await websocket.send(json.dumps({
            "type": "degraded_mode_state",
            "degraded": bool(_open_breakers),
            "open_webhook_breakers": list(_open_breakers.keys()),
            "breaker_details": {
                wh_id: {
                    "failures": b.get("failures", 0),
                    "opened_at": b.get("opened_at"),
                    "open_seconds": round(_t_dg.time() - b["opened_at"], 1) if b.get("opened_at") else None,
                }
                for wh_id, b in _open_breakers.items()
            },
        }, default=str))

    async def _handle_get_realtime_abuse_signals(self, websocket, data: dict) -> None:
        """Owner-only: return 1h and 24h abuse signal rollups with severity score."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        rollup_1h = self._store.get_abuse_signal_rollups(hours=1)
        rollup_24h = self._store.get_abuse_signal_rollups(hours=24)

        def _severity(r: dict) -> str:
            auth = r.get("auth_lockouts", 0)
            integrity = r.get("db_integrity_events", 0)
            replay = r.get("replay_rejects", 0)
            if integrity > 0 or auth >= 10:
                return "critical"
            if auth >= 5 or replay >= 20:
                return "high"
            if auth >= 2 or replay >= 5 or r.get("relay_failed", 0) >= 50:
                return "medium"
            return "low"

        await websocket.send(json.dumps({
            "type": "realtime_abuse_signals",
            "1h": rollup_1h,
            "24h": rollup_24h,
            "severity_1h": _severity(rollup_1h),
            "severity_24h": _severity(rollup_24h),
        }, default=str))

    def _may_review_peer_gateway(self, websocket, peer_did: str) -> bool:
        """Whether this session may approve or reject a pending gateway URL
        change for *peer_did*: the local account holding the relationship with
        that contact, or the gateway's own identity. An owner-less (legacy)
        relationship needs the owner proof the tunnel controls use."""
        caller = self._client_webids.get(websocket, "")
        if not caller or not peer_did or not self._store:
            return False
        if caller == self._own_gateway_did():
            return True
        owners = self._store.relationship_owners(peer_did)
        if caller in owners:
            return True
        return "" in owners and self._is_tunnel_owner(websocket)

    def _peer_gateway_changes_for(self, websocket) -> list:
        """The pending gateway URL changes this session may review."""
        if not self._store:
            return []
        out = []
        for pin in self._store.list_pending_peer_gateway_changes():
            did = pin.get("peer_did", "")
            if not self._may_review_peer_gateway(websocket, did):
                continue
            out.append({
                "peer_did": did,
                "display_name": self._store.get_display_name(did) or None,
                "old_url": pin.get("pinned_gateway_url", ""),
                "new_url": pin.get("last_seen_gateway_url", ""),
                "observed_at": pin.get("last_seen_at"),
            })
        return out

    async def _send_peer_gateway_changes(self, websocket) -> None:
        await websocket.send(json.dumps({
            "type": "peer_gateway_changes",
            "changes": self._peer_gateway_changes_for(websocket),
        }, default=str))

    async def _push_peer_gateway_changes(self) -> None:
        """Refresh every session that may review a pending change (a new one
        was recorded, or another session approved or rejected one)."""
        for ws in list(self.clients):
            try:
                await self._send_peer_gateway_changes(ws)
            except Exception:
                pass

    async def _handle_get_peer_gateway_changes(self, websocket, data: dict) -> None:
        await self._send_peer_gateway_changes(websocket)

    async def _handle_approve_peer_gateway_change(self, websocket, data: dict) -> None:
        """Approve a pending peer gateway URL change. Only the account holding
        the relationship may do it; nothing approves one automatically."""
        peer_did = data.get("peer_did", "")
        if not isinstance(peer_did, str) or not peer_did:
            await websocket.send(json.dumps({"type": "error", "message": "peer_did required"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        if not self._may_review_peer_gateway(websocket, peer_did):
            await websocket.send(json.dumps({
                "type": "error", "code": "E_FORBIDDEN", "cmd": "approve_peer_gateway_change",
                "message": "not_your_contact"}))
            return
        expected = data.get("expected_new_url")
        if "expected_new_url" in data and (not isinstance(expected, str) or not expected):
            await websocket.send(json.dumps({"type": "error", "code": "E_BAD_REQUEST",
                "cmd": "approve_peer_gateway_change", "message": "expected_new_url required"}))
            return
        approved = self._store.approve_peer_gateway_change(peer_did, expected_new_url=expected)
        if approved:
            pin = self._store.get_peer_gateway_pin(peer_did)
            if pin:
                url = pin["pinned_gateway_url"]
                self._peer_gateway_urls[peer_did] = url
                self._store.save_peer_gateway(peer_did, url)
                self._store.retarget_pending_relays(peer_did, url)
                try:
                    self._store.save_security_event(
                        "peer_gateway_change_approved", "info",
                        webid=self._client_webids.get(websocket, "") or None,
                        details=f"peer_did={peer_did} new={url}",
                    )
                except Exception:
                    pass
                asyncio.create_task(self._sync_peer_gateway_to_pod(peer_did, url))
        await websocket.send(json.dumps({
            "type": "peer_gateway_change_approved",
            "peer_did": peer_did,
            "approved": approved,
        }))
        await self._push_peer_gateway_changes()

    async def _handle_reject_peer_gateway_change(self, websocket, data: dict) -> None:
        """Reject a pending peer gateway URL change: keep relaying to the pinned
        URL and clear the pending row. Same authorization as approval."""
        peer_did = data.get("peer_did", "")
        if not isinstance(peer_did, str) or not peer_did:
            await websocket.send(json.dumps({"type": "error", "message": "peer_did required"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        if not self._may_review_peer_gateway(websocket, peer_did):
            await websocket.send(json.dumps({
                "type": "error", "code": "E_FORBIDDEN", "cmd": "reject_peer_gateway_change",
                "message": "not_your_contact"}))
            return
        expected = data.get("expected_new_url")
        if "expected_new_url" in data and (not isinstance(expected, str) or not expected):
            await websocket.send(json.dumps({"type": "error", "code": "E_BAD_REQUEST",
                "cmd": "reject_peer_gateway_change", "message": "expected_new_url required"}))
            return
        rejected = self._store.reject_peer_gateway_change(peer_did, expected_new_url=expected)
        if rejected:
            try:
                self._store.save_security_event(
                    "peer_gateway_change_rejected", "info",
                    webid=self._client_webids.get(websocket, "") or None,
                    details=f"peer_did={peer_did}",
                )
            except Exception:
                pass
        await websocket.send(json.dumps({
            "type": "peer_gateway_change_rejected",
            "peer_did": peer_did,
            "rejected": rejected,
        }))
        await self._push_peer_gateway_changes()

    async def _handle_prepare_recovery_operation(self, websocket, data: dict) -> None:
        """Owner-only: create a short-lived recovery operation ID for two-person control."""
        import time as _t_ro, uuid as _uuid_ro, hashlib as _hl_ro
        op_type = data.get("op_type", "")
        if op_type not in ("restore", "import"):
            await websocket.send(json.dumps({"type": "error", "message": "op_type must be restore or import"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        from .didkey import pub_key_to_did as _ptd_ro
        op_id = str(_uuid_ro.uuid4())
        now = _t_ro.time()
        requested_by = _ptd_ro(self.agent.identity_pub_bytes)
        # R9: compute fingerprint binding this op to the requester's source IP
        _ip_ro = (self._session_meta.get(websocket) or {}).get("ip_addr", "")
        _fp_ro = _hl_ro.sha256(f"{_ip_ro}|{op_type}".encode()).hexdigest()
        self._store.create_recovery_operation(
            op_id=op_id,
            op_type=op_type,
            requested_by=requested_by,
            requested_at=now,
            expires_at=now + 300,  # 5-minute window
            requester_fingerprint=_fp_ro,
        )
        self._store.prune_recovery_operations(now)
        await websocket.send(json.dumps({
            "type": "recovery_operation_prepared",
            "op_id": op_id,
            "op_type": op_type,
            "expires_at": now + 300,
        }))

    async def _handle_confirm_recovery_operation(self, websocket, data: dict) -> None:
        """Owner-only: confirm a previously prepared recovery operation (second factor)."""
        import time as _t_cro
        op_id = data.get("op_id", "")
        if not op_id:
            await websocket.send(json.dumps({"type": "error", "message": "op_id required"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        now = _t_cro.time()
        confirmed = self._store.confirm_recovery_operation(op_id, now)
        await websocket.send(json.dumps({
            "type": "recovery_operation_confirmed",
            "op_id": op_id,
            "confirmed": confirmed,
        }))

    # ------------------------------------------------------------------
    # R9 handlers
    # ------------------------------------------------------------------

    async def _handle_export_security_snapshot(self, websocket, data: dict) -> None:
        """Owner-only: build and return a signed security snapshot."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        try:
            snap = await self._build_security_snapshot()
            await websocket.send(json.dumps({"type": "security_snapshot", "snapshot": snap}, default=str))
        except Exception as exc:
            await websocket.send(json.dumps({"type": "error", "message": str(exc)}))

    async def _handle_resolve_peer_trust_dispute(self, websocket, data: dict) -> None:
        """Owner-only: resolve a peer trust dispute with accept/keep/revoke."""
        import time as _t_rtd
        dispute_id = data.get("dispute_id", "")
        resolution = data.get("resolution", "")
        if not dispute_id or resolution not in ("accept_new_value", "keep_old_value", "revoke_peer_temporarily"):
            await websocket.send(json.dumps({
                "type": "error",
                "message": "dispute_id and valid resolution (accept_new_value|keep_old_value|revoke_peer_temporarily) required",
            }))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        dispute = self._store.get_peer_trust_dispute(dispute_id)
        if not dispute:
            await websocket.send(json.dumps({"type": "error", "message": "dispute not found"}))
            return
        peer_did = dispute.get("peer_did", "")
        self._store.resolve_peer_trust_dispute(dispute_id, _t_rtd.time())
        if resolution == "accept_new_value":
            pin = self._store.get_peer_gateway_pin(peer_did)
            if pin:
                self._peer_gateway_urls[peer_did] = pin["pinned_gateway_url"]
        elif resolution == "revoke_peer_temporarily":
            self._peer_gateway_urls.pop(peer_did, None)
        await websocket.send(json.dumps({
            "type": "peer_trust_dispute_resolved",
            "dispute_id": dispute_id,
            "resolution": resolution,
            "peer_did": peer_did,
        }))

    async def _handle_list_quarantine_items(self, websocket, data: dict) -> None:
        """Owner-only: list pending federation quarantine items."""
        if not self._store:
            await websocket.send(json.dumps({"type": "quarantine_items", "items": []}))
            return
        try:
            limit = min(int(data.get("limit", 50)), 200)
        except (TypeError, ValueError):
            limit = 50
        items = self._store.list_quarantine_items(limit=limit)
        await websocket.send(json.dumps({"type": "quarantine_items", "items": items}, default=str))

    async def _handle_release_quarantine_item(self, websocket, data: dict) -> None:
        """Owner-only: release a quarantined federation item for delivery."""
        item_id = data.get("item_id", "")
        if not item_id:
            await websocket.send(json.dumps({"type": "error", "message": "item_id required"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        released = self._store.release_quarantine_item(item_id)
        await websocket.send(json.dumps({
            "type": "quarantine_item_released",
            "item_id": item_id,
            "released": released,
        }))

    async def _handle_drop_quarantine_item(self, websocket, data: dict) -> None:
        """Owner-only: permanently drop a quarantined federation item."""
        item_id = data.get("item_id", "")
        if not item_id:
            await websocket.send(json.dumps({"type": "error", "message": "item_id required"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        dropped = self._store.drop_quarantine_item(item_id)
        await websocket.send(json.dumps({
            "type": "quarantine_item_dropped",
            "item_id": item_id,
            "dropped": dropped,
        }))

    async def _handle_ack_checksum_mismatch(self, websocket, data: dict) -> None:
        """Owner-only: acknowledge a checksum mismatch and take a new baseline snapshot."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        self._checksum_mismatch = False
        self._checksum_mismatch_tables = []
        _CRITICAL_TABLES = ["relationships", "peer_gateway_pins", "audit_logs", "security_events"]
        try:
            self._store.snapshot_security_checksums(_CRITICAL_TABLES)
        except Exception:
            pass
        await websocket.send(json.dumps({"type": "checksum_mismatch_acked"}))

    # ------------------------------------------------------------------
    # R10 handlers
    # ------------------------------------------------------------------

    async def _handle_set_security_tier(self, websocket, data: dict) -> None:
        """Owner-only: manually set the adaptive security tier with optional TTL."""
        import time as _t_st
        try:
            tier = int(data.get("tier", 0))
        except (TypeError, ValueError):
            await websocket.send(json.dumps({"type": "error", "message": "tier must be integer 0-3"}))
            return
        if tier not in (0, 1, 2, 3):
            await websocket.send(json.dumps({"type": "error", "message": "tier must be 0-3"}))
            return
        ttl_s = None
        try:
            _ttl_raw = data.get("ttl_seconds")
            if _ttl_raw is not None:
                ttl_s = float(_ttl_raw)
        except (TypeError, ValueError):
            pass
        reason = str(data.get("reason", "manual_override"))[:200]
        from .security_policy import get_policy as _get_pol_st
        _get_pol_st().set_tier(tier, override_ttl_s=ttl_s, reason=reason)
        await websocket.send(json.dumps({
            "type": "security_tier_set",
            "tier": tier,
            "ttl_seconds": ttl_s,
            "reason": reason,
        }))

    async def _handle_get_security_tier_state(self, websocket, data: dict) -> None:
        """Owner-only: return current adaptive security tier state."""
        from .security_policy import get_policy as _get_pol_gts
        state = _get_pol_gts().get_tier_state()
        await websocket.send(json.dumps({"type": "security_tier_state", **state}, default=str))

    async def _handle_set_retention_lock(self, websocket, data: dict) -> None:
        """Owner-only: set a retention lock for audit/security data."""
        import time as _t_rl
        lock_name = data.get("lock_name", "").strip()
        if not lock_name:
            await websocket.send(json.dumps({"type": "error", "message": "lock_name required"}))
            return
        try:
            hours = max(1, min(int(data.get("hours", 24)), 8760))  # max 1 year
        except (TypeError, ValueError):
            hours = 24
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        locked_until = _t_rl.time() + hours * 3600
        self._store.set_retention_lock(lock_name, locked_until)
        await websocket.send(json.dumps({
            "type": "retention_lock_set",
            "lock_name": lock_name,
            "locked_until": locked_until,
            "hours": hours,
        }))

    async def _handle_list_retention_locks(self, websocket, data: dict) -> None:
        """Owner-only: list active retention locks."""
        if not self._store:
            await websocket.send(json.dumps({"type": "retention_locks", "locks": []}))
            return
        locks = self._store.list_retention_locks()
        await websocket.send(json.dumps({"type": "retention_locks", "locks": locks}, default=str))

    async def _handle_clear_retention_lock(self, websocket, data: dict) -> None:
        """Owner-only: clear a retention lock (requires confirmation token)."""
        import hashlib as _hl_rl
        lock_name = data.get("lock_name", "").strip()
        confirmation_token = data.get("confirmation_token", "").strip()
        if not lock_name:
            await websocket.send(json.dumps({"type": "error", "message": "lock_name required"}))
            return
        # Require confirmation token = sha256("clear:" + lock_name) first 16 chars
        expected = _hl_rl.sha256(f"clear:{lock_name}".encode()).hexdigest()[:16]
        if confirmation_token != expected:
            await websocket.send(json.dumps({
                "type": "error",
                "message": "confirmation_token required",
                "hint": f"confirmation_token must be sha256('clear:{lock_name}')[:16]",
            }))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        cleared = self._store.clear_retention_lock(lock_name)
        await websocket.send(json.dumps({
            "type": "retention_lock_cleared",
            "lock_name": lock_name,
            "cleared": cleared,
        }))

    async def _handle_run_security_self_test(self, websocket, data: dict) -> None:
        """Owner-only: run security self-test and return signed report."""
        try:
            report = await self._build_security_self_test_report()
            await websocket.send(json.dumps({"type": "security_self_test_report", "report": report}, default=str))
        except Exception as exc:
            await websocket.send(json.dumps({"type": "error", "message": str(exc)}))

    # ------------------------------------------------------------------
    # R11 handlers
    # ------------------------------------------------------------------

    async def _handle_request_admin_action(self, websocket, data: dict) -> None:
        """Owner-only: create a pending dual-control admin action."""
        import time as _t_ra
        import uuid as _uuid_ra
        import json as _json_ra
        action_type = str(data.get("action_type", "")).strip()
        payload = data.get("payload", {})
        if not action_type:
            await websocket.send(json.dumps({"type": "error", "message": "action_type required"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        caller = (self._session_meta.get(websocket) or {}).get("webid", "")
        action_id = str(_uuid_ra.uuid4())
        expires_at = _t_ra.time() + 600  # 10-minute window
        self._store.create_pending_admin_action(
            action_id=action_id,
            action_type=action_type,
            payload_json=_json_ra.dumps(payload),
            requested_by=caller,
            expires_at=expires_at,
        )
        await websocket.send(json.dumps({
            "type": "admin_action_requested",
            "action_id": action_id,
            "action_type": action_type,
            "expires_at": expires_at,
        }))

    async def _handle_confirm_admin_action(self, websocket, data: dict) -> None:
        """Owner-only: confirm a pending dual-control admin action."""
        import time as _t_ca
        import hashlib as _hl_ca
        action_id = str(data.get("action_id", "")).strip()
        challenge_signature = str(data.get("challenge_signature", "")).strip()
        if not action_id:
            await websocket.send(json.dumps({"type": "error", "message": "action_id required"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        action = self._store.get_pending_admin_action(action_id)
        if action is None:
            await websocket.send(json.dumps({"type": "error", "message": "action not found"}))
            return
        if action.get("consumed"):
            await websocket.send(json.dumps({"type": "error", "message": "action already consumed"}))
            return
        if action.get("expires_at", 0) < _t_ca.time():
            await websocket.send(json.dumps({"type": "error", "message": "action expired"}))
            return
        # Validate challenge_signature = sha256("confirm:{action_id}")[:16]
        expected = _hl_ca.sha256(f"confirm:{action_id}".encode()).hexdigest()[:16]
        if challenge_signature != expected:
            await websocket.send(json.dumps({"type": "error", "message": "invalid challenge_signature"}))
            return
        caller = (self._session_meta.get(websocket) or {}).get("webid", "")
        confirmed = self._store.confirm_admin_action(action_id, confirmed_by=caller)
        await websocket.send(json.dumps({
            "type": "admin_action_confirmed",
            "action_id": action_id,
            "confirmed": confirmed,
        }))

    async def _handle_simulate_incident_policy(self, websocket, data: dict) -> None:
        """Owner-only: simulate incident policy replay on recent security events."""
        try:
            hours = int(data.get("hours", 24))
        except (TypeError, ValueError):
            hours = 24
        tier_profile = data.get("tier_profile") or {}
        if not isinstance(tier_profile, dict):
            tier_profile = {}
        try:
            from .incident_sim import simulate_incident_policy
            report = simulate_incident_policy(
                store=self._store,
                hours=hours,
                tier_profile=tier_profile,
            )
            await websocket.send(json.dumps({"type": "incident_simulation_report", "report": report}, default=str))
        except Exception as exc:
            await websocket.send(json.dumps({"type": "error", "message": str(exc)}))

    async def _handle_create_trust_revocation(self, websocket, data: dict) -> None:
        """Owner-only: create a trust revocation entry."""
        import time as _t_tr
        import uuid as _uuid_tr
        subject_type = str(data.get("subject_type", "")).strip()
        subject_id = str(data.get("subject_id", "")).strip()
        reason = str(data.get("reason", "")).strip()
        expires_at = data.get("expires_at")
        if not subject_type or not subject_id or not reason:
            await websocket.send(json.dumps({
                "type": "error",
                "message": "subject_type, subject_id, and reason are required",
            }))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        caller = (self._session_meta.get(websocket) or {}).get("webid", "")
        rev_id = str(_uuid_tr.uuid4())
        now = _t_tr.time()
        self._store.create_trust_revocation(
            id=rev_id,
            subject_type=subject_type,
            subject_id=subject_id,
            reason=reason,
            revoked_by=caller or "gateway_owner",
            revoked_at=now,
            expires_at=float(expires_at) if expires_at is not None else None,
        )
        if self._store:
            self._store.save_security_event(
                "trust_revocation_created", "warning",
                details=f"type={subject_type} id={subject_id} reason={reason}",
            )
        await websocket.send(json.dumps({
            "type": "trust_revocation_created",
            "revocation_id": rev_id,
            "subject_type": subject_type,
            "subject_id": subject_id,
        }))

    async def _handle_list_trust_revocations(self, websocket, data: dict) -> None:
        """Owner-only: list active trust revocations."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        revocations = self._store.list_active_trust_revocations(limit=500)
        await websocket.send(json.dumps({
            "type": "trust_revocations",
            "revocations": revocations,
        }, default=str))

    # ------------------------------------------------------------------
    # R12: Compromise recovery handlers
    # ------------------------------------------------------------------

    async def _handle_start_compromise_recovery(self, websocket, data: dict) -> None:
        """Owner-only: start a new key compromise recovery session."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        reason = data.get("reason", "unspecified")
        initiated_by = getattr(self, "_owner_did", "") or data.get("initiated_by", "")
        from .compromise_recovery import start_compromise_recovery as _scr
        session_id = _scr(self._store, reason=reason, initiated_by=initiated_by)
        if self._store:
            self._store.save_security_event(
                "compromise_recovery_started", "critical",
                details=f"session_id={session_id} reason={reason}",
            )
        await websocket.send(json.dumps({
            "type": "compromise_recovery_started",
            "session_id": session_id,
            "reason": reason,
        }))

    async def _handle_get_compromise_recovery_status(self, websocket, data: dict) -> None:
        """Owner-only: get status of a recovery session."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        session_id = data.get("session_id", "")
        if not session_id:
            await websocket.send(json.dumps({"type": "error", "message": "session_id required"}))
            return
        session = self._store.get_compromise_recovery_session(session_id)
        if not session:
            await websocket.send(json.dumps({"type": "error", "code": "not_found"}))
            return
        await websocket.send(json.dumps({
            "type": "compromise_recovery_status",
            "session": session,
        }, default=str))

    async def _handle_resume_compromise_recovery(self, websocket, data: dict) -> None:
        """Owner-only: resume a paused recovery session."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        session_id = data.get("session_id", "")
        if not session_id:
            await websocket.send(json.dumps({"type": "error", "message": "session_id required"}))
            return
        from .compromise_recovery import resume_compromise_recovery as _rcr
        result = _rcr(self._store, session_id)
        await websocket.send(json.dumps({
            "type": "compromise_recovery_resumed",
            **result,
        }, default=str))

    async def _handle_abort_compromise_recovery(self, websocket, data: dict) -> None:
        """Owner-only: abort a recovery session."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        session_id = data.get("session_id", "")
        if not session_id:
            await websocket.send(json.dumps({"type": "error", "message": "session_id required"}))
            return
        from .compromise_recovery import abort_compromise_recovery as _acr
        ok = _acr(self._store, session_id)
        if ok and self._store:
            self._store.save_security_event(
                "compromise_recovery_aborted", "warning",
                details=f"session_id={session_id}",
            )
        await websocket.send(json.dumps({
            "type": "compromise_recovery_aborted",
            "session_id": session_id,
            "success": ok,
        }))

    # ------------------------------------------------------------------
    # R12: Signed event stream handler
    # ------------------------------------------------------------------

    async def _handle_get_solid_migration_errors(self, websocket, data: dict) -> None:
        """Owner-only: return Solid SDK migration error metrics grouped by normalised code and mode."""
        from .didkey import pub_key_to_did
        caller_did = self._client_webids.get(websocket, "")
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if caller_did != gateway_did:
            await websocket.send(json.dumps({
                "type": "error",
                "code": "E_FORBIDDEN",
                "message": "Only the gateway owner can access migration error metrics.",
            }))
            return
        try:
            from .solid_migration import migration_store
            snapshot = migration_store.snapshot()
        except Exception as _exc:
            snapshot = {"error": str(_exc)}
        await websocket.send(json.dumps({
            "type": "solid_migration_errors",
            **snapshot,
        }, default=str))

    async def _handle_get_access_grants_policy_state(self, websocket, data: dict) -> None:
        """Owner-only: return access grants policy state and violation counters."""
        from .didkey import pub_key_to_did
        caller_did = self._client_webids.get(websocket, "")
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        if caller_did != gateway_did:
            await websocket.send(json.dumps({
                "type": "error",
                "code": "E_FORBIDDEN",
                "message": "Only the gateway owner can access access grants policy state.",
            }))
            return

        import os as _os_ag
        import hashlib as _hl_ag
        enabled = _os_ag.environ.get("PROXION_ENABLE_ACCESS_GRANTS") == "1"
        issuer_allowlist_raw = _os_ag.environ.get("PROXION_ACCESS_GRANTS_ISSUER_ALLOWLIST", "")
        scope_allowlist_raw = _os_ag.environ.get("PROXION_ACCESS_GRANTS_SCOPE_ALLOWLIST", "")
        issuer_hash = _hl_ag.sha256(issuer_allowlist_raw.encode()).hexdigest()[:16] if issuer_allowlist_raw else ""
        scope_hash = _hl_ag.sha256(scope_allowlist_raw.encode()).hexdigest()[:16] if scope_allowlist_raw else ""

        violation_count_24h = 0
        if self._store:
            try:
                import sqlite3 as _sq_ag
                import time as _t_ag
                conn_ag = _sq_ag.connect(self._store.db_path)
                since = _t_ag.time() - 86400
                violation_count_24h = conn_ag.execute(
                    "SELECT COUNT(*) FROM security_events WHERE event_type='access_grant_scope_violation' AND created_at > ?",
                    (since,),
                ).fetchone()[0]
                conn_ag.close()
            except Exception:
                pass

        await websocket.send(json.dumps({
            "type": "access_grants_policy_state",
            "enabled": enabled,
            "issuer_allowlist_hash": issuer_hash,
            "scope_allowlist_hash": scope_hash,
            "violation_count_24h": violation_count_24h,
        }))

    async def _handle_get_security_event_stream(self, websocket, data: dict) -> None:
        """Owner-only: fetch signed security event stream with cursor pagination."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no store"}))
            return
        cursor = data.get("cursor", "")
        limit = min(int(data.get("limit", 100)), 1000)
        from .event_stream import get_events_after as _gea
        result = _gea(
            self._store, cursor, limit,
            self.agent.identity_key, self.agent.identity_pub_bytes,
        )
        await websocket.send(json.dumps({
            "type": "security_event_stream",
            **result,
        }, default=str))

    async def _handle_get_security_exit_gate_status(self, websocket, data: dict) -> None:
        """Owner-only: evaluate all security exit gates and return pass/fail status."""
        from .security_exit_gates import evaluate_all_gates as _eval_gates
        result = _eval_gates(self._store)
        await websocket.send(json.dumps({
            "type": "security_exit_gate_status",
            **result,
        }, default=str))

    async def _handle_list_recovery_drill_templates(self, websocket, data: dict) -> None:
        """Owner-only: list available recovery drill templates."""
        from .recovery_drill_runner import list_drill_templates
        await websocket.send(json.dumps({
            "type": "recovery_drill_templates",
            "templates": list_drill_templates(),
        }))

    async def _handle_run_recovery_drill(self, websocket, data: dict) -> None:
        """Owner-only: execute a named recovery drill scenario."""
        template_id = data.get("template_id", "")
        dry_run = bool(data.get("dry_run", False))
        if not template_id:
            await websocket.send(json.dumps({"type": "error", "message": "template_id required"}))
            return
        from .recovery_drill_runner import run_drill
        result = run_drill(template_id, store=self._store, dry_run=dry_run)
        await websocket.send(json.dumps({"type": "recovery_drill_result", **result}, default=str))

    async def _handle_get_recovery_drill_report(self, websocket, data: dict) -> None:
        """Owner-only: retrieve recent drill results from the store."""
        import time as _t
        window_days = min(int(data.get("window_days", 30)), 365)
        if not self._store:
            await websocket.send(json.dumps({"type": "recovery_drill_report", "drills": []}))
            return
        drills = self._store.get_drill_results_in_window(
            _t.time() - window_days * 86400, _t.time()
        )
        await websocket.send(json.dumps({
            "type": "recovery_drill_report",
            "window_days": window_days,
            "drills": drills,
        }, default=str))

    # ------------------------------------------------------------------
    # R17: Delivery and read receipts
    # ------------------------------------------------------------------

    def _receipt_authorized(self, actor: str, message_id: str, sender_webid: str) -> bool:
        """True when *actor* may send a delivery/read receipt for *message_id* to
        *sender_webid*.

        The receipt is bound to the message's own thread: *actor* must be a party
        to that thread and *sender_webid* must be the thread's genuine sender.
        Without this an authenticated client could persist a receipt for any
        message_id and emit msg_delivered/msg_read to an arbitrary account by
        naming it as sender_webid. Reuses _actor_participates_in_dm, the same
        thread-identity binding read_dm/get_message rely on."""
        if not self._store or not actor or not message_id:
            return False
        msg = self._store.get_message(message_id)
        if not msg:
            return False
        thread_id = msg.get("thread_id")
        if not thread_id or not self._actor_participates_in_dm(actor, thread_id):
            return False
        return bool(sender_webid) and sender_webid == msg.get("from_webid")

    async def _handle_ack_delivered(self, websocket, data: dict) -> None:
        """Client signals that a message was delivered. Persists and notifies sender."""
        from datetime import datetime, timezone
        message_id = data.get("message_id", "")
        sender_webid = data.get("sender_webid", "")
        receiver_webid = self._client_webids.get(websocket, "")
        if not message_id or not receiver_webid:
            await websocket.send(json.dumps({"type": "error", "message": "message_id required"}))
            return
        # Refuse a receipt the caller has no standing to send. Return the normal
        # ack shape (no distinct error) so thread membership is not leaked.
        if self._auth_enforced() and not self._receipt_authorized(
            receiver_webid, message_id, sender_webid
        ):
            await websocket.send(json.dumps({"type": "ack_delivered_ok", "message_id": message_id}))
            return
        delivered_at = datetime.now(timezone.utc).isoformat()
        if self._store:
            self._store.save_receipt(message_id, receiver_webid, delivered_at=delivered_at)
        # Notify original sender if online
        if sender_webid:
            for ws in self._sockets_for(sender_webid):
                try:
                    await ws.send(json.dumps({
                        "type": "msg_delivered",
                        "message_id": message_id,
                        "receiver_webid": receiver_webid,
                        "delivered_at": delivered_at,
                    }))
                except Exception:
                    pass
        await websocket.send(json.dumps({"type": "ack_delivered_ok", "message_id": message_id}))

    async def _handle_ack_read(self, websocket, data: dict) -> None:
        """Client signals that a message was read. Persists and notifies sender."""
        from datetime import datetime, timezone
        message_id = data.get("message_id", "")
        sender_webid = data.get("sender_webid", "")
        receiver_webid = self._client_webids.get(websocket, "")
        if not message_id or not receiver_webid:
            await websocket.send(json.dumps({"type": "error", "message": "message_id required"}))
            return
        # Refuse a receipt the caller has no standing to send. Return the normal
        # ack shape (no distinct error) so thread membership is not leaked.
        if self._auth_enforced() and not self._receipt_authorized(
            receiver_webid, message_id, sender_webid
        ):
            await websocket.send(json.dumps({"type": "ack_read_ok", "message_id": message_id}))
            return
        read_at = datetime.now(timezone.utc).isoformat()
        if self._store:
            self._store.save_receipt(message_id, receiver_webid, read_at=read_at)
        if sender_webid:
            for ws in self._sockets_for(sender_webid):
                try:
                    await ws.send(json.dumps({
                        "type": "msg_read",
                        "message_id": message_id,
                        "receiver_webid": receiver_webid,
                        "read_at": read_at,
                    }))
                except Exception:
                    pass
        await websocket.send(json.dumps({"type": "ack_read_ok", "message_id": message_id}))

    # ------------------------------------------------------------------
    # Safety numbers / contact verification (R18)
    # ------------------------------------------------------------------

    async def _handle_verify_contact(self, websocket, data: dict) -> None:
        """Client provides safety numbers for a peer; gateway confirms and persists."""
        caller_webid = self._client_webids.get(websocket, "")
        peer_webid = data.get("peer_webid", "")
        provided_numbers = data.get("safety_numbers", "")
        if not caller_webid or not peer_webid or not provided_numbers:
            await websocket.send(json.dumps({"type": "error", "message": "missing_fields"}))
            return
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no_store"}))
            return
        # Persist the provided safety numbers (trust-on-first-use or explicit comparison)
        self._store.save_contact_verification(peer_webid, provided_numbers, verified_by=caller_webid)
        asyncio.create_task(self._sync_verification_to_pod(peer_webid, provided_numbers, caller_webid))
        await websocket.send(json.dumps({
            "type": "contact_verified",
            "peer_webid": peer_webid,
            "safety_numbers": provided_numbers,
        }))

    async def _handle_get_contact_verification(self, websocket, data: dict) -> None:
        """Return the stored contact verification record for a peer."""
        peer_webid = data.get("peer_webid", "")
        if not self._store or not peer_webid:
            await websocket.send(json.dumps({"type": "contact_verification", "record": None}))
            return
        caller_webid = self._client_webids.get(websocket, "")
        record = self._store.get_contact_verification(peer_webid, caller_webid)
        await websocket.send(json.dumps({"type": "contact_verification", "record": record}))

    async def _handle_list_verified_contacts(self, websocket, data: dict) -> None:
        """Return the caller's own verified contact records."""
        caller_webid = self._client_webids.get(websocket, "")
        records = self._store.list_contact_verifications(caller_webid) if self._store else []
        await websocket.send(json.dumps({"type": "verified_contacts", "contacts": records}))

    # ------------------------------------------------------------------
    # WebPush subscription management (R18)
    # ------------------------------------------------------------------

    async def _handle_subscribe_push(self, websocket, data: dict) -> None:
        """Store a browser push subscription for offline notifications."""
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return
        endpoint = data.get("endpoint", "")
        # No id given: derive one from owner + endpoint, so the same browser
        # re-subscribing on every connect updates its row instead of adding one.
        subscription_id = data.get("subscription_id") or hashlib.sha256(
            f"{owner_webid}|{endpoint}".encode()).hexdigest()[:24]
        p256dh_b64 = data.get("p256dh_b64", "")
        auth_b64 = data.get("auth_b64", "")
        # The id names the pod file (push/<id>.json): keep it a plain token, and
        # never take over an id another account already holds (the pod copy would
        # overwrite theirs even though the local row is refused).
        if not isinstance(subscription_id, str) or not _PUSH_SUB_ID_RE.fullmatch(subscription_id):
            await websocket.send(json.dumps({"type": "error", "message": "invalid_subscription_id"}))
            return
        _sub_owner = self._store.get_push_subscription_owner(subscription_id)
        if _sub_owner and _sub_owner != owner_webid:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_subscription_id"}))
            return
        if not endpoint or not p256dh_b64 or not auth_b64:
            await websocket.send(json.dumps({"type": "error", "message": "missing_subscription_fields"}))
            return
        # SSRF guard: never store an endpoint we could later be coerced into POSTing
        # to a private/loopback/metadata host. Same validator the relay path uses.
        from .webpush import is_safe_push_endpoint
        if not is_safe_push_endpoint(endpoint):
            await websocket.send(json.dumps({"type": "error", "message": "invalid_push_endpoint"}))
            return
        if self._store.push_subscription_expired(owner_webid, endpoint, p256dh_b64, auth_b64):
            await websocket.send(json.dumps({"type": "push_subscription_expired", "endpoint": endpoint,
                                             "p256dh_b64": p256dh_b64, "auth_b64": auth_b64}))
            return
        for _old in self._store.save_push_subscription(subscription_id, owner_webid, endpoint, p256dh_b64, auth_b64) or []:
            asyncio.create_task(self._delete_push_subscription_from_pod(_old))
        asyncio.create_task(self._sync_push_subscription_to_pod(subscription_id, owner_webid, endpoint, p256dh_b64, auth_b64))
        await websocket.send(json.dumps({
            "type": "push_subscribed",
            "subscription_id": subscription_id,
            "endpoint": endpoint, "p256dh_b64": p256dh_b64, "auth_b64": auth_b64,
        }))

    async def _handle_unsubscribe_push(self, websocket, data: dict) -> None:
        """Remove a push subscription. Scoped to the caller's own subscriptions."""
        subscription_id = data.get("subscription_id", "")
        owner_webid = self._client_webids.get(websocket, "")
        if self._store and subscription_id and owner_webid:
            # The pod copy goes only when the caller owned the row: another
            # account's id must not delete that account's pod record.
            if self._store.delete_push_subscription(subscription_id, owner_webid):
                asyncio.create_task(self._delete_push_subscription_from_pod(subscription_id))
        await websocket.send(json.dumps({"type": "push_unsubscribed", "subscription_id": subscription_id}))

    # ------------------------------------------------------------------
    # Solid inbox webhook (R77): closed-app push for LDN chat invitations.
    #
    # CSS cannot Web-Push a browser (no WebPushChannel2023 by default), but it can
    # POST a notification to a URL we name when a resource changes (WebhookChannel2023).
    # The client subscribes its inbox with sendTo = {origin}/solid-webhook/{token}; on
    # a change, CSS calls us and we relay a privacy-preserving Web Push. The token is a
    # stateless HMAC over the WebID, so no per-user table and it survives restart when
    # VAPID is persisted.
    # ------------------------------------------------------------------

    def _inbox_webhook_secret(self):
        """Symmetric key for inbox-webhook tokens, derived from the VAPID private key."""
        pem = getattr(self, "_vapid_private_pem", "") or ""
        if not pem:
            return None
        import hashlib
        return hashlib.sha256(("proxion-inbox-webhook:" + pem).encode("utf-8")).digest()

    def _inbox_webhook_token(self, webid: str) -> str:
        """A capability token encoding `webid`, verifiable by us alone. '' if unavailable."""
        secret = self._inbox_webhook_secret()
        if not secret or not webid:
            return ""
        import base64
        import hashlib
        import hmac
        mac = hmac.new(secret, webid.encode("utf-8"), hashlib.sha256).digest()[:16]
        wid = base64.urlsafe_b64encode(webid.encode("utf-8")).rstrip(b"=").decode()
        sig = base64.urlsafe_b64encode(mac).rstrip(b"=").decode()
        return f"{wid}.{sig}"

    def _verify_inbox_webhook_token(self, token: str):
        """Recover the WebID from a token if the HMAC checks out, else None."""
        secret = self._inbox_webhook_secret()
        if not secret or not token or "." not in token:
            return None
        import base64
        import hashlib
        import hmac
        try:
            wid_b64, sig_b64 = token.split(".", 1)
            webid = base64.urlsafe_b64decode(wid_b64 + "=" * (-len(wid_b64) % 4)).decode("utf-8")
            sig = base64.urlsafe_b64decode(sig_b64 + "=" * (-len(sig_b64) % 4))
        except Exception:
            return None
        expected = hmac.new(secret, webid.encode("utf-8"), hashlib.sha256).digest()[:16]
        if not hmac.compare_digest(sig, expected):
            return None
        return webid

    # Minimum seconds between inbox pushes to one WebID. Collapses a webhook push
    # (R77) and a poll push (R78) for the same invite; the SW's shared invite tag
    # collapses any that still slip through at the OS layer.
    _INBOX_PUSH_MIN_INTERVAL = 60.0

    def _send_inbox_push(self, webid: str) -> bool:
        """Send a content-free 'new invitation' push to a WebID's devices, rate-limited."""
        if not webid or not self._store:
            return False
        subs = self._store.get_push_subscriptions(webid)
        vpk = getattr(self, "_vapid_private_pem", None)
        vsub = getattr(self, "_vapid_subject", None)
        if not (subs and vpk and vsub):
            return False
        import time as _t
        last = self._last_inbox_push.get(webid, 0.0)
        now = _t.time()
        if now - last < self._INBOX_PUSH_MIN_INTERVAL:
            return False
        self._last_inbox_push[webid] = now
        from .webpush import send_web_push, is_safe_push_endpoint, bind_push_recipient
        sent = False
        for sub in subs:
            # Defense in depth: skip a stored endpoint that no longer validates.
            if not is_safe_push_endpoint(sub.get("endpoint", "")):
                continue
            try:
                ok = send_web_push(
                    subscription={
                        "endpoint": sub["endpoint"],
                        "keys": {"p256dh": sub["p256dh_b64"], "auth": sub["auth_b64"]},
                    },
                    # Privacy-preserving: type only, no sender or content.
                    payload=bind_push_recipient({"type": "invite", "thread_id": ""}, webid),
                    vapid_private_pem=vpk,
                    vapid_subject=vsub,
                    on_expired=lambda sub=sub: self._store.expire_push_subscription(sub),
                )
                sent = sent or bool(ok)
            except Exception:
                pass
        return sent

    def _deliver_inbox_webhook(self, token: str) -> bool:
        """A CSS webhook fired for a user's inbox: send a content-free push nudge.

        Synchronous (send_web_push does network I/O); the HTTP route offloads it to an
        executor so the 204 returns immediately. Returns True if a push was sent.
        """
        webid = self._verify_inbox_webhook_token(token)
        if not webid:
            return False
        return self._send_inbox_push(webid)

    # ------------------------------------------------------------------
    # R78 (L2): outbound inbox poll for gateways that are NOT publicly reachable.
    #
    # Instead of waiting for CSS to POST us (R77 webhook, needs an open port), we
    # authenticate to the pod and poll each push-subscribed user's inbox ourselves,
    # pushing when a new notification appears. Outbound only, so it works behind NAT.
    # Needs the user to have granted the gateway's WebID acl:Read on their inbox.
    # ------------------------------------------------------------------

    _LDP_INBOX_RE = None  # compiled lazily

    _INBOX_POLL_MAX_BODY = 4 * 1024 * 1024

    def _inbox_poll_get(self, client, url: str) -> bytes:
        """Authenticated GET for the inbox poll, confined to our own pod's origin.

        The polled WebIDs come from push subscriptions, so the URLs are untrusted:
        the pod credentials go only to the origin of the pod this gateway is
        connected to, a redirect is refused rather than followed, and a hostname
        must resolve to a public address that the request is then pinned to (no
        DNS rebinding onto the gateway's own network). A pod configured as
        localhost or an IP literal cannot be rebound, so it is fetched directly.
        """
        import ipaddress
        from urllib.parse import urlparse
        from .network import NetworkError, safe_get
        pod = urlparse(getattr(self, "_pod_url", "") or "")
        target = urlparse(url)
        if (not pod.netloc or target.scheme not in ("http", "https")
                or (target.scheme, target.netloc) != (pod.scheme, pod.netloc)):
            raise NetworkError(f"inbox poll: {url!r} is not on the pod origin")
        host = target.hostname or ""
        try:
            ipaddress.ip_address(host)
            literal = True
        except ValueError:
            literal = host == "localhost"
        if literal:
            return client.get(url)
        headers = {**(getattr(client, "_auth_headers", None) or {}),
                   **client._dynamic_headers("GET", url)}
        return safe_get(url, headers=headers, max_redirects=0,
                        max_bytes=self._INBOX_POLL_MAX_BODY, timeout=10.0)

    def _discover_inbox_from_profile(self, webid: str):
        """The ldp:inbox IRI from a WebID profile, or None.

        The inbox MUST be same-origin as the WebID (a pod hosts its own inbox). This
        blocks an SSRF where a profile advertises an ldp:inbox on an internal/attacker
        host and the gateway then makes an AUTHENTICATED GET to it, leaking creds and
        probing the gateway's network (R80 A3).
        """
        client = self._pod_client()
        if not client or not webid:
            return None
        import re
        from urllib.parse import urlparse
        try:
            body = self._inbox_poll_get(client, webid.split("#")[0]).decode("utf-8", "replace")
        except Exception:
            return None
        m = re.search(r"(?:ldp:inbox|<http://www\.w3\.org/ns/ldp#inbox>)\s*<([^>]+)>", body)
        if not m:
            return None
        inbox = m.group(1)
        try:
            iu, wu = urlparse(inbox), urlparse(webid)
            if iu.scheme not in ("http", "https"):
                return None
            if (iu.scheme, iu.netloc) != (wu.scheme, wu.netloc):
                return None   # cross-origin inbox: refuse to fetch it authenticated
        except Exception:
            return None
        return inbox

    def _list_inbox_children(self, inbox_url: str):
        """The set of child resource IRIs contained in an inbox container, or None on error."""
        client = self._pod_client()
        if not client or not inbox_url:
            return None
        import re
        try:
            body = self._inbox_poll_get(client, inbox_url).decode("utf-8", "replace")
        except Exception:
            return None
        out = set()
        for m in re.finditer(r"<([^>]+)>", body):
            iri = m.group(1)
            # Direct children only: start with the inbox URL and add a segment.
            if iri.startswith(inbox_url) and len(iri) > len(inbox_url) and not iri.endswith(".acl"):
                out.add(iri)
        return out

    def _poll_inboxes_once(self) -> int:
        """Poll every push-subscribed user's inbox; push on newly-appeared notifications.

        First sight of an inbox seeds the seen-set WITHOUT pushing, so pre-existing
        invitations (already visible in-app) do not fire a notification. Returns the
        number of WebIDs pushed this pass.
        """
        if not self._store or not self._pod_client():
            return 0
        pushed = 0
        for webid in self._store.list_push_subscription_owners():
            try:
                inbox = self._discover_inbox_from_profile(webid)
                if not inbox:
                    continue
                children = self._list_inbox_children(inbox)
                if children is None:
                    continue   # unreadable (no grant / offline): skip, try next pass
                seen = self._inbox_seen.get(inbox)
                if seen is None:
                    self._inbox_seen[inbox] = set(children)   # seed, no push
                    continue
                fresh = children - seen
                # Track the CURRENT children only, not the union of all ever seen, so a
                # long-running gateway does not accumulate dismissed notification URLs
                # without bound (R80 A3). Correct because fresh = current - previous.
                self._inbox_seen[inbox] = set(children)
                if fresh and self._send_inbox_push(webid):
                    pushed += 1
            except Exception:
                continue
        return pushed

    async def inbox_poll_loop(self):
        """Poll granted inboxes for new invitations and push. Runs regardless of whether
        any app is connected (the point is closed-app delivery). Best-effort; errors
        back off. Enabled only when the gateway itself is connected to a pod."""
        import asyncio as _a
        interval = 45.0
        while not self._stop_event.is_set():
            try:
                if self._pod_client() and self._store and self._store.list_push_subscription_owners():
                    await _a.get_event_loop().run_in_executor(None, self._poll_inboxes_once)
            except Exception as exc:
                logger.debug("inbox_poll_loop error: %s", exc)
            try:
                await _a.wait_for(self._stop_event.wait(), timeout=interval)
            except _a.TimeoutError:
                pass

    async def _handle_get_gateway_webid(self, websocket, data: dict) -> None:
        """Tell the client the gateway's WebID so it can grant inbox read for the
        outbound poll path (R78 L2)."""
        await websocket.send(json.dumps({
            "type": "gateway_webid",
            "webid": self._pod_webid or "",
        }))

    async def _handle_get_inbox_webhook(self, websocket, data: dict) -> None:
        """Give the connected user their inbox-webhook token so the client can point
        CSS's WebhookChannel2023 at us (sendTo = {origin}/solid-webhook/{token})."""
        owner_webid = self._client_webids.get(websocket, "")
        token = self._inbox_webhook_token(owner_webid) if owner_webid else ""
        await websocket.send(json.dumps({
            "type": "inbox_webhook",
            "token": token,
            "path": "/solid-webhook/",
        }))

    # ------------------------------------------------------------------
    # DM session lifecycle (R18)
    # ------------------------------------------------------------------

    async def _handle_list_dm_sessions(self, websocket, data: dict) -> None:
        """Return active DM sessions for the caller."""
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid or not self._store:
            await websocket.send(json.dumps({"type": "dm_sessions", "sessions": []}))
            return
        sessions = self._store.list_dm_sessions(owner_webid)
        await websocket.send(json.dumps({"type": "dm_sessions", "sessions": sessions}))

    async def _handle_expire_dm_session(self, websocket, data: dict) -> None:
        """Force-expire a specific DM session (e.g. 'forget this device')."""
        owner_webid = self._client_webids.get(websocket, "")
        session_id = data.get("session_id", "")
        if not session_id or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "session_id required"}))
            return
        session = self._store.get_dm_session_by_id(session_id)
        if not session or session.get("owner_webid") != owner_webid:
            await websocket.send(json.dumps({"type": "error", "message": "not_found"}))
            return
        self._store.delete_dm_session(session_id)
        # Notify any open sockets for this owner
        for ws in self._sockets_for(owner_webid):
            try:
                await ws.send(json.dumps({
                    "type": "session_expired",
                    "session_id": session_id,
                    "peer_webid": session.get("peer_webid"),
                }))
            except Exception:
                pass

    # ------------------------------------------------------------------
    # Device key registration (R19, schema v45)
    # ------------------------------------------------------------------

    async def _handle_register_device(self, websocket, data: dict) -> None:
        """Register a new device key with Ed25519 attestation proof."""
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return
        device_id = data.get("device_id", "")
        device_pub_b64 = data.get("device_pub_b64", "")
        attestation_b64 = data.get("attestation_b64", "")
        timestamp = float(data.get("timestamp", 0))
        if not device_id or not device_pub_b64 or not attestation_b64 or not timestamp:
            await websocket.send(json.dumps({"type": "error", "message": "missing_fields"}))
            return
        from .device_registry import verify_device_attestation
        if not verify_device_attestation(device_pub_b64, owner_webid, device_id, timestamp, attestation_b64):
            await websocket.send(json.dumps({"type": "error", "message": "invalid_attestation"}))
            return
        if not self._store.register_device(device_id, owner_webid, device_pub_b64, attestation_b64):
            await websocket.send(json.dumps({"type": "error", "message": "device_limit_reached"}))
            return
        # Carry the attestation's signed timestamp to the pod so the record can be
        # re-verified on restore (a plain registered_at cannot).
        asyncio.create_task(self._sync_device_to_pod(
            device_id, owner_webid, device_pub_b64, attestation_b64,
            attest_timestamp=timestamp,
        ))
        await websocket.send(json.dumps({
            "type": "device_registered",
            "device_id": device_id,
            "owner_webid": owner_webid,
        }))

    async def _handle_list_devices(self, websocket, data: dict) -> None:
        """Return all registered devices for the caller."""
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid or not self._store:
            await websocket.send(json.dumps({"type": "devices", "devices": []}))
            return
        devices = self._store.list_devices(owner_webid)
        # Strip attestation bytes from the public response
        safe = [{k: v for k, v in d.items() if k != "attestation_b64"} for d in devices]
        await websocket.send(json.dumps({"type": "devices", "devices": safe}))

    async def _handle_unregister_device(self, websocket, data: dict) -> None:
        """Remove a device registration (owner can only remove their own devices)."""
        owner_webid = self._client_webids.get(websocket, "")
        device_id = data.get("device_id", "")
        if not owner_webid or not device_id or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "missing_fields"}))
            return
        device = self._store.get_device(device_id)
        if not device or device.get("owner_webid") != owner_webid:
            await websocket.send(json.dumps({"type": "error", "message": "not_found"}))
            return
        self._store.unregister_device(device_id)
        asyncio.create_task(self._delete_device_from_pod(device_id))
        await websocket.send(json.dumps({"type": "device_unregistered", "device_id": device_id}))

    async def _handle_rotate_spk(self, websocket, data: dict) -> None:
        """Client uploads a fresh signed prekey after receiving spk_rotation_needed."""
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return
        bundle = data.get("bundle", {})
        spk_id = bundle.get("signed_prekey_id")
        spk_pub = bundle.get("signed_prekey_pub_b64")
        spk_priv = bundle.get("signed_prekey_priv_b64", "")
        spk_created_at = float(bundle.get("spk_created_at", 0))
        old_prekey_id = data.get("old_prekey_id")
        if not spk_id or not spk_pub:
            await websocket.send(json.dumps({"type": "error", "message": "missing_fields"}))
            return
        # Store the new SPK with its creation timestamp
        self._store.save_prekey_with_timestamp(
            spk_id, owner_webid, spk_pub, spk_priv, one_time=False,
            spk_created_at=spk_created_at or __import__("time").time(),
        )
        # Mark the old SPK expired (retained 48h for in-flight sessions).
        # Scope to the caller so a supplied id can't expire a peer's SPK.
        if old_prekey_id and self._store:
            self._store.mark_prekey_expired(int(old_prekey_id), owner_webid)
        await websocket.send(json.dumps({
            "type": "spk_rotated",
            "signed_prekey_id": spk_id,
        }))

    async def _handle_get_peer_devices(self, websocket, data: dict) -> None:
        """Return device list for a peer (public key refs only, no attestation)."""
        peer_webid = data.get("peer_webid", "")
        if not peer_webid:
            await websocket.send(json.dumps({"type": "error", "message": "peer_webid required"}))
            return
        if not self._store:
            await websocket.send(json.dumps({
                "type": "peer_devices", "peer_webid": peer_webid, "devices": []
            }))
            return
        # Only a related account may enumerate a peer's device roster; without a
        # relationship gate any caller could harvest per-device ids and keys for
        # any account (the account did is public). The own account resolves
        # locally and needs no relationship. Gated on _auth_enforced() so
        # loopback single-user dev is unaffected; the refusal returns the empty
        # shape so peer existence is not leaked. last_seen_at is dropped: fanout
        # needs the keys, not per-device activity.
        caller_webid = self._client_webids.get(websocket, "")
        if (self._auth_enforced() and peer_webid != caller_webid
                and not self._authorized_relationship(peer_webid)):
            await websocket.send(json.dumps({
                "type": "peer_devices", "peer_webid": peer_webid, "devices": []
            }))
            return
        devices = self._store.list_devices(peer_webid)
        result = [
            {
                "device_id": d["device_id"],
                "device_pub_b64": d["device_pub_b64"],
            }
            for d in devices
        ]
        await websocket.send(json.dumps({
            "type": "peer_devices", "peer_webid": peer_webid, "devices": result
        }))

    async def _handle_get_peer_device_keys(self, websocket, data: dict) -> None:
        """Return a peer account's per-device E2E x25519 keys for DM fanout.

        Response: {type: peer_device_keys, peer_webid, devices:[{device_id, pub_b64u}]}.
        """
        peer_webid = data.get("peer_webid", "")
        if not peer_webid or not self._store:
            await websocket.send(json.dumps({
                "type": "peer_device_keys", "peer_webid": peer_webid, "devices": [],
            }))
            return
        # Same relationship gate as get_peer_devices: only a related account (or
        # the caller's own account) may fetch a peer's per-device x25519 keys.
        # Gated on _auth_enforced() so loopback dev is unaffected; refusal
        # returns the empty shape and never leaks peer existence.
        caller_webid = self._client_webids.get(websocket, "")
        if (self._auth_enforced() and peer_webid != caller_webid
                and not self._authorized_relationship(peer_webid)):
            await websocket.send(json.dumps({
                "type": "peer_device_keys", "peer_webid": peer_webid, "devices": [],
            }))
            return
        devices = self._store.list_device_e2e_keys(peer_webid)
        # Cross-gateway peer: their devices aren't in OUR store — fetch the
        # roster from their gateway (signed, relationship-gated /devices) so a
        # multi-device peer gets per-device fanout across gateways too. Own
        # account and local peers never hit this (they resolve locally above).
        if not devices and peer_webid != caller_webid:
            devices = await self._fetch_remote_device_keys(peer_webid)
        await websocket.send(json.dumps({
            "type": "peer_device_keys", "peer_webid": peer_webid, "devices": devices,
        }))

    async def _handle_publish_device_xwing(self, websocket, data: dict) -> None:
        """Attach this device's X-Wing key to its roster entry.

        The key is signed by the device's own did:key, and a linked device sends
        the delegation cert its account signed; both are checked here and again
        by every reader, so the roster cannot be used to plant a key."""
        from .device_xwing import verify_device_xwing
        identity = self._client_webids.get(websocket, "")
        device = self._session_device_did.get(websocket) or identity
        xwing_pub, xwing_sig, cert = data.get("xwing_pub"), data.get("xwing_sig"), data.get("device_cert")
        ok = False
        if self._store and identity.startswith("did:key:"):
            if device != identity:
                from .device_cert import verify_device_cert
                if verify_device_cert(cert, expected_device_did=device, expected_account_did=identity) != identity:
                    cert = None
            else:
                cert = None
            if verify_device_xwing(device, xwing_pub, xwing_sig) and (device == identity or cert):
                ok = self._store.save_device_xwing(identity, device, xwing_pub, xwing_sig,
                                                   json.dumps(cert) if cert else "")
        await websocket.send(json.dumps({"type": "device_xwing_published", "ok": bool(ok)}))

    async def _handle_sync_contact_verifications(self, websocket, data: dict) -> None:
        """Return contact verification records for the requesting user since a timestamp."""
        owner_webid = self._client_webids.get(websocket, "")
        since = float(data.get("since", 0))
        if not owner_webid or not self._store:
            await websocket.send(json.dumps({
                "type": "contact_verifications_sync", "records": []
            }))
            return
        records = self._store.list_contact_verifications(owner_webid)
        result = [r for r in records if r.get("verified_at", 0) > since]
        await websocket.send(json.dumps({
            "type": "contact_verifications_sync",
            "owner_webid": owner_webid,
            "records": result,
        }))

    async def _handle_apply_contact_verification_sync(self, websocket, data: dict) -> None:
        """Upsert a contact verification record from a peer device; higher version wins."""
        record = data.get("record", {})
        owner_webid = self._client_webids.get(websocket, "")
        if not record or not self._store or not owner_webid:
            await websocket.send(json.dumps({
                "type": "contact_verification_sync_ack", "ok": False
            }))
            return
        # Force the row into the caller's own namespace. The read side
        # (_handle_sync_contact_verifications) already scopes to the caller;
        # binding verified_by here stops a stranger from forging or overwriting
        # another account's safety-number records via a client-supplied
        # verified_by. Legitimate self-sync is unchanged: the owner's own
        # devices register under this same account identity.
        self._store.apply_contact_verification_sync(record, owner_webid=owner_webid)
        await websocket.send(json.dumps({
            "type": "contact_verification_sync_ack", "ok": True
        }))

    async def _handle_set_primary_device(self, websocket, data: dict) -> None:
        """Mark one device as primary for the requesting user."""
        owner_webid = self._client_webids.get(websocket, "")
        device_id = data.get("device_id", "")
        if not owner_webid or not device_id or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_request"}))
            return
        self._store.set_device_primary(device_id, owner_webid)
        await websocket.send(json.dumps({
            "type": "primary_device_set",
            "device_id": device_id,
            "owner_webid": owner_webid,
        }))

    async def _handle_revoke_device_and_rekey(self, websocket, data: dict) -> None:
        """Unregister a device and notify remaining devices to rekey."""
        owner_webid = self._client_webids.get(websocket, "")
        device_id = data.get("device_id", "")
        if not owner_webid or not device_id or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_request"}))
            return
        # Refuse to revoke the account's own primary identity through this path —
        # device_id == owner_webid would put the account DID itself in the
        # revocation set and lock the whole account out.
        if device_id == owner_webid:
            await websocket.send(json.dumps({"type": "error", "message": "cannot_revoke_primary"}))
            return
        existing = self._store.get_device(device_id)
        if not existing or existing.get("owner_webid") != owner_webid:
            await websocket.send(json.dumps({"type": "error", "message": "device_not_found"}))
            return
        try:
            if not self._store.revoke_registered_device(owner_webid, device_id):
                await websocket.send(json.dumps({"type": "error", "message": "device_not_found"}))
                return
        except Exception:
            logger.warning("Could not persist device revocation", exc_info=True)
            await websocket.send(json.dumps({"type": "error", "message": "device_revocation_failed"}))
            return
        if device_id.startswith("did:key:"):
            self._revoked_dids.add(device_id)
        revoke_event = json.dumps({
            "type": "device_revoked",
            "device_id": device_id,
            "owner_webid": owner_webid,
        })
        revoked_sockets = []
        for ws in self._sockets_for(owner_webid):
            if self._session_device_did.get(ws) == device_id:
                revoked_sockets.append(ws)
                continue
            if ws is websocket:
                continue
            try:
                await ws.send(revoke_event)
            except Exception:
                pass
        try:
            await websocket.send(json.dumps({"type": "device_revoked_ack", "device_id": device_id}))
        except Exception:
            pass  # A lost acknowledgement cannot prevent cutting revoked sessions.
        for ws in revoked_sockets:
            # Stop outbound delivery even when the transport refuses to close.
            self.clients.discard(ws)
            self._detach_socket_identity(ws, owner_webid)
            self._pb_forget_socket(ws)
            for room in self._local_rooms.values():
                room["members"].discard(ws)
            try:
                await self._cleanup_voice_sessions(ws, owner_webid)
            except Exception:
                logger.debug("Voice cleanup after device revocation failed", exc_info=True)
            try:
                await ws.send(json.dumps({"type": "session_revoked", "reason": "device_revoked"}))
                await ws.close(1008, "device_revoked")
            except Exception:
                pass

    # ---- Multi-device pairing relay (delegation cert distribution) -----------
    # A primary starts a pairing session and shows a QR carrying the pairing_code
    # (+ its gateway URL). The new device connects, submits its freshly-generated
    # device_did against the code; the gateway forwards that to the primary, which
    # signs a delegation cert and relays it back through the gateway. The cert is
    # NON-secret (public authorization), so the relay carries no key material.
    _PAIRING_TTL = 300           # seconds a pairing session stays claimable
    _PAIRING_MAX = 64            # cap concurrent sessions (DoS guard)

    def _prune_pairing_sessions(self) -> None:
        import time as _t
        now = _t.time()
        for _c in [c for c, s in self._pairing_sessions.items() if s.get("expires_at", 0) <= now]:
            self._pairing_sessions.pop(_c, None)

    @staticmethod
    def _pairing_safety_code(device_did: str) -> str:
        """Short human-verifiable code so the user can confirm the right device."""
        import hashlib
        h = hashlib.sha256(device_did.encode()).hexdigest()
        # 8 digits (not 6) so a relay cannot feasibly grind a device key whose code
        # collides with the substituted one. Must stay identical to web/pairing.js.
        return f"{int(h[:8], 16) % 100000000:08d}"

    async def _handle_pair_start(self, websocket, data: dict) -> None:
        """Authenticated primary opens a pairing session; returns a pairing_code."""
        import secrets
        import time as _t
        correlation = {"cmd": "pair_start"}
        request_id = data.get("request_id")
        if isinstance(request_id, str) and len(request_id) <= 200:
            correlation["request_id"] = request_id
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid:
            await websocket.send(json.dumps({**correlation, "type": "error", "message": "not_registered"}))
            return
        self._prune_pairing_sessions()
        if len(self._pairing_sessions) >= self._PAIRING_MAX:
            await websocket.send(json.dumps({**correlation, "type": "error", "message": "pairing_busy"}))
            return
        code = secrets.token_urlsafe(12)
        self._pairing_sessions[code] = {
            "account_webid": owner_webid,
            "primary_ws": websocket,
            "device_ws": None,
            "device_did": None,
            "created_at": _t.time(),
            "expires_at": _t.time() + self._PAIRING_TTL,
            "status": "started",
        }
        await websocket.send(json.dumps({
            **correlation,
            "type": "pairing_started",
            "pairing_code": code,
            "expires_in": self._PAIRING_TTL,
        }))

    async def _handle_pair_submit(self, websocket, data: dict) -> None:
        """New (unregistered) device submits its device_did against a pairing_code."""
        correlation = {"cmd": "pair_submit"}
        request_id = data.get("request_id")
        if isinstance(request_id, str) and len(request_id) <= 200:
            correlation["request_id"] = request_id
        if isinstance(data.get("pairing_code"), str):
            correlation["pairing_code"] = data["pairing_code"]
        code = data.get("pairing_code", "")
        device_did = data.get("device_did", "")
        if not isinstance(code, str) or not code or not isinstance(device_did, str) or not device_did.startswith("did:key:"):
            await websocket.send(json.dumps({**correlation, "type": "pairing_invalid", "reason": "missing_fields"}))
            return
        # A removed device stays removed: its key could never register again, so
        # say so now instead of approving a pairing that cannot work.
        if device_did in getattr(self, "_revoked_dids", set()):
            await websocket.send(json.dumps({**correlation, "type": "pairing_invalid", "reason": "device_revoked"}))
            return
        self._prune_pairing_sessions()
        sess = self._pairing_sessions.get(code)
        if not sess or sess["status"] != "started":
            # Unknown, already-claimed, expired, or already-approved.
            await websocket.send(json.dumps({**correlation, "type": "pairing_invalid", "reason": "no_such_session"}))
            return
        sess["device_ws"] = websocket
        sess["device_did"] = device_did
        sess["status"] = "submitted"
        safety = self._pairing_safety_code(device_did)
        try:
            await sess["primary_ws"].send(json.dumps({
                "type": "pairing_request",
                "pairing_code": code,
                "device_did": device_did,
                "safety_code": safety,
            }))
        except Exception:
            self._pairing_sessions.pop(code, None)
            await websocket.send(json.dumps({**correlation, "type": "pairing_invalid", "reason": "primary_gone"}))
            return
        await websocket.send(json.dumps({
            **correlation, "type": "pairing_submitted", "pairing_code": code, "safety_code": safety,
        }))

    async def _handle_pair_approve(self, websocket, data: dict) -> None:
        """Primary approves: relays the signed delegation cert to the new device."""
        from .device_cert import verify_device_cert
        correlation = {"cmd": "pair_approve"}
        request_id = data.get("request_id")
        if isinstance(request_id, str) and len(request_id) <= 200:
            correlation["request_id"] = request_id
        owner_webid = self._client_webids.get(websocket, "")
        code = data.get("pairing_code", "")
        cert = data.get("delegation_cert")
        sess = self._pairing_sessions.get(code)
        if not owner_webid or not sess or sess.get("primary_ws") is not websocket:
            await websocket.send(json.dumps({**correlation, "type": "error", "message": "pairing_not_found"}))
            return
        if sess["status"] != "submitted":
            await websocket.send(json.dumps({**correlation, "type": "error", "message": "pairing_not_ready"}))
            return
        # Defense in depth: the cert must authorize exactly this device for this account.
        acct = verify_device_cert(
            cert, expected_device_did=sess["device_did"], expected_account_did=owner_webid,
        )
        if not acct:
            await websocket.send(json.dumps({**correlation, "type": "error", "message": "invalid_cert"}))
            return
        device_ws = sess.get("device_ws")
        self._pairing_sessions.pop(code, None)  # single-use
        if device_ws is not None:
            approved = {
                "type": "pairing_approved",
                "pairing_code": code,
                "delegation_cert": cert,
                "account_did": owner_webid,
            }
            # E5 slice 1: relay the primary's recent DM-history bundle so the new
            # device starts populated. It rides this authenticated channel; drop
            # it if oversized (WS max is 4 MiB) so the cert always gets through.
            _bundle = data.get("history_bundle")
            if _bundle is not None:
                try:
                    if len(json.dumps(_bundle)) <= 1_048_576:
                        approved["history_bundle"] = _bundle
                except Exception:
                    pass
            try:
                await device_ws.send(json.dumps(approved))
            except Exception:
                pass
        await websocket.send(json.dumps({**correlation, "type": "pairing_approve_ack", "pairing_code": code}))

    async def _handle_pair_cancel(self, websocket, data: dict) -> None:
        """Either party cancels; the other side is notified if still present."""
        code = data.get("pairing_code", "")
        sess = self._pairing_sessions.get(code)
        if not sess or websocket not in (sess.get("primary_ws"), sess.get("device_ws")):
            await websocket.send(json.dumps({"type": "pairing_cancelled", "pairing_code": code}))
            return
        self._pairing_sessions.pop(code, None)
        other = sess["device_ws"] if websocket is sess.get("primary_ws") else sess["primary_ws"]
        if other is not None:
            try:
                await other.send(json.dumps({"type": "pairing_cancelled", "pairing_code": code}))
            except Exception:
                pass
        await websocket.send(json.dumps({"type": "pairing_cancelled", "pairing_code": code}))

    async def _handle_device_recovery_code_generate(self, websocket, data: dict) -> None:
        """Generate a single-use device recovery code for the requesting user."""
        import hashlib
        import secrets
        import uuid
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return
        plaintext = secrets.token_hex(16)  # 32 hex chars
        code_hash = hashlib.sha256(plaintext.encode()).hexdigest()
        code_id = str(uuid.uuid4())
        self._store.save_device_recovery_code(code_id, owner_webid, code_hash)
        await websocket.send(json.dumps({
            "type": "device_recovery_code_generated",
            "code_id": code_id,
            "code": plaintext,
            "owner_webid": owner_webid,
        }))

    async def _handle_device_recovery_code_use(self, websocket, data: dict) -> None:
        """Validate a recovery code. Marks it used if valid; rejects if used,
        expired, or wrong."""
        import hashlib
        import time
        code_id = data.get("code_id", "")
        plaintext = data.get("code", "")
        if not code_id or not plaintext or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "missing_fields"}))
            return
        record = self._store.get_device_recovery_code(code_id)
        if not record:
            await websocket.send(json.dumps({"type": "device_recovery_code_invalid", "reason": "not_found"}))
            return
        expires_at = record.get("expires_at")
        if expires_at is not None and time.time() > expires_at:
            # An expired code is treated exactly like an unknown one so the
            # response does not reveal that a real code lapsed.
            try:
                self._store.prune_expired_device_recovery_codes()
            except Exception:
                pass
            await websocket.send(json.dumps({"type": "device_recovery_code_invalid", "reason": "not_found"}))
            return
        if record.get("used_at") is not None:
            await websocket.send(json.dumps({"type": "device_recovery_code_invalid", "reason": "already_used"}))
            return
        import hmac as _hmac
        expected_hash = hashlib.sha256(plaintext.encode()).hexdigest()
        if not _hmac.compare_digest(expected_hash, str(record["code_hash"])):
            await websocket.send(json.dumps({"type": "device_recovery_code_invalid", "reason": "wrong_code"}))
            return
        self._store.use_device_recovery_code(code_id)
        await websocket.send(json.dumps({
            "type": "device_recovery_code_accepted",
            "code_id": code_id,
            "owner_webid": record["owner_webid"],
        }))

    async def _handle_get_connect_id(self, websocket, data: dict) -> None:
        """Encode the caller's DID + gateway URL as a Connect ID for sharing."""
        from .connect_id import encode_connect_id
        own_did = self._client_webids.get(websocket, "") or getattr(self.agent, "webid", "")
        gateway_url = data.get("gateway_url") or getattr(self, "_gateway_http_url", "")
        if not own_did:
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return
        connect_id = encode_connect_id(own_did, gateway_url or "")
        await websocket.send(json.dumps({
            "type": "connect_id",
            "connect_id": connect_id,
            "did": own_did,
            "gateway_url": gateway_url,
        }))

    async def _handle_resolve_connect_id(self, websocket, data: dict) -> None:
        """Decode a Connect ID and return the embedded DID + gateway URL."""
        from .connect_id import decode_connect_id, is_valid_connect_id
        connect_id = data.get("connect_id", "")
        if not is_valid_connect_id(connect_id):
            await websocket.send(json.dumps({
                "type": "error",
                "code": "invalid_connect_id",
                "message": "Connect ID is invalid or has a bad checksum.",
            }))
            return
        resolved = decode_connect_id(connect_id)
        await websocket.send(json.dumps({
            "type": "connect_id_resolved",
            "connect_id": connect_id,
            "did": resolved.get("did", ""),
            "gateway_url": resolved.get("url", ""),
        }))

    async def _handle_request_hole_punch(self, websocket, data: dict) -> None:
        """Initiate a UDP hole punch with a peer.

        The endpoint used in the offer is sourced from the most recent valid
        STUN session cached in the store for the caller.  If no cached session
        exists, the client-supplied local_ip/local_port is used after endpoint
        validation.  The gateway fans out a ``hole_punch_offer`` to the peer
        (if online) and returns a generic ack — without leaking whether the peer
        is currently connected.
        """
        from .hole_punch import HolePunchCoordinator, HolePunchForbidden
        from .stun_client import validate_stun_endpoint
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "store_unavailable"}))
            return

        actor_webid = self._client_webids.get(websocket, "")
        if not actor_webid:
            await websocket.send(json.dumps({"type": "error", "code": "unauthenticated"}))
            return

        peer_webid = data.get("peer_webid", "")
        attempt_nonce = data.get("attempt_nonce", "")
        if not peer_webid:
            await websocket.send(json.dumps({
                "type": "error",
                "code": "missing_fields",
                "message": "peer_webid is required.",
            }))
            return

        coordinator = HolePunchCoordinator(self._store)

        # Authorization: actor must share a room or have a wg_peer record with peer
        if not coordinator.can_attempt_hole_punch(actor_webid, peer_webid):
            if self._store:
                self._store.save_security_event(
                    "hole_punch_authz_denied", "warning", webid=actor_webid,
                    details=f"peer_webid={peer_webid}",
                )
            await websocket.send(json.dumps({
                "type": "error",
                "code": "hole_punch_forbidden",
                "message": "No established relationship with peer.",
            }))
            return

        # Endpoint: prefer store-cached STUN session; fall back to client-supplied
        cached = self._store.get_latest_stun_session_for_owner(actor_webid)
        if cached:
            local_ip = cached["external_ip"]
            local_port = cached["external_port"]
        else:
            local_ip = data.get("local_ip", "")
            local_port = data.get("local_port")
            if not local_ip or local_port is None:
                await websocket.send(json.dumps({
                    "type": "error",
                    "code": "missing_fields",
                    "message": "No cached STUN session found; provide local_ip and local_port.",
                }))
                return
            valid, reason = validate_stun_endpoint(local_ip, int(local_port))
            if not valid:
                if self._store:
                    self._store.save_security_event(
                        "hole_punch_endpoint_rejected", "warning", webid=actor_webid,
                        details=reason,
                    )
                await websocket.send(json.dumps({
                    "type": "error",
                    "code": "invalid_endpoint",
                    "message": reason,
                }))
                return

        attempt_id = coordinator.initiate(
            initiator_webid=actor_webid,
            responder_webid=peer_webid,
            local_ip=local_ip,
            local_port=int(local_port),
            attempt_nonce=attempt_nonce,
        )
        coordinator.record_offer(attempt_id)
        self._metrics["hole_punch_attempts_total"] += 1

        # Fan out hole_punch_offer to all online sockets for peer_webid
        peer_sockets = self._webid_sockets.get(peer_webid, set())
        offer_msg = json.dumps({
            "type": "hole_punch_offer",
            "attempt_id": attempt_id,
            "from_webid": actor_webid,
            "local_ip": local_ip,
            "local_port": local_port,
        })
        for peer_ws in list(peer_sockets):
            try:
                await peer_ws.send(offer_msg)
            except Exception:
                pass

        # Return generic ack — no peer_online leak
        await websocket.send(json.dumps({
            "type": "hole_punch_initiated",
            "attempt_id": attempt_id,
        }))

    async def _handle_hole_punch_complete_notify(self, websocket, data: dict) -> None:
        """Record the result of a hole punch attempt.

        The client reports ``success`` or ``failure`` for a given *attempt_id*.
        The caller must be the initiator or responder of the attempt.  On success
        the transport layer is promoted to direct; on failure the relay path
        remains active.
        """
        from .hole_punch import HolePunchCoordinator, HolePunchForbidden, InvalidPunchTransition
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "store_unavailable"}))
            return

        actor_webid = self._client_webids.get(websocket, "")
        if not actor_webid:
            await websocket.send(json.dumps({"type": "error", "code": "unauthenticated"}))
            return

        attempt_id = data.get("attempt_id", "")
        result = data.get("result", "")  # "success" or "failure"
        peer_ip = data.get("peer_ip")
        peer_port = data.get("peer_port")
        provided_nonce = data.get("attempt_nonce", "")

        if not attempt_id or result not in ("success", "failure"):
            await websocket.send(json.dumps({
                "type": "error",
                "code": "missing_fields",
                "message": "attempt_id and result ('success'|'failure') are required.",
            }))
            return

        # Actor authorization: must be initiator or responder
        attempt = self._store.get_hole_punch_attempt_for_actor(attempt_id, actor_webid)
        if attempt is None:
            self._store.save_security_event(
                "hole_punch_authz_denied", "warning", webid=actor_webid,
                details=f"attempt_id={attempt_id}",
            )
            await websocket.send(json.dumps({
                "type": "error",
                "code": "hole_punch_forbidden",
                "message": "Not authorized to complete this attempt.",
            }))
            return

        # Nonce defense-in-depth: enforce only when both stored and provided are non-empty
        stored_nonce = attempt.get("attempt_nonce", "")
        if stored_nonce and provided_nonce and stored_nonce != provided_nonce:
            self._store.save_security_event(
                "hole_punch_nonce_mismatch", "warning", webid=actor_webid,
                details=f"attempt_id={attempt_id}",
            )
            await websocket.send(json.dumps({
                "type": "error",
                "code": "hole_punch_nonce_mismatch",
                "message": "Attempt nonce does not match.",
            }))
            return

        coordinator = HolePunchCoordinator(self._store)
        try:
            if result == "success":
                if peer_ip and peer_port is not None:
                    coordinator.record_peer_endpoint(attempt_id, actor_webid, peer_ip, int(peer_port))
                coordinator.mark_succeeded(attempt_id, actor_webid)
                self._store.save_security_event(
                    "hole_punch_direct_promotion", "info", webid=actor_webid,
                    details=f"attempt_id={attempt_id} peer={attempt.get('peer_webid','')}",
                )
                self._metrics["hole_punch_succeeded_total"] += 1
                self._metrics["relay_to_direct_recovery_total"] += 1
            else:
                coordinator.mark_failed(attempt_id, actor_webid)
                self._metrics["hole_punch_failed_total"] += 1
        except (HolePunchForbidden, InvalidPunchTransition) as exc:
            self._store.save_security_event(
                "hole_punch_state_invalid", "warning", webid=actor_webid,
                details=f"attempt_id={attempt_id} error={exc}",
            )
            await websocket.send(json.dumps({
                "type": "error",
                "code": "invalid_hole_punch_state_transition",
                "message": str(exc),
            }))
            return

        await websocket.send(json.dumps({
            "type": "hole_punch_complete_ack",
            "attempt_id": attempt_id,
            "result": result,
        }))

    async def _handle_discover_peer(self, websocket, data: dict) -> None:
        """Resolve a peer's Proxion address to their gateway info."""
        correlation = contact_request_correlation("discover_peer", data)
        address = data.get("address", "").strip()
        if not address:
            await websocket.send(json.dumps({**correlation,
                "type": "error", "code": "missing_address", "message": "address required",
            }))
            return

        if self._is_short_invite_url(address):
            address = await self._resolve_short_invite(address)
        result = await self._discover_peer_gateway(address) if address else None
        if not result:
            await websocket.send(json.dumps({**correlation,
                "type": "error", "code": "peer_not_found",
                "message": "Could not reach peer gateway — check the address and try again.",
            }))
            return

        discovered_did = result.get("did", "")
        fp = ""
        try:
            from .pop import fingerprint as _fp
            from .didkey import did_to_pub_key as _d2pk
            fp = _fp(_d2pk(discovered_did))
        except Exception:
            pass

        await websocket.send(json.dumps({**correlation,
            "type": "peer_discovered",
            "did": discovered_did,
            "gateway_http_url": result.get("gateway_http_url", ""),
            "display_name": result.get("display_name") or discovered_did[:20],
            "fingerprint": fp,
            "x25519_pub": result.get("x25519_pub", ""),
            "address": address,
        }))

    _SHORT_INVITE_PATH = re.compile(r"^/i/[0-9a-fA-F]{8,64}/?$")
    _ADDRESS_IN_LANDING = re.compile(r'proxion://invite\?from=([^"&<>\s]+)')

    @classmethod
    def _is_short_invite_url(cls, address: str) -> bool:
        """Whether *address* is a gateway's short invite link (https://gw/i/<token>)."""
        from urllib.parse import urlparse
        try:
            u = urlparse(address)
        except ValueError:
            return False
        return (u.scheme in ("http", "https") and bool(u.netloc)
                and bool(cls._SHORT_INVITE_PATH.match(u.path or "")))

    async def _resolve_short_invite(self, url: str) -> str:
        """Ask the inviting gateway which address its short link stands for.

        Same SSRF-safe transport as discovery. The answer is only a hint: the
        DID in it is checked against that gateway's /.well-known/proxion by
        _discover_peer_gateway. Older gateways answer with the landing page,
        whose deep link carries the same address. Returns "" when unresolved."""
        from urllib.parse import unquote
        from .network import async_safe_get, NetworkError
        try:
            raw = await async_safe_get(
                url.rstrip("/"), timeout=5, max_bytes=65536,
                headers={"Accept": "application/json", "User-Agent": "Proxion/0.1"})
        except NetworkError as exc:
            logger.debug("short invite %s: %s", url, exc)
            return ""
        text = raw.decode("utf-8", errors="replace")
        addr = ""
        try:
            data = json.loads(text)
            if isinstance(data, dict) and isinstance(data.get("from"), str):
                addr = data["from"]
        except ValueError:
            m = self._ADDRESS_IN_LANDING.search(text)
            if m:
                addr = unquote(m.group(1))
        from .relay import parse_proxion_address
        did, gw_url = parse_proxion_address(addr) if addr else ("", None)
        if not did.startswith("did:") or not gw_url or len(addr) > 2048:
            return ""
        return addr

    async def _handle_announce_room_join(self, websocket, data: dict) -> None:
        """Remote user announces they want to federate a local room to their home gateway."""
        room_id = data.get("room_id", "")
        code = data.get("code", "")
        home_gateway = data.get("home_gateway", "").strip()
        caller_webid = self._client_webids.get(websocket, "")

        if not room_id or not caller_webid or not home_gateway:
            await websocket.send(json.dumps({"type": "error", "message": "missing_fields"}))
            return

        room = self._local_rooms.get(room_id)
        if not room:
            await websocket.send(json.dumps({"type": "error", "message": "room_not_found"}))
            return

        # Validate code OR caller must already be a member
        stored_code = room.get("code", "")
        import hmac as _hmac
        code_ok = stored_code and _hmac.compare_digest(
            str(code).encode(), str(stored_code).encode()
        )
        already_member = websocket in room.get("members", set()) or (
            self._store and caller_webid in (self._store.get_room_members(room_id) or [])
        )
        if not code_ok and not already_member:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_code"}))
            return

        if self._store and caller_webid and self._store.is_room_banned(room_id, caller_webid):
            await websocket.send(json.dumps({"type": "error", "message": "banned_from_room"}))
            return

        # F4: bind the federated member's gateway to the caller's OWN known
        # gateway rather than trusting the attacker-controlled announced field.
        # The caller's real gateway is recorded at register time / via the
        # peer-gateway pin, so a distinct row cannot be pointed at an arbitrary
        # host the relay fanout would then POST to. When the caller's gateway is
        # not independently known (pod-free register with no gateway_url) we fall
        # back to the announced value, still SSRF-screened below (the residual).
        known_gw = self._resolve_peer_gateway(caller_webid) if caller_webid else None
        if known_gw:
            home_gateway = known_gw

        if self._is_own_http_url(home_gateway):
            # Same gateway — no federation needed
            await websocket.send(json.dumps({"type": "federated_room_joined", "room_id": room_id, "same_gateway": True}))
            return

        # Reject private/loopback URLs to prevent SSRF via relay fanout
        from .relay import _validate_relay_target as _vrt
        _gw_for_check = home_gateway.replace("wss://", "https://").replace("ws://", "http://")
        if not (await async_validate_url(_vrt, _gw_for_check)):
            await websocket.send(json.dumps({"type": "error", "message": "invalid_home_gateway"}))
            return

        # F4: cap federated members per room. The local join path enforces
        # _MAX_ROOM_MEMBERS; this path had no cap, so anyone with the code could
        # register N distinct dids and grow room_federated_members without bound
        # (unbounded state + relay fanout amplifier). Count local + federated
        # members and reject a NEW member at/over the cap; existing members
        # (re-announcing) are exempt so they are never locked out.
        if self._store:
            from ._gateway_rooms import _MAX_ROOM_MEMBERS
            _fed_members = self._store.get_federated_room_members(room_id) or []
            _is_fed_member = any(_fm["member_did"] == caller_webid for _fm in _fed_members)
            if not already_member and not _is_fed_member:
                _local_members = self._store.get_room_members(room_id) or []
                if len(_local_members) + len(_fed_members) >= _MAX_ROOM_MEMBERS:
                    await websocket.send(json.dumps({"type": "error", "message": "room_full"}))
                    return

        if self._store:
            if not self._store.add_federated_room_member(
                room_id, caller_webid, home_gateway, max_members=_MAX_ROOM_MEMBERS
            ):
                await websocket.send(json.dumps({"type": "error", "message": "room_full"}))
                return
            # R59G: replay the room's custom-emoji set to the new member's
            # gateway (per-emoji deltas — the /relay body cap forbids one blob).
            try:
                self._sync_room_emoji_to_gateway(room_id, home_gateway)
            except Exception:
                pass

        # Notify locally connected members that a federated peer has joined
        _join_event = json.dumps({
            "type": "room_member_joined",
            "room_id": room_id,
            "webid": caller_webid,
            "display_name": self._name_for(websocket, caller_webid),
            "federated": True,
            "gateway": home_gateway,
        })
        for _ws in list(self._local_rooms.get(room_id, {}).get("members", set())):
            try:
                await _ws.send(_join_event)
            except Exception:
                pass

        await websocket.send(json.dumps({
            "type": "federated_room_joined",
            "room_id": room_id,
            "gateway": home_gateway,
        }))

        # Send recent room history so the federated member isn't starting blank
        if self._store:
            _history = self._store.get_messages(room_id, limit=50)
            if _history:
                await websocket.send(json.dumps({
                    "type": "room_history",
                    "room_id": room_id,
                    "messages": _history,
                }))

