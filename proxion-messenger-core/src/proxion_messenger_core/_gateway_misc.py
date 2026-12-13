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
        return "" in owners and self._is_owner_session(websocket)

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

    # ------------------------------------------------------------------
    # R9 handlers
    # ------------------------------------------------------------------

    # ------------------------------------------------------------------
    # R10 handlers
    # ------------------------------------------------------------------

    # ------------------------------------------------------------------
    # R11 handlers
    # ------------------------------------------------------------------

    # ------------------------------------------------------------------
    # R12: Compromise recovery handlers
    # ------------------------------------------------------------------

    # ------------------------------------------------------------------
    # R12: Signed event stream handler
    # ------------------------------------------------------------------

    # ------------------------------------------------------------------
    # R17: Delivery and read receipts
    # ------------------------------------------------------------------

    # ------------------------------------------------------------------
    # Safety numbers / contact verification (R18)
    # ------------------------------------------------------------------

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

    # ------------------------------------------------------------------
    # Device key registration (R19, schema v45)
    # ------------------------------------------------------------------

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
