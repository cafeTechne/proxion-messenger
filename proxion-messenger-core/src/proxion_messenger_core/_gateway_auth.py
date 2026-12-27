"""AuthHandlerMixin — authentication and registration command handlers for ProxionGateway.

Mixin class: add to ProxionGateway's MRO so all methods share `self`.
Requires on self: _pending_auth, _auth_verified, _client_webids, _webid_sockets,
                  _session_meta, _relay_queue, _peer_gateway_urls, _user_presence,
                  _display_names, _local_rooms, _store, agent, config,
                  broadcast(), _make_turn_creds(), _backfill_rooms_from_pod(),
                  _sync_profile_to_pod(), process_command().
"""
from __future__ import annotations

from .network import async_validate_url
import asyncio
import base64
import json
import logging
import os
import secrets
import time
from datetime import datetime, timezone

logger = logging.getLogger("proxion_messenger_core.gateway")


class AuthHandlerMixin:

    # Auth failures are tracked per source IP, NOT per connection. Keying by the
    # socket (previously id(websocket)) made the lockout decorative: closing the
    # connection on the 5th failure handed the attacker a fresh counter on
    # reconnect, so brute force was unlimited at 4 tries per connection. id() is
    # also a memory address CPython reuses after GC, so a stale entry could be
    # inherited by an unrelated new connection and lock out a legitimate user.
    _AUTH_FAIL_WINDOW = 600.0   # seconds a failure counts against an IP
    _AUTH_FAIL_LIMIT = 5

    def _auth_fail_key(self, websocket):
        """Lockout key: source IP when known, else the socket object itself.

        Falling back to the socket (not id(), and not "") matters: an empty IP
        would collapse every unknown-source client into one shared bucket, so a
        single bad actor could lock out everyone.
        """
        ip = (self._session_meta.get(websocket) or {}).get("ip_addr", "") or ""
        return ip if ip else websocket

    def _auth_fail_prune(self, now: float) -> None:
        """Drop expired entries so the map can't grow without bound."""
        counts = getattr(self, "_auth_fail_counts", None)
        if not counts:
            return
        for key in [k for k, v in counts.items()
                    if now - v.get("first_at", now) > self._AUTH_FAIL_WINDOW]:
            counts.pop(key, None)

    def _auth_is_locked_out(self, websocket) -> bool:
        entry = getattr(self, "_auth_fail_counts", {}).get(self._auth_fail_key(websocket))
        if not entry:
            return False
        if time.time() - entry.get("first_at", 0) > self._AUTH_FAIL_WINDOW:
            return False
        return entry.get("count", 0) >= self._AUTH_FAIL_LIMIT

    async def _handle_auth_response(self, websocket, data: dict) -> None:
        _ip_ar = (self._session_meta.get(websocket) or {}).get("ip_addr", "?")
        logger.info("auth_response received from %s (has_pending=%s)", _ip_ar, websocket in self._pending_auth)
        # Enforce the lockout up front, so a locked-out source cannot simply
        # reconnect and keep guessing.
        self._auth_fail_prune(time.time())
        if self._auth_is_locked_out(websocket):
            await websocket.send(json.dumps({"type": "auth_failed", "reason": "auth_lockout"}))
            try:
                await websocket.close(1008, "auth_lockout")
            except Exception:
                pass
            return
        pending = self._pending_auth.pop(websocket, None)
        if not pending:
            await websocket.send(json.dumps({"type": "auth_failed", "reason": "no_pending_challenge"}))
            return
        if time.time() > pending["expires_at"]:
            await websocket.send(json.dumps({"type": "auth_failed", "reason": "challenge_expired"}))
            return
        # Verify session-bound auth context (R7 — prevents challenge replay across sessions)
        if "auth_ctx" in pending:
            _ip_now = (self._session_meta.get(websocket) or {}).get("ip_addr", "") or ""
            _ua_hash_now = (self._session_meta.get(websocket) or {}).get("user_agent_hash", "") or ""
            _nonce_now = pending["nonce"]
            import hashlib as _hl_resp
            _ctx_now = _hl_resp.sha256(
                f"{_ip_now}|{_ua_hash_now}|{_nonce_now}".encode()
            ).hexdigest()
            if _ctx_now != pending["auth_ctx"]:
                logger.warning("Auth context mismatch — possible challenge replay for %s", _ip_now)
                if self._store:
                    self._store.save_security_event(
                        "auth_context_mismatch", "warning",
                        webid=None, ip=_ip_now,
                        details="auth context hash mismatch on response",
                    )
                await websocket.send(json.dumps({"type": "auth_failed", "reason": "context_mismatch"}))
                try:
                    await websocket.close(1008, "auth_failed")
                except Exception:
                    pass
                return
        did = pending["did"]
        if did.startswith("did:key:"):
            try:
                from .didkey import did_to_pub_key
                from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
                pub_bytes = did_to_pub_key(did)
                pub_key = Ed25519PublicKey.from_public_bytes(pub_bytes)
                sig_b64 = data.get("signature", "")
                sig = base64.urlsafe_b64decode(sig_b64 + "==")
                nonce_bytes = pending["nonce"].encode()
                pub_key.verify(sig, nonce_bytes)
            except Exception:
                # Auth failure: track per source IP so the count survives a reconnect.
                _ip = (self._session_meta.get(websocket) or {}).get("ip_addr", "")
                _fail_key = self._auth_fail_key(websocket)
                _fail_counts = getattr(self, "_auth_fail_counts", {})
                _fail_entry = _fail_counts.get(_fail_key, {"count": 0, "first_at": time.time()})
                # Reset window if >10 minutes since first failure
                if time.time() - _fail_entry["first_at"] > self._AUTH_FAIL_WINDOW:
                    _fail_entry = {"count": 0, "first_at": time.time()}
                _fail_entry["count"] += 1
                if hasattr(self, "_auth_fail_counts"):
                    self._auth_fail_counts[_fail_key] = _fail_entry
                if _fail_entry["count"] >= self._AUTH_FAIL_LIMIT:
                    logger.warning("Auth lockout for %s after %d failures", _ip or "unknown", _fail_entry["count"])
                    if self._store:
                        self._store.save_security_event(
                            "auth_lockout", "warning",
                            webid=None, ip=_ip,
                            details=f"locked out after {_fail_entry['count']} failures",
                        )
                    try:
                        await websocket.close(1008, "auth_lockout")
                    except Exception:
                        pass
                    return
                logger.warning(
                    "auth_response signature verification FAILED for DID %s... from %s (attempt %d)",
                    did[:20], _ip or "?", _fail_entry["count"],
                )
                await websocket.send(json.dumps({"type": "auth_failed", "reason": "invalid_signature"}))
                return
        self._auth_verified.add(websocket)
        # Clear failure counter on successful auth
        if hasattr(self, "_auth_fail_counts"):
            self._auth_fail_counts.pop(self._auth_fail_key(websocket), None)
        await self.process_command(websocket, {
            "cmd": "register",
            "did": pending["did"],
            "webid": pending["webid"],
            "display_name": pending["display_name"],
            "gateway_url": pending["gateway_url"],
            "delegation_cert": pending.get("delegation_cert"),
            "dm_commit_v": pending.get("dm_commit_v"),
            "native_media_v": pending.get("native_media_v"),
            "native_direct_v": pending.get("native_direct_v"),
            "native_edit_v": pending.get("native_edit_v"),
            "native_ref_v": pending.get("native_ref_v"),
            "native_action_v": pending.get("native_action_v"),
            "x25519_pub": pending.get("x25519_pub"),
        })

    def _rotated_from_identity(self, identity: str) -> str:
        """The previous identity of an operator whose browser identity changed, or "".

        Only a gateway with exactly one local account holding rooms has an
        unambiguous previous identity. That account must be offline (a live one is
        a different person) and *identity* must have no contacts or DMs of its own
        (it would be an established account, not a fresh key)."""
        if not self._store or not identity:
            return ""
        accounts: set = set()
        for room_id in list(self._local_rooms):
            remote = {m.get("member_did") for m in self._store.get_federated_room_members(room_id)}
            accounts.update(m for m in self._store.get_room_members(room_id) if m not in remote)
        accounts.discard(identity)
        accounts.discard("")
        if len(accounts) != 1:
            return ""
        prev = next(iter(accounts))
        if (prev == self._own_gateway_did() or self._sockets_for_exact(prev)
                or prev in getattr(self, "_revoked_dids", set())):
            return ""
        if (self._store.get_dm_threads(owner_webid=identity)
                or self._store.list_relationships(owner_webid=identity, include_ownerless=False)):
            return ""
        return prev

    async def _handle_register(self, websocket, data: dict) -> None:
        identity = data.get("did", "") or data.get("webid", "")
        _ip_reg = (self._session_meta.get(websocket) or {}).get("ip_addr", "?")
        logger.info("register received from %s — DID=%r", _ip_reg, identity[:40] if identity else "<empty>")
        gateway_url = data.get("gateway_url", "") or ""
        display_name = data.get("display_name", "")
        display_name = display_name[:100]
        if display_name:
            self._display_names[websocket] = display_name

        # Validate gateway_url before caching it
        if gateway_url:
            import urllib.parse as _up
            _gw_ok = False
            if len(gateway_url) <= 512:
                _parsed = _up.urlparse(gateway_url)
                if _parsed.scheme in ("ws", "wss") and not _parsed.username and not _parsed.password:
                    if os.environ.get("PROXION_ALLOW_PRIVATE_RELAY") == "1":
                        _gw_ok = True
                    else:
                        from .relay import _validate_relay_target
                        _gw_ok = (await async_validate_url(_validate_relay_target, gateway_url))
            if not _gw_ok:
                gateway_url = ""

        _env_auth = os.environ.get("PROXION_REQUIRE_AUTH", "")
        if getattr(self, "_force_auth", False) or _env_auth == "1":
            require_auth = True
        elif _env_auth == "0":
            require_auth = False  # explicitly disabled
        else:
            # Auto-require when gateway is bound to a specific routable address (not loopback/wildcard).
            # Wildcard "0.0.0.0"/"::" requires explicit opt-in so local dev isn't affected.
            _host = (getattr(self, "config", None) and self.config.host) or ""
            # Only genuine loopback addresses skip auth.
            # Wildcard bindings (0.0.0.0 / :: / "") are externally routable
            # in production (Docker, VPS) so they must require auth.
            _loopback_only = _host in ("127.0.0.1", "localhost", "::1")
            require_auth = not _loopback_only
        already_verified = websocket in self._auth_verified
        if already_verified:
            self._auth_verified.discard(websocket)
        if require_auth and not already_verified:
            if not identity.startswith("did:key:"):
                _ip_dbg = (self._session_meta.get(websocket) or {}).get("ip_addr", "?")
                logger.warning(
                    "register rejected — unsupported_identity from %s (got %r, expected did:key:...)",
                    _ip_dbg, identity[:40] if identity else "<empty>",
                )
                await websocket.send(json.dumps({
                    "type": "auth_failed",
                    "reason": "unsupported_identity",
                    "detail": "Only did:key identities are supported; WebID via Solid OIDC is not yet implemented.",
                }))
                return
            nonce = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
            _ip_ctx = (self._session_meta.get(websocket) or {}).get("ip_addr", "") or ""
            _ua_hash_ctx = (self._session_meta.get(websocket) or {}).get("user_agent_hash", "") or ""
            import hashlib as _hl_ctx
            _auth_ctx = _hl_ctx.sha256(
                f"{_ip_ctx}|{_ua_hash_ctx}|{nonce}".encode()
            ).hexdigest()
            self._pending_auth[websocket] = {
                "did": identity,
                "webid": data.get("webid", ""),
                "display_name": display_name,
                "gateway_url": gateway_url,
                "nonce": nonce,
                "expires_at": time.time() + 30,
                "auth_ctx": _auth_ctx,
                "delegation_cert": data.get("delegation_cert"),
                "dm_commit_v": data.get("dm_commit_v"),
                "native_media_v": data.get("native_media_v"),
                "native_direct_v": data.get("native_direct_v"),
                "native_edit_v": data.get("native_edit_v"),
                "native_ref_v": data.get("native_ref_v"),
                "native_action_v": data.get("native_action_v"),
                "x25519_pub": data.get("x25519_pub"),
            }
            _ip_dbg2 = (self._session_meta.get(websocket) or {}).get("ip_addr", "?")
            logger.info("auth_challenge issued to %s for DID %s...", _ip_dbg2, identity[:20])
            await websocket.send(json.dumps({"type": "auth_challenge", "nonce": nonce}))
            return

        # R8: reject registration from revoked identities
        if identity and identity in getattr(self, "_revoked_dids", set()):
            logger.warning("Rejecting registration from revoked DID: %s", identity)
            try:
                await websocket.close(1008, "identity_revoked")
            except Exception:
                pass
            return

        # Multi-device delegation: a secondary device authenticates with its own
        # device_did (proven above via the auth challenge when auth is required)
        # plus a delegation_cert the account signed. If the cert is valid, this
        # connection acts AS the account_did — rooms/DMs/presence are shared
        # across all of the account's devices. No cert = ordinary single-device
        # session (backward compatible).
        delegation_cert = data.get("delegation_cert")
        if delegation_cert:
            from .device_cert import verify_device_cert
            device_did = identity
            account_did = verify_device_cert(delegation_cert, expected_device_did=device_did)
            if not account_did:
                logger.warning(
                    "register rejected — invalid delegation cert for device %s...",
                    device_did[:20] if device_did else "<empty>",
                )
                await websocket.send(json.dumps({
                    "type": "auth_failed", "reason": "invalid_delegation",
                }))
                return
            if account_did in getattr(self, "_revoked_dids", set()):
                await websocket.send(json.dumps({
                    "type": "auth_failed", "reason": "identity_revoked",
                }))
                return
            self._session_device_did[websocket] = device_did
            # Record the delegated device in the registry so the account's
            # "Linked Devices" list (list_devices) shows it and it can be revoked.
            if self._store:
                try:
                    import base64 as _b64d
                    from .didkey import did_to_pub_key
                    self._store.register_device(
                        device_did, account_did,
                        _b64d.b64encode(did_to_pub_key(device_did)).decode(),
                        "delegation",
                    )
                except Exception:
                    logger.debug("delegated device registry write failed", exc_info=True)
            identity = account_did

        if identity:
            # R73: remember the connection's proven signing did across a later pod
            # webid register. A did register records itself; a subsequent webid
            # register (which supersedes the display identity) keeps the did so
            # rehost can match an Ed25519-signed descriptor to it. Only the did the
            # connection already registered as is trusted, never one from a payload.
            if str(identity).startswith("did:key:"):
                self._session_signing_did[websocket] = identity
            else:
                _prev_did = self._client_webids.get(websocket, "")
                if str(_prev_did).startswith("did:key:"):
                    self._session_signing_did[websocket] = _prev_did
            # Re-register as a different identity on the same socket: take it out
            # of the old identity's maps first, or that identity stays "online"
            # with a socket that now speaks for someone else.
            _old_identity = self._client_webids.get(websocket, "")
            if _old_identity and _old_identity != identity:
                self._detach_socket_identity(websocket, _old_identity)
            self._client_webids[websocket] = identity
            self._webid_sockets.setdefault(identity, set()).add(websocket)
            # Whether this identity was proven (auth challenge, plus a verified
            # delegation cert for a linked device): only then can it match a
            # recorded owner (_is_persisted_owner).
            if already_verified:
                self._proven_sockets.add(websocket)
            else:
                self._proven_sockets.discard(websocket)
            # R7: single-session mode — revoke all other active sockets for this identity
            if os.environ.get("PROXION_SINGLE_SESSION") == "1":
                _other = [ws for ws in list(self._webid_sockets.get(identity, set())) if ws is not websocket]
                if _other:
                    asyncio.create_task(self._revoke_websockets(_other, "single_session_enforced"))
            # R13.13: track per-identity connections for aggregated presence
            self._presence_by_identity.setdefault(identity, set()).add(websocket)
            import uuid as _uuid_sess
            self._session_meta[websocket] = {
                "dm_commit_v": 1 if data.get("dm_commit_v") == 1 else 0,
                "native_media_v": 1 if type(data.get("native_media_v")) is int and data["native_media_v"] == 1 else 0,
                "native_direct_v": 1 if type(data.get("native_direct_v")) is int and data["native_direct_v"] == 1 else 0,
                "native_edit_v": 1 if type(data.get("native_edit_v")) is int and data["native_edit_v"] == 1 else 0,
                "native_ref_v": 1 if type(data.get("native_ref_v")) is int and data["native_ref_v"] == 1 else 0,
                "native_action_v": 1 if type(data.get("native_action_v")) is int and data["native_action_v"] == 1 else 0,
                "native_media_pub": data.get("x25519_pub"),
                "session_id": str(_uuid_sess.uuid4()),
                "connected_at": datetime.now(timezone.utc).isoformat(),
                "ip_addr": getattr(websocket, 'remote_address', ('unknown',))[0]
                    if isinstance(getattr(websocket, 'remote_address', None), (tuple, list))
                    else str(getattr(websocket, 'remote_address', 'unknown')),
            }
            _E2E_KEYS = ("e2e", "e2e_v", "nonce", "msg_num", "key_header",
                         "ratchet_pub", "pn", "x25519_pub", "file", "kem", "pq_pub", "pq_ct", "pq_ref")
            queued = self._relay_queue.pop(identity, [])
            for _qi, msg in enumerate(queued):
                try:
                    cert_id = msg.get("cert_id")
                    event = {
                        "type": "message",
                        "source": "relay",
                        "from_webid": msg.get("from_webid", ""),
                        "from_display_name": msg.get("display_name") or msg.get("from_webid", "")[:12],
                        "content": msg.get("content", ""),
                        "timestamp": msg.get("timestamp", ""),
                        "message_id": msg.get("message_id", ""),
                        "thread_id": cert_id or msg.get("from_webid", ""),
                        "cert_id": cert_id,
                        "local": True,
                    }
                    if msg.get("reply_to_id"):
                        event["reply_to_id"] = msg["reply_to_id"]
                    for _k in _E2E_KEYS:
                        if _k in msg:
                            event[_k] = msg[_k]
                    _wire = json.dumps(event)
                except Exception:
                    continue  # malformed entry: drop it
                try:
                    await websocket.send(_wire)
                except Exception:
                    # The socket went away mid-drain: put this message and the
                    # rest back in front of anything queued since, so the next
                    # register delivers them instead of losing them.
                    self._relay_queue[identity] = (
                        queued[_qi:] + self._relay_queue.get(identity, []))
                    break
            # Drain per-device fanout envelopes queued while THIS device was
            # offline (fanout has no server history — without this drain those
            # DMs were lost). The primary's device id is the account did.
            _dev_id = self._session_device_did.get(websocket) or identity
            try:
                _fq = self._store.pending_device_fanout(identity, _dev_id) if self._store else []
            except Exception as exc:
                logger.warning("durable fanout read failed: %s", exc)
                _fq = []
            for _env in _fq:
                try:
                    if self._is_blocked_for(identity, _env["from_webid"]):
                        self._store.remove_device_fanout(identity, _dev_id, _env["queue_id"])
                        continue
                    if self._store.is_cert_revoked(f"device:{_dev_id}") or self._client_webids.get(websocket) != identity:
                        break
                    if '_local_dm' in _env['payload']:
                        await websocket.send(json.dumps(_env['payload']['_local_dm']))
                        self._store.remove_device_fanout(identity, _dev_id, _env["queue_id"])
                        continue
                    if 'native_ref_v' in _env['payload'] and not self._native_ref_deliverable(websocket, _env['payload']):
                        continue  # Legacy/changed-key readers cannot consume typed reference text.
                    if not self._store.has_device_fanout(identity, _dev_id, _env["queue_id"]):
                        continue  # removed by account/policy cleanup or another completed drain
                    await websocket.send(json.dumps(self._fanout_commit_event(_env, _dev_id) if self._fanout_commit_capable(websocket) else {
                        "type": "dm_fanout", "message_id": _env["message_id"],
                        "from_webid": _env["from_webid"], "to_device_id": _dev_id,
                        "payload": _env["payload"],
                    }))
                    # Peek, send, remove: a crash before removal replays exact
                    # ciphertext. A successful socket write is the existing
                    # acceptance boundary, not a client commit/read receipt.
                    if self._fanout_commit_capable(websocket):
                        continue  # client must commit receipt/history before removal
                    self._store.remove_device_fanout(identity, _dev_id, _env["queue_id"])
                except Exception as exc:
                    logger.warning("durable fanout drain retained for retry: %s", exc)
                    break
            if gateway_url:
                self._peer_gateway_urls[identity] = gateway_url

            now = datetime.now(timezone.utc).isoformat()
            self._user_presence[identity] = {
                "status": "online",
                "status_message": self._user_presence.get(identity, {}).get("status_message", ""),
                "updated_at": now,
                "last_active_at": now,
            }
            await self.broadcast({
                "type": "presence_update",
                "webid": identity,
                "status": "online",
                "status_message": self._user_presence[identity]["status_message"],
                "updated_at": now,
                "last_active_at": now,
            })
            # First connection for this identity: tell contacts on other gateways.
            if len(self._presence_by_identity.get(identity, ())) == 1:
                asyncio.create_task(self._relay_presence_to_contacts(
                    identity, "online", self._user_presence[identity]["status_message"],
                    display_name=self._display_names.get(websocket, "")))
            turn_creds = self._make_turn_creds(identity)
            # pq_dm_fields: this gateway forwards the post-quantum ratchet fields.
            # room_direct_v: native room file controls (_gateway_room_direct.py).
            registered_msg: dict = {"type": "registered", "webid": identity, "dm_commit_v": 1, "pq_dm_fields": 1, "room_direct_v": 1}
            if self._native_ref_capable(websocket) and self._native_storage_writable():
                registered_msg['native_ref_v'] = 1
                if self._native_action_capable(websocket): registered_msg['native_action_v'] = 1
            if self._native_capable(websocket) and self._native_storage_writable():
                registered_msg["native_media_v"] = 1
                if self._native_edits_capable(websocket):
                    registered_msg["native_edit_v"] = 1
                if self._native_direct_capable(websocket):
                    registered_msg["native_direct_v"] = 1
                    registered_msg["native_direct_account"] = self._own_gateway_did()
            if turn_creds:
                registered_msg["turn"] = turn_creds
            # R85 Track 1: certify the connecting browser's signing key (its clientDid)
            # as speaking for THIS gateway's identity. A federated contact knows us by
            # our gateway did (federation relationships are keyed gateway-to-gateway),
            # not by the browser key that signs a call's DTLS fingerprint. Shipping this
            # cert with a call lets the far side bind the two and show Verified.
            # Only the owner's account (and its linked devices) speaks for the
            # gateway: a guest account holding this cert would show as Verified
            # owner in its calls.
            _signing_did = data.get("did") or ""
            _is_owner = self._is_owner_account(websocket, identity)
            if (isinstance(_signing_did, str) and _signing_did.startswith("did:key:")
                    and _is_owner):
                try:
                    from .device_cert import issue_device_cert
                    registered_msg["gateway_delegation_cert"] = issue_device_cert(
                        self.agent.identity_key, _signing_did, ttl_days=30)
                except Exception:
                    logger.debug("gateway delegation cert issue skipped", exc_info=True)
            registered_msg["owner"] = bool(_is_owner)
            # The locked-delivery key was swapped on disk: tell the owner.
            if _is_owner and getattr(self, "_spool_tampered", None) is not None:
                registered_msg["spool_tampered"] = int(self._spool_tampered)
            # An unclaimed public gateway: the client offers the claim banner.
            # The code itself only ever goes to the gateway log.
            if not _is_owner and self._owner_claim_open():
                registered_msg["claimable"] = True
            await websocket.send(json.dumps(registered_msg))

            if self._store:
                dn = self._display_names.get(websocket)
                # Every session adopts the account's stored name: the name it
                # held locally may be stale (renamed meanwhile on another
                # device) and must not rename the account on reconnect. It only
                # seeds an account that has none; renames go through set_identity.
                if dn:
                    saved_dn = self._store.get_display_name(identity)
                    if saved_dn:
                        dn = None
                        self._display_names[websocket] = saved_dn
                if dn:
                    self._store.save_display_name(identity, dn)
                else:
                    saved_dn = self._store.get_display_name(identity)
                    if saved_dn:
                        self._display_names[websocket] = saved_dn

                x25519_pub = data.get("x25519_pub")
                if x25519_pub:
                    _dev_id = self._session_device_did.get(websocket)
                    if _dev_id is None:
                        # Primary / single device: this key IS the account default.
                        self._store.save_x25519_pub(identity, x25519_pub)
                        self._store.save_device_e2e_key(identity, identity, x25519_pub)
                    else:
                        # Delegated device: record per-device ONLY. Writing it to the
                        # account-level tables would clobber the primary's key, and
                        # peers on the single-send path would then encrypt to the
                        # last-registered device — the primary couldn't decrypt.
                        _existing_devs = {
                            d.get("device_id") for d in self._store.list_device_e2e_keys(identity)
                        }
                        _is_new_device = _dev_id not in _existing_devs
                        self._store.save_device_e2e_key(identity, _dev_id, x25519_pub)
                        # A newly-linked device changes the account's device roster.
                        # Tell the account's OTHER live sessions so they refresh
                        # their fanout key cache and alert the user on new devices.
                        _roster_payload = {"type": "device_roster_changed"}
                        if _is_new_device:
                            _roster_payload["new_device"] = True
                            _roster_payload["device_did"] = _dev_id
                        _roster_evt = json.dumps(_roster_payload)
                        for _peer_ws in list(self._sockets_for(identity)):
                            if _peer_ws is not websocket:
                                try:
                                    await _peer_ws.send(_roster_evt)
                                except Exception:
                                    pass

                # Write operator profile to pod (fire-and-forget). A delegated
                # device must not publish its device key as the account's profile
                # key (remote flavor of the same clobber).
                _prof_dn = self._display_names.get(websocket, "")
                _prof_x25519 = "" if websocket in self._session_device_did else (data.get("x25519_pub") or "")
                if _prof_dn or _prof_x25519:
                    asyncio.create_task(
                        self._sync_profile_to_pod(identity, _prof_dn, _prof_x25519)
                    )

                restored_rooms = []
                for room_id in self._store.get_rooms_for_member(identity):
                    if room_id in self._local_rooms:
                        self._local_rooms[room_id]["members"].add(websocket)
                        r = self._local_rooms[room_id]
                        restored_rooms.append({
                            "id": room_id,
                            "name": r["name"],
                            "code": r["code"],
                            "invite_url": self._room_invite_url(r),
                            "creator_webid": r.get("creator_webid", ""),
                            "local": True,
                        })
                # DID rotation recovery: the operator's browser identity changed (e.g.
                # after an IDB wipe), so it has no SQLite membership while its previous
                # identity still holds the rooms. Adopt that identity's rooms.
                # Only the gateway's owner may do this: behind a proxy every caller
                # looks like loopback, so a loopback check alone would let any fresh
                # identity join every room on the gateway.
                if not restored_rooms and self._local_rooms:
                    _ip = (self._session_meta.get(websocket) or {}).get("ip_addr", "")
                    _prev = ""
                    if _ip in ("127.0.0.1", "::1", "localhost") and self._is_owner_session(websocket):
                        _prev = self._rotated_from_identity(identity)
                    if _prev:
                        _adopt = [
                            (room_id, r) for room_id, r in list(self._local_rooms.items())
                            if _prev in self._store.get_room_members(room_id)
                            and not self._store.is_room_banned(room_id, identity)
                            and not self._store.is_room_banned(room_id, _prev)]
                        logger.info(
                            "DID rotation recovery: adopting %d room(s) of %s for %s from %s",
                            len(_adopt), _prev[:20], identity[:20], _ip,
                        )
                        for room_id, r in _adopt:
                            self._store.add_room_member(room_id, identity)
                            r["members"].add(websocket)
                            restored_rooms.append({
                                "id": room_id,
                                "name": r["name"],
                                "code": r["code"],
                                "invite_url": self._room_invite_url(r),
                                "creator_webid": r.get("creator_webid", ""),
                                "local": True,
                            })

                if self._store and restored_rooms:
                    last_reads = self._store.get_all_last_reads(identity)
                    for r in restored_rooms:
                        r["last_read_ts"] = last_reads.get(r["id"], 0)
                    self._attach_unread_counts(identity, restored_rooms, last_reads)
                if restored_rooms:
                    await websocket.send(json.dumps({"type": "rooms", "rooms": restored_rooms}))
                    asyncio.create_task(
                        self._backfill_rooms_from_pod([r["id"] for r in restored_rooms])
                    )

                local_dms = []
                for t in self._store.get_dm_threads(owner_webid=identity):
                    peer_dn = self._store.get_display_name(t["peer_webid"])
                    local_dms.append({
                        "id": t["thread_id"],
                        "name": peer_dn or t.get("display_name") or t["peer_webid"][:12],
                        "peer_webid": t["peer_webid"],
                        "local": True,
                    })
                if self._store and local_dms:
                    last_reads = self._store.get_all_last_reads(identity)
                    for d in local_dms:
                        d["last_read_ts"] = last_reads.get(d["id"], 0)
                    self._attach_unread_counts(identity, local_dms, last_reads)
                if local_dms:
                    await websocket.send(json.dumps({"type": "local_dms", "dms": local_dms}))

                rel_list = []
                all_last_reads = self._store.get_all_last_reads(identity)
                from .federation import cert_dict_peer_binds_calls
                owner_hex = self.agent.identity_pub_bytes.hex()
                _seen_peers: set = set()
                # Only this account's contacts, as get_relationships scopes them:
                # another account on this gateway has its own.
                for cert_dict in self._store.list_relationships(owner_webid=identity):
                    cert_id = cert_dict.get("certificate_id")
                    peer_did = cert_dict.get("peer_did") or ""
                    # One row per person, by the newest cert, as get_relationships
                    # lists them: a second relationship with the same peer would
                    # otherwise show them twice in the DM list.
                    if peer_did:
                        if peer_did in _seen_peers:
                            continue
                        _seen_peers.add(peer_did)
                    lr_ts = all_last_reads.get(cert_id, 0)
                    unread = self._store.count_messages_after(cert_id, lr_ts)
                    # R86: the peer is whichever party is not us; report whether their
                    # (authenticated) relationship advertises call binding, so the client
                    # can refuse a later stripped call from them as a downgrade.
                    peer_hex = cert_dict.get("subject") if cert_dict.get("issuer") == owner_hex else cert_dict.get("issuer")
                    rel_list.append({
                        "certificate_id": cert_id,
                        "peer_did":       peer_did,
                        "expires_at":     cert_dict.get("expires_at"),
                        "display_name":   self._store.get_display_name(peer_did) if peer_did else None,
                        "x25519_pub":     self._store.get_peer_browser_e2e_key(peer_did) if peer_did else None,
                        "last_read_ts":   lr_ts,
                        "unread_count":   unread,
                        "binds_calls":    cert_dict_peer_binds_calls(cert_dict, peer_hex) if peer_hex else False,
                    })
                if rel_list:
                    await websocket.send(json.dumps({"type": "relationships", "contacts": rel_list}))
                    # A contact seen at a new, unproven gateway URL waits for review.
                    if self._peer_gateway_changes_for(websocket):
                        await self._send_peer_gateway_changes(websocket)
                    # A contact whose post-quantum key changed waits for a decision.
                    await self._send_peer_pq_key_changes(websocket)

                # Push pending friend requests (inbound invites awaiting acceptance).
                # The table also holds the requests this gateway sent; those are
                # left out, or the sender sees their own request as incoming.
                # Sent even when empty: it is the full list, so the client can drop
                # a request restored from the pod that is no longer pending.
                from .gateway import invite_issuer_did
                _own_did = self._own_gateway_did()
                pending_list = []
                for inv in self._store.list_pending_invites("pending") + self._store.list_pending_invites("accepting"):
                    from_did = invite_issuer_did(inv)
                    if not from_did or from_did == _own_did:
                        continue
                    # An expired request can no longer be accepted; do not offer it.
                    invite_status = (self._store.get_pending_invite_row(inv.get("invitation_id")) or {}).get("status", "pending")
                    try:
                        if invite_status == "pending" and float(inv.get("expires_at") or 0) < time.time():
                            continue
                    except (TypeError, ValueError):
                        pass
                    issuer = inv.get("issuer", {})
                    pending_list.append({
                        "invitation_id": inv.get("invitation_id"),
                        "from_did": from_did,
                        "display_name": issuer.get("display_name"),
                        "endpoint_hints": inv.get("endpoint_hints", []),
                        "status": invite_status,
                    })
                await websocket.send(json.dumps({
                    "type": "friend_requests",
                    "pending": pending_list,
                    "complete": True,
                }))
