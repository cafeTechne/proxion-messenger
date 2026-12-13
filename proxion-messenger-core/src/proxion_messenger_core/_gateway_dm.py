"""DmHandlerMixin — direct-message command handlers for ProxionGateway.

Mixin class: add to ProxionGateway's MRO so all methods share `self`.
Requires on self: dm_clients, _client_webids, blocklist, agent, outbox, _store,
    _display_names, _webid_sockets, _did_pod_webids, _local_rooms, _any_socket,
    _name_for, broadcast, _record_peer_gateway, _resolve_peer_gateway, _gateway_http_url
"""
from __future__ import annotations

from .network import async_validate_url
import asyncio
import base64
import json
import logging
import re as _re
from datetime import datetime, timezone
from .command_validation import seq_int

logger = logging.getLogger("proxion_messenger_core.gateway")

# Client-supplied ids that get embedded verbatim in a pod resource path must be a
# single safe path segment. Proxion mints ids as uuids, ``local-``/``file-``
# prefixes and ``msg-``/``m-`` style ids, all of which fit this charset; ``..``,
# ``/`` and a leading dot are refused so a crafted id cannot traverse out of its
# container and overwrite an arbitrary resource on the operator's pod.
_SAFE_POD_ID_RE = _re.compile(r"^[\w.-]{1,128}$")

# Fire-and-forget push fan-outs, held so they are not garbage collected mid-send.
_PUSH_TASKS: "set[asyncio.Future]" = set()


def _is_safe_pod_id(value) -> bool:
    return (
        isinstance(value, str)
        and bool(_SAFE_POD_ID_RE.match(value))
        and not value.startswith(".")
    )

# Ceiling on one-time prekeys per upload and on the total unused pool an owner
# may hold. The client generates ~5 at a time and the replenish threshold is 5,
# so a few hundred is generous headroom while capping unbounded dm_prekeys growth
# from an oversized frame (upload_prekeys is not rate-limited as a heavy command).
MAX_ONE_TIME_PREKEYS_PER_UPLOAD = 200
MAX_UNUSED_ONE_TIME_PREKEYS = 200


class DmHandlerMixin:

    async def _handle_send_dm(self, websocket, data: dict) -> bool | None:
        cert_id = data.get("cert_id")
        content = data.get("content")
        encrypt = data.get("encrypt", True)
        if not self._client_webids.get(websocket):
            await websocket.send(json.dumps({"type": "error", "message": "Not registered"}))
            return
        # R12.2.1: reject if target is revoked
        if self._store:
            cert_dict = self._store.get_relationship_by_cert_id(cert_id) if cert_id else None
            if cert_dict:
                peer_did = cert_dict.get("peer_did", "")
                if peer_did and peer_did in getattr(self, "_revoked_dids", set()):
                    await websocket.send(json.dumps({
                        "type": "error",
                        "message": "contact_revoked",
                        "detail": "This contact has been revoked. You can no longer send messages.",
                    }))
                    return
        # A ratchet-encrypted DM must keep its header (e2e, nonce, msg_num, pn,
        # ratchet_pub, x25519_pub) and its ciphertext as the browser sent them.
        # messaging.compose keeps only content/reply_to_id, so E2E sends never take
        # the pod compose path; they go through the local_dm/relay path below.
        _is_e2e = bool(data.get("e2e")) or "ratchet_pub" in data
        if _is_e2e and cert_id in self.dm_clients:
            _cert = self.dm_clients[cert_id][0]
            if self._is_blocked_for(self._client_webids.get(websocket, ""),
                                    getattr(_cert, "subject", "")):
                await websocket.send(json.dumps({"type": "error", "message": "Recipient is blocked"}))
                return
        if cert_id in self.dm_clients and not _is_e2e:
            cert, client = self.dm_clients[cert_id]

            # Safety Catch: Blocked Recipients. Per-owner (this sender's own
            # block list) so one user's block doesn't stop another from messaging
            # the same peer; falls back to the global file when there's no store.
            _sender_wid = self._client_webids.get(websocket, "")
            # Per-owner + canonicalized (R90 B): cert.subject is a pubkey hex, but blocks
            # are stored as did:key, so _is_blocked_for normalizes both to match.
            _recipient_blocked = self._is_blocked_for(_sender_wid, cert.subject)
            if _recipient_blocked:
                await websocket.send(json.dumps({"type": "error", "message": "Recipient is blocked"}))
                return

            from .messaging import compose, send
            msg = compose(self.agent.identity_key, cert, content, encrypt=encrypt,
                          reply_to_id=data.get("reply_to_id"),
                          message_id=getattr(websocket, "scheduled_message_id", None)
                          if websocket in self._system_ws else None)
            try:
                # Blocking pod write: run it off the event loop.
                await asyncio.get_running_loop().run_in_executor(None, send, msg, client)
                logger.info(f"Sent DM to {cert_id}")
            except Exception as e:
                logger.warning(f"Failed to send DM to {cert_id}, enqueuing: {e}")
                self.outbox.enqueue(msg, target_cert_id=cert_id)
                await websocket.send(json.dumps({"type": "info", "message": "Message queued (offline)"}))
            return True  # Persisted to the pod or handed to the durable outbox.
        elif self._store:
            # No pod client (or an E2E payload): relay delivery via the peer's gateway
            cert_dict = self._store.get_relationship_by_cert_id(cert_id)
            if cert_dict:
                peer_did = cert_dict.get("peer_did")
                if peer_did:
                    _E2E_KEYS = ("e2e", "nonce", "msg_num", "key_header",
                                 "ratchet_pub", "pn", "x25519_pub", "kem", "pq_pub", "pq_ct", "pq_ref")
                    return await self._handle_local_dm(websocket, {
                        "target_webid": peer_did,
                        "content": content,
                        "thread_id": cert_id,
                        "message_id": data.get("message_id"),
                        "reply_to_id": data.get("reply_to_id"),
                        **{k: data[k] for k in _E2E_KEYS if k in data},
                    })
            await websocket.send(json.dumps({"type": "error", "message": f"Unknown DM recipient: {cert_id}"}))
        else:
            await websocket.send(json.dumps({"type": "error", "message": f"Unknown DM recipient: {cert_id}"}))

    async def _handle_edit_message(self, websocket, data: dict) -> None:
        cert_id = data.get("cert_id")
        message_id = data.get("message_id")
        content = data.get("content")
        encrypt = data.get("encrypt", True)
        if not self._client_webids.get(websocket):
            await websocket.send(json.dumps({"type": "error", "message": "Not registered"}))
            return
        # E2E-sealed edit: `content` is ratchet ciphertext and the header rides
        # along to the peer, who decrypts it. Forwarded, never parsed.
        from .command_validation import sealed_fields, sealed_header
        _sealed = sealed_fields(data)
        if _sealed is None:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_e2e_fields"}))
            return
        _hdr = sealed_header(_sealed)
        if cert_id in self.dm_clients:
            cert, client = self.dm_clients[cert_id]
            from .messaging import edit_message, send

            msg = edit_message(
                identity_key=self.agent.identity_key,
                cert=cert,
                original_message_id=message_id,
                new_content=content,
                encrypt=encrypt
            )
            try:
                await asyncio.get_running_loop().run_in_executor(None, send, msg, client)
                logger.info(f"Sent edit for {message_id} to {cert_id}")
                # Deliver the edit to the DM participants ONLY — never broadcast a
                # private DM edit to every client on the gateway.
                _caller = self._client_webids.get(websocket, "")
                _edited_event = json.dumps({
                    "type": "message_edited",
                    "thread_id": cert_id,
                    "message_id": message_id,
                    "new_content": content,
                    "from_webid": _caller,
                    **_hdr,
                })
                _peer = getattr(cert, "subject", "")
                # cert.subject is an ed25519 pub hex; _send_to_identity keys by
                # did:key, so map it (a local cert-DM peer must still get the edit).
                if _peer and not _peer.startswith("did:key:"):
                    try:
                        from .didkey import pub_key_to_did
                        _peer = pub_key_to_did(bytes.fromhex(_peer))
                    except Exception:
                        _peer = ""
                for _identity in {_caller, _peer}:
                    if _identity:
                        await self._send_to_identity(_identity, _edited_event)
            except Exception as e:
                logger.warning(f"Failed to send edit message, enqueuing: {e}")
                self.outbox.enqueue(msg, target_cert_id=cert_id)
                await websocket.send(json.dumps({"type": "info", "message": "Edit queued (offline)"}))
        else:
            # Relay-only cross-gateway DM (no pod client): edit_message used to
            # return "Unknown DM recipient" — editing a federated DM did nothing.
            # Update our store, echo to the editor's sessions, and relay the edit
            # to the peer's gateway (parallels the reaction relay).
            _cd = self._store.get_relationship_by_cert_id(cert_id) if self._store else None
            _peer = _cd.get("peer_did", "") if _cd else ""
            if not _cd or not _peer:
                await websocket.send(json.dumps({"type": "error", "message": f"Unknown DM recipient: {cert_id}"}))
                return
            _caller = self._client_webids.get(websocket, "")
            # Auth-gated participant check (see ProxionGateway._auth_enforced): when
            # auth is enforced, _caller is a proven identity and must be the owner
            # (account/gateway DID) or the peer; auth-off skips it (the local user
            # registers under a session DID ≠ the gateway DID).
            if self._auth_enforced() and _caller not in (self._own_gateway_did(), _peer):
                await websocket.send(json.dumps({"type": "error", "message": "Not a participant in this DM"}))
                return
            if self._store:
                try:
                    self._store.update_message(message_id, content,
                                               edited_at=datetime.now(timezone.utc).isoformat(),
                                               editor_webid=_caller)
                except Exception:
                    pass
            _edited_event = json.dumps({
                "type": "message_edited", "thread_id": cert_id,
                "message_id": message_id, "new_content": content,
                "from_webid": _caller, **_hdr,
            })
            await self._send_to_identity(_caller, _edited_event)
            if self._sockets_for(_peer):
                await self._send_to_identity(_peer, _edited_event)
            else:
                _pg = self._resolve_peer_gateway(_peer)
                if _pg:
                    from .didkey import pub_key_to_did as _p2d_edit
                    asyncio.create_task(self._relay_ephemeral(_pg, {
                        "content_type": "dm_edit",
                        "from_webid": _p2d_edit(self.agent.identity_pub_bytes),
                        "to_webid": _peer,
                        "message_id": message_id,
                        "new_content": content,
                        **_hdr,
                    }))

    async def _handle_get_dms(self, websocket, data: dict) -> None:
        """The caller's DM threads, read from the store so a conversation with a
        peer on another gateway is listed whether or not that peer is connected:
        the caller's own dm_threads rows, plus each contact's thread that holds
        messages (keyed by the relationship cert_id)."""
        dms: list = []
        seen: set = set()
        caller = self._client_webids.get(websocket, "")

        def _add(tid, peer, name, local):
            if not tid or tid in seen:
                return
            seen.add(tid)
            dms.append({"cert_id": tid, "peer_webid": peer or "",
                        "display_name": name or None, "local": local})

        if self._store:
            if caller:
                for t in self._store.get_dm_threads(owner_webid=caller):
                    peer = t.get("peer_webid") or ""
                    _add(t["thread_id"], peer,
                         (self._store.get_display_name(peer) if peer else None) or t.get("display_name"),
                         True)
            seen_peers: set = set()
            for cert_dict in self._store.list_relationships(owner_webid=caller):
                cid = cert_dict.get("certificate_id") or cert_dict.get("id")
                peer = cert_dict.get("peer_did") or ""
                # Newest cert first; a re-added peer is listed once, as in get_relationships.
                if peer:
                    if peer in seen_peers:
                        continue
                    seen_peers.add(peer)
                if cid and self._store.count_messages_after(cid, 0) > 0:
                    _add(cid, peer, self._store.get_display_name(peer) if peer else None, False)
            if dms and caller:
                last_reads = self._store.get_all_last_reads(caller)
                for d in dms:
                    d["last_read_ts"] = last_reads.get(d["cert_id"], 0)
        for cid, (cert, _) in self.dm_clients.items():
            if hasattr(cert, "subject"):
                _add(cid, cert.subject, None, False)
        await websocket.send(json.dumps({"type": "dms", "dms": dms}))

    # MIME types accepted for file transfers
    _ALLOWED_FILE_MIMES = frozenset({
        "image/jpeg", "image/png", "image/gif", "image/webp",
        "audio/ogg", "audio/webm", "audio/mpeg", "audio/wav",
        "video/mp4", "video/webm",
        "application/pdf", "application/zip",
        "text/plain",
    })

    # Magic byte prefix → MIME (used to override/validate client-declared MIME)
    _MAGIC_BYTES: tuple = (
        (b"\xff\xd8\xff",    "image/jpeg"),
        (b"\x89PNG\r\n",     "image/png"),
        (b"GIF8",            "image/gif"),
        # NOTE: RIFF (WAV/WebP/AVI share the prefix) is disambiguated by
        # container kind in _handle_send_file, not listed here.
        (b"%PDF",            "application/pdf"),
        (b"PK\x03\x04",     "application/zip"),
        (b"ID3",             "audio/mpeg"),
        (b"\x1aE\xdf\xa3",  "video/webm"),
        (b"\x00\x00\x00",   "video/mp4"),   # ftyp box prefix
    )

    # Magic prefixes for executable/binary formats that are always blocked,
    # regardless of declared MIME type.
    _BLOCKED_MAGIC: tuple = (
        b"\x4d\x5a",        # MZ (Windows PE/DOS executables)
        b"\x7fELF",         # ELF (Linux executables / shared objects)
        b"\xce\xfa\xed\xfe",  # Mach-O 32-bit
        b"\xcf\xfa\xed\xfe",  # Mach-O 64-bit
        b"\xca\xfe\xba\xbe",  # Mach-O fat binary
        b"#!",              # shell scripts
        b"#!/",             # shebang
    )

    async def _handle_send_file(self, websocket, data: dict) -> None:
        cert_id = data.get("cert_id")
        room_id = data.get("room_id")
        filename = data.get("filename", "file")
        data_b64 = data.get("data_b64", "")
        # R60C: sender-marked media spoiler — validated to a strict bool and
        # echoed on the file object so receivers blur until revealed.
        _spoiler = data.get("spoiler") is True
        from ._gateway_files import media_dims as _media_dims
        _dims = _media_dims(data)
        mime_type = data.get("mime_type", "application/octet-stream")
        import base64 as _b64
        import posixpath as _posix

        # E2E-sealed DM file: data_b64 is AES-GCM ciphertext and the key, name,
        # type, size and dimensions are inside the sealed ratchet header, which
        # only the peer can open. The content checks below cannot apply to
        # ciphertext (the receiving client applies them after decryption), so
        # the declared name and type are replaced and only the size and
        # executable-signature checks remain. Rooms are not E2E.
        from .command_validation import sealed_fields as _sealed_fields
        _sealed = _sealed_fields(data, max_content=4096)
        if _sealed is None:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_e2e_fields"}))
            return
        if _sealed and not cert_id:
            await websocket.send(json.dumps({"type": "error", "message": "e2e_dm_only"}))
            return
        if _sealed:
            filename, mime_type, _spoiler, _dims = "file", "application/octet-stream", False, {}

        # Filename normalization: strip directory traversal, control chars
        filename = _posix.basename(str(filename).replace("\\", "/"))
        filename = "".join(c for c in filename if c.isprintable() and c not in '/<>:"|?*')[:128] or "file"

        # Pre-decode size guard: reject before attempting expensive decode
        import binascii as _binascii
        from ._gateway_files import INLINE_DM_FILE_BYTES, ROOM_FILE_BYTES
        _max_bytes = INLINE_DM_FILE_BYTES if cert_id else ROOM_FILE_BYTES
        _max_b64_len = ((_max_bytes + 2) // 3) * 4
        _too_large = json.dumps({"type": "error", "message": f"File too large (max {_max_bytes // 1024} KB)"})
        if len(data_b64) > _max_b64_len:
            await websocket.send(_too_large)
            return
        try:
            file_bytes = _b64.b64decode(data_b64, validate=True)
        except _binascii.Error:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_file_encoding"}))
            return

        # Reject zero-byte files
        if len(file_bytes) == 0:
            await websocket.send(json.dumps({"type": "error", "message": "invalid_file_encoding"}))
            return

        # Normalize MIME: lowercase and strip parameters (e.g. "text/plain; charset=utf-8" → "text/plain")
        mime_type = mime_type.lower().split(";")[0].strip()

        # Blocked magic patterns — immediately rejected regardless of declared MIME
        for blocked_magic in self._BLOCKED_MAGIC:
            if file_bytes[:len(blocked_magic)] == blocked_magic:
                await websocket.send(json.dumps({
                    "type": "error",
                    "message": "file_type_not_allowed: executable/script",
                }))
                return

        # Magic-byte sniffing to derive effective MIME (overrides declared MIME)
        sniffed_mime = None
        if _sealed:
            pass
        elif file_bytes[:4] == b"RIFF":
            # RIFF is a container shared by several formats — the kind lives at
            # bytes 8..12. A bare RIFF→audio/wav mapping mislabeled every WebP
            # upload as audio (R59B found this: downscaled room images came
            # back as audio players). Unknown RIFF kinds (e.g. AVI) fall back
            # to the declared MIME and still face the allowlist below.
            _riff_kind = file_bytes[8:12]
            if _riff_kind == b"WAVE":
                sniffed_mime = "audio/wav"
            elif _riff_kind == b"WEBP":
                sniffed_mime = "image/webp"
        else:
            for magic, smime in self._MAGIC_BYTES:
                if file_bytes[:len(magic)] == magic:
                    sniffed_mime = smime
                    break
        effective_mime = sniffed_mime or mime_type

        # Reject text/* MIME with >20% NUL bytes (binary disguised as text).
        # Only applied when the effective MIME (after sniffing) is still text/*.
        if _sealed:
            pass
        elif effective_mime.startswith("text/"):
            _nul_count = file_bytes.count(b"\x00")
            if _nul_count / len(file_bytes) > 0.20:
                await websocket.send(json.dumps({"type": "error", "message": "file_type_not_allowed: binary content in text file"}))
                return
        if not _sealed and effective_mime not in self._ALLOWED_FILE_MIMES:
            await websocket.send(json.dumps({
                "type": "error",
                "message": f"file_type_not_allowed: {effective_mime}",
            }))
            return
        mime_type = effective_mime

        if len(file_bytes) > _max_bytes:
            await websocket.send(_too_large)
        elif "native_media_v" in data:
            if type(data["native_media_v"]) is not int or data["native_media_v"] != 1:
                await websocket.send(json.dumps({"type": "error", "message": "native_media_unsupported_version"}))
                return
            await self._handle_native_inline(websocket, data, _sealed, file_bytes)
        elif cert_id and cert_id in self.dm_clients:
            import tempfile, os as _os
            from .files import send_file as _send_file_pod
            cert, client = self.dm_clients[cert_id]
            with tempfile.NamedTemporaryFile(delete=False, suffix=_os.path.splitext(filename)[1]) as tmp:
                tmp.write(file_bytes)
                tmp_path = tmp.name
            try:
                _send_file_pod(cert, client, tmp_path, mime_type)
                logger.info("Sent a file to a pod DM (%d bytes)", len(file_bytes))
            except Exception as exc:
                logger.warning("Pod DM file send failed: %s", type(exc).__name__)
                await websocket.send(json.dumps({"type": "error", "message": f"File send failed: {exc}"}))
            finally:
                _os.unlink(tmp_path)
        elif cert_id and cert_id not in self.dm_clients:
            # Local DM file relay
            import uuid as _uuid_f
            message_id = "file-" + _uuid_f.uuid4().hex[:12]
            ts = datetime.now(timezone.utc).isoformat()
            sender_webid = self._client_webids.get(websocket, "unknown")
            sender_name = self._name_for(websocket, sender_webid)
            # Sealed: the event content is the sealed ciphertext and the stored
            # summary carries no file name.
            _summary = "📎" if _sealed else f"📎 {filename}"
            event = {
                "type": "message", "source": "local_dm",
                "thread_id": cert_id, "from_webid": sender_webid,
                "from_display_name": sender_name,
                "content": _summary, "timestamp": ts,
                "message_id": message_id, "local": True,
                "file": {"filename": filename, "mime_type": mime_type,
                         "size": len(file_bytes), "data_b64": data_b64,
                         "spoiler": _spoiler, **_dims},
                **_sealed,
            }
            if self._store:
                self._store.save_message(message_id, cert_id, "local_dm",
                                         sender_webid, sender_name, _summary, ts,
                                         seq_num=seq_int(data.get("seq_num") or 0),
                                         prev_hash=str(data.get("prev_hash") or ""))
            # Echo to all sender tabs
            own_echo_file = json.dumps({**event, "own": True})
            for _ws in self._sockets_for(sender_webid) or [websocket]:
                try:
                    await _ws.send(own_echo_file)
                except Exception:
                    pass
            # Relay to peer (all tabs; cross-gateway fallback if offline)
            peer_webid = ""
            if self._store:
                threads = [t for t in self._store.get_dm_threads(owner_webid=sender_webid)
                           if t["thread_id"] == cert_id]
                if threads:
                    peer_webid = threads[0]["peer_webid"]
            if peer_webid:
                peer_sockets = self._sockets_for(peer_webid)
                if peer_sockets:
                    # F5: same relationship + block gate as _handle_local_dm and
                    # the chunked file path — a blocked or unrelated user must not
                    # receive a local file. Auth-gated (loopback dev is unaffected);
                    # the sender still got their own echo above, no block-reveal.
                    if not self._file_delivery_allowed(peer_webid, sender_webid):
                        return
                    file_payload = json.dumps(event)
                    for ws in peer_sockets:
                        try:
                            await ws.send(file_payload)
                        except Exception:
                            pass
                else:
                    peer_gw = self._resolve_peer_gateway(peer_webid)
                    if peer_gw:
                        try:
                            from .relay import sign_relay_message, post_relay
                            from .didkey import pub_key_to_did
                            import secrets as _sec
                            gw_did = pub_key_to_did(self.agent.identity_pub_bytes)
                            summary = _sealed["content"] if _sealed else f"📎 {filename}"
                            relay_nonce = _sec.token_hex(8)
                            sig = sign_relay_message(
                                self.agent.identity_key,
                                gw_did, peer_webid, message_id, summary, ts, relay_nonce,
                            )
                            relay_payload = {
                                # from_webid MUST be the gateway did (federation
                                # identity) — it's what the signature was computed
                                # over (gw_did) and how the peer keys the
                                # relationship. Using the browser session did here
                                # made the signature fail to verify and the peer's
                                # get_relationship_by_did miss. (Same identity model
                                # as the DM/reaction/edit relays.)
                                "from_webid": gw_did,
                                "to_webid": peer_webid,
                                "message_id": message_id,
                                "content": summary,
                                "timestamp": ts,
                                "relay_nonce": relay_nonce,
                                "display_name": sender_name,
                                "signature": sig,
                                "file": {"filename": filename, "mime_type": mime_type,
                                         "size": len(file_bytes), "data_b64": data_b64,
                                         "spoiler": _spoiler, **_dims},
                                **{k: v for k, v in _sealed.items() if k != "content"},
                            }
                            http_base = peer_gw.replace("wss://", "https://").replace("ws://", "http://")
                            delivered = await post_relay(http_base.rstrip("/") + "/relay", relay_payload)
                            if not delivered and self._store:
                                self._store.enqueue_relay(message_id, peer_webid, http_base,
                                                          {**relay_payload, "_q_sender": sender_webid})
                                await websocket.send(json.dumps({
                                    "type": "relay_pending",
                                    "message_id": message_id,
                                    "message": "Peer gateway unreachable — file queued for retry.",
                                }))
                        except Exception as exc:
                            logger.warning(f"File cross-gateway relay failed: {exc}")
        elif room_id and room_id in self._local_rooms:
            if websocket not in self._local_rooms[room_id]["members"]:
                await websocket.send(json.dumps({"type": "error", "message": "Not a member of this room"}))
                return
            import uuid as _uuid_f
            message_id = "file-" + _uuid_f.uuid4().hex[:12]
            ts = datetime.now(timezone.utc).isoformat()
            sender_webid = self._client_webids.get(websocket, "unknown")
            sender_name = self._name_for(websocket, sender_webid)
            event = {
                "type": "message", "source": "room",
                "thread_id": room_id, "from_webid": sender_webid,
                "from_display_name": sender_name,
                "content": f"📎 {filename}", "timestamp": ts,
                "message_id": message_id, "local": True,
                "file": {"filename": filename, "mime_type": mime_type,
                         "size": len(file_bytes), "data_b64": data_b64,
                         "spoiler": _spoiler, **_dims},
            }
            if self._store:
                self._store.save_message(message_id, room_id, "room", sender_webid, sender_name, f"📎 {filename}", ts)
                # Keep the bytes with the message so history, reloads and later
                # joiners get the file, not just its name (fetched via get_files).
                self._store.save_message_file(
                    message_id, room_id, filename, mime_type, file_bytes,
                    width=_dims.get("width"), height=_dims.get("height"),
                    spoiler=_spoiler is True,
                )
            room = self._local_rooms[room_id]
            for ws in list(room["members"]):
                try:
                    await ws.send(json.dumps({**event, "own": ws == websocket}))
                except Exception:
                    pass
        elif room_id and room_id in self.room_memberships:
            await websocket.send(json.dumps({
                "type": "error",
                "message": "File sharing in federated pod rooms is not yet supported."
            }))

    async def _handle_link_pod(self, websocket, data: dict) -> None:
        # Associate a Solid Pod WebID with this client's DID.
        # Pod operations (CSS auth, resource sync) use the pod webid;
        # identity/presence/rooms use the DID.
        pod_webid = data.get("webid", "")
        client_did = self._client_webids.get(websocket)
        if pod_webid and client_did:
            self._did_pod_webids[client_did] = pod_webid
            await websocket.send(json.dumps({"type": "pod_linked", "pod_webid": pod_webid, "did": client_did}))

    async def _handle_local_dm(self, websocket, data: dict) -> bool | None:
        # Direct WS relay for local testing — no pod required.
        # Both sender and target must have called "register" first.
        sender_webid = self._client_webids.get(websocket, "unknown")
        if sender_webid == "unknown":
            await websocket.send(json.dumps({"type": "error", "message": "Not registered"}))
            return
        target_webid = data.get("target_webid", "")
        # R12.2.1: reject if target is revoked
        if target_webid and target_webid in getattr(self, "_revoked_dids", set()):
            await websocket.send(json.dumps({
                "type": "error",
                "message": "contact_revoked",
                "detail": "This contact has been revoked. You can no longer send messages.",
            }))
            return
        # The sender blocked this person: nothing goes out. send_dm checks this
        # only for pod contacts, and relayed (cross-gateway) DMs land here.
        if target_webid and self._is_blocked_for(sender_webid, target_webid):
            await websocket.send(json.dumps({"type": "error", "message": "Recipient is blocked"}))
            return
        content = data.get("content", "")
        if not content or not str(content).strip():
            await websocket.send(json.dumps({"type": "error", "code": "E_SCHEMA", "message": "empty_content"}))
            return
        if len(str(content).encode("utf-8")) > 16_384:
            await websocket.send(json.dumps({"type": "error", "code": "E_SCHEMA", "message": "content_too_large"}))
            return
        if data.get("content_type") == "attachment":
            from .attachment_crypto import validate_attachment_envelope
            _env_valid, _env_reason = validate_attachment_envelope(data.get("attachment_descriptor") or {})
            if not _env_valid:
                await websocket.send(json.dumps({
                    "type": "error",
                    "code": "invalid_attachment_envelope",
                    "message": _env_reason,
                }))
                return
        # Relay-mode sealed-sender enforcement (Round 22)
        if self._store and target_webid:
            from .transport_policy import requires_sealed_sender
            if requires_sealed_sender(self._store, target_webid):
                if data.get("e2e_v") != 3:
                    await websocket.send(json.dumps({
                        "type": "error",
                        "code": "relay_requires_sealed_sender",
                        "message": "Relay path is active — message must use sealed sender (e2e_v=3).",
                    }))
                    return
        thread_id = data.get("thread_id") or target_webid
        # The client picks the thread id from the peer alone, so a second account
        # here DMing the same peer names the first account's thread. Store each
        # account's conversation under an id that belongs to this pair.
        client_thread_id = thread_id
        if self._store and target_webid and sender_webid:
            _reserved = thread_id in self._local_rooms or bool(self._store.get_room_members(thread_id))
            thread_id = self._store.resolve_local_dm_thread(
                sender_webid, target_webid, thread_id, reserved=_reserved)
            if not thread_id:
                await websocket.send(json.dumps({
                    "type": "error", "code": "E_SCHEMA", "message": "thread_conflict",
                }))
                return
        import uuid as _uuid_local
        # message_id is client-supplied and is embedded verbatim in the pod
        # write-through path (local_dms/<thread_key>/<message_id>.json). Reject a
        # traversal id rather than coercing it, so a crafted value can't escape
        # the container and overwrite an arbitrary resource on the operator's pod.
        _client_mid = data.get("message_id")
        if _client_mid:
            if not _is_safe_pod_id(_client_mid):
                await websocket.send(json.dumps({
                    "type": "error", "code": "E_SCHEMA", "message": "invalid_message_id",
                }))
                return
            message_id = _client_mid
        else:
            message_id = "local-" + _uuid_local.uuid4().hex[:12]
        sender_name = self._name_for(websocket, sender_webid)
        ts = datetime.now(timezone.utc).isoformat()

        # Reject non-incrementing seq_num when provided (backward compatible)
        _provided_seq = data.get("seq_num")
        if _provided_seq is not None:
            _seq_int = int(_provided_seq)
            if _seq_int > 0 and self._store:
                _max_seq = self._store.get_max_seq_num(thread_id)
                if _seq_int <= _max_seq:
                    await websocket.send(json.dumps({
                        "type": "error", "message": "invalid_sequence",
                    }))
                    return

        event = {
            "type": "message",
            "source": "local_dm",
            "thread_id": thread_id,
            "from_webid": sender_webid,
            "from_display_name": sender_name,
            "content": content,
            "timestamp": ts,
            "message_id": message_id,
            "reply_to_id": data.get("reply_to_id"),
            "local": True,
        }
        # E2E v2: X3DH session-encrypted DM
        if data.get("e2e_v") == 2 and self._store:
            _session_id = data.get("session_id")
            if _session_id and data.get("ciphertext_b64"):
                # Client already encrypted — relay as-is, annotate event
                event["e2e_v"] = 2
                event["session_id"] = _session_id
                for _ek in ("ciphertext_b64", "nonce_b64", "msg_num", "header"):
                    if _ek in data:
                        event[_ek] = data[_ek]
            else:
                # No active session — send peer's prekey bundle to client
                _bundle = self._store.get_prekey_bundle(target_webid) if target_webid else None
                await websocket.send(json.dumps({
                    "type": "dm_session_init_required",
                    "peer_webid": target_webid,
                    "prekey_bundle": _bundle,
                }))
                return
        else:
            # Forward legacy E2E fields if present (additive — no migration needed)
            for _k in ("e2e", "nonce", "msg_num", "key_header", "ratchet_pub", "pn", "x25519_pub",
                       "kem", "pq_pub", "pq_ct", "pq_ref"):
                if _k in data:
                    event[_k] = data[_k]

        # Persist to store
        if self._store:
            self._store.save_message(
                message_id, thread_id, "dm",
                sender_webid, sender_name, content, ts,
                reply_to_id=data.get("reply_to_id"),
                seq_num=seq_int(data.get("seq_num") or 0),
                prev_hash=str(data.get("prev_hash") or ""),
                e2e=bool(data.get("e2e")),
            )
            target_dn = self._store.get_display_name(target_webid) if target_webid else None
            self._store.save_dm_thread(thread_id, target_webid, target_dn, owner_webid=sender_webid)
            self._store.set_last_read(sender_webid, thread_id)
            # R13.14: track both parties as known contacts
            if sender_webid and sender_name:
                self._store.upsert_contact(sender_webid, sender_name, source="dm")
            if target_webid:
                _tdn = target_dn or (target_webid[-8:] if target_webid else "")
                if _tdn:
                    self._store.upsert_contact(target_webid, _tdn, source="dm")
            # R13.4: metrics
            self._metrics["messages_total"] += 1

        # Write-through for gateway-relayed (non-federated) DMs
        asyncio.create_task(self._sync_local_dm_to_pod(thread_id, event))

        # Write-through to pod if a relationship cert exists for this peer. The outbound
        # target -> relationship -> pod client reduction (and the dm_clients cert_id/webid
        # key asymmetry) lives in _dm_client_for_target.
        # Skipped for a ratchet-encrypted DM: that write re-composes the body
        # without the ratchet header, so the copy could never be decrypted and a
        # pod restore would import it as a duplicate. The full event (header
        # included) is already written by _sync_local_dm_to_pod above.
        _resolved = None if event.get("e2e") else self._dm_client_for_target(target_webid)
        if _resolved:
            cert_dict, _cert_id, client_entry = _resolved
            _, pod_client = client_entry
            asyncio.create_task(
                self._sync_message_to_pod(
                    pod_client, cert_dict, content, message_id, sender_webid
                )
            )

        # Echo to sender with own=True (all sender's tabs)
        # client_thread_id tells the sender's client its thread moved to thread_id.
        own_echo = json.dumps({**event, "own": True, **(
            {"client_thread_id": client_thread_id} if thread_id != client_thread_id else {})})
        try:
            await websocket.send(own_echo)
        except Exception:
            pass
        for _ws in self._sockets_for(sender_webid):
            if _ws is not websocket:
                try:
                    await _ws.send(own_echo)
                except Exception:
                    pass

        # Store target's gateway URL if provided by browser (persist to SQLite)
        target_gateway_url = data.get("target_gateway_url", "")
        if target_gateway_url and target_webid:
            self._record_peer_gateway(target_webid, target_gateway_url)

        # Blocked sender: the sender still gets their own echo above (block is silent
        # from their side), but the target receives nothing — no live delivery, no
        # offline push/relay below. Scoped to the recipient owner (R90 B).
        if self._is_blocked_for(target_webid, sender_webid):
            return True

        target_sockets = self._sockets_for(target_webid)
        if target_sockets:
            payload = json.dumps(event)
            for ws in target_sockets:
                try:
                    await ws.send(payload)
                except Exception as exc:
                    logger.warning(f"local_dm relay failed: {exc}")
        else:
            # Attempt WebPush for offline recipients — unless they muted this peer.
            if self._store and target_webid and self._store.is_thread_muted(target_webid, sender_webid):
                _subs = None
            elif self._store and target_webid:
                _subs = self._store.get_push_subscriptions(target_webid)
                if _subs:
                    _vpk = getattr(self, "_vapid_private_pem", None)
                    _vsub = getattr(self, "_vapid_subject", None)
                    if _vpk and _vsub:
                        _sender_name = self._name_for(websocket, sender_webid)
                        await self._push_offline_fanout(
                            _subs,
                            {
                                "type": "message",
                                "thread_id": thread_id,
                                "display_name": _sender_name,
                            },
                            _vpk, _vsub,
                        )
            # Try cross-gateway relay
            peer_gw = self._resolve_peer_gateway(target_webid)
            if peer_gw:
                try:
                    from .relay import sign_relay_message, post_relay
                    from .didkey import pub_key_to_did
                    import secrets as _sec
                    gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
                    relay_nonce = _sec.token_hex(8)
                    sig = sign_relay_message(
                        self.agent.identity_key,
                        gateway_did, target_webid,
                        message_id, content, ts, relay_nonce,
                    )
                    my_http_url = self._gateway_http_url()
                    inner_payload = {
                        "from_webid": gateway_did,
                        "from_display_name": sender_name,
                        "to_webid": target_webid,
                        "message_id": message_id,
                        "content": content,
                        "timestamp": ts,
                        "relay_nonce": relay_nonce,
                        "display_name": sender_name,
                        "signature": sig,
                        "origin_gateway_url": my_http_url,
                    }
                    for _k in ("e2e", "nonce", "msg_num", "key_header",
                               "ratchet_pub", "pn", "x25519_pub", "kem", "pq_pub", "pq_ct", "pq_ref"):
                        if _k in data:
                            inner_payload[_k] = data[_k]
                    # An older peer gateway rejects unknown relay fields. The key
                    # advertisement is optional, so it waits until the peer is
                    # known to forward it; pq_ct/kem only follow a peer's own key.
                    if "pq_pub" in inner_payload and not self._peer_pq_fields(target_webid):
                        del inner_payload["pq_pub"]
                    from ._gateway_http import _relay_reply_to_id
                    _reply_to = _relay_reply_to_id(data)
                    if _reply_to:
                        inner_payload["reply_to_id"] = _reply_to
                    # Attempt sealed relay if peer's x25519 pub is known
                    # What gets queued if the peer is down: the unsealed signed
                    # payload (re-signed and re-sealed on each retry, see
                    # _prepare_queued_relay) and the local sender to notify.
                    _queued = {**inner_payload, "_q_sender": sender_webid}
                    _peer_x25519 = self._resolve_peer_x25519_pub(target_webid)
                    if _peer_x25519:
                        try:
                            from .sealed_relay import seal_relay_payload as _seal
                            _sealed = _seal(self._with_gateway_url_claim(inner_payload), _peer_x25519)
                            payload = {
                                "to_webid": target_webid,
                                "message_id": message_id,
                                "timestamp": ts,
                                "relay_nonce": relay_nonce,
                                "signature": sig,
                                "content": content,
                                "content_type": "sealed_dm",
                                "sealed_payload": _sealed,
                            }
                            _queued["_q_seal"] = True
                        except Exception as _se:
                            logger.debug("seal_relay_payload failed, sending plaintext: %s", _se)
                            payload = inner_payload
                    else:
                        payload = inner_payload
                    # Prefer gateway_http_url from discovery; fall back to ws→http heuristic
                    http_base = peer_gw.replace("wss://", "https://").replace("ws://", "http://")
                    relay_url = http_base.rstrip("/") + "/relay"
                    delivered = await post_relay(relay_url, payload)
                    if delivered:
                        logger.info(f"Relayed DM to {target_webid} via {peer_gw}")
                        self._note_peer_contact(target_webid, http_base)
                    else:
                        # Enqueue for retry; tell sender delivery is pending
                        if self._store:
                            self._store.enqueue_relay(message_id, target_webid, http_base, _queued)
                        await websocket.send(json.dumps({
                            "type": "relay_pending",
                            "message_id": message_id,
                            "message": "Peer gateway unreachable — message queued for retry.",
                        }))
                except Exception as exc:
                    logger.warning(f"Cross-gateway relay failed: {exc}")
                    await websocket.send(json.dumps({
                        "type": "error",
                        "message": f"Relay failed: {exc}",
                    }))
                    return
            else:
                await websocket.send(json.dumps({
                    "type": "info",
                    "message": f"Target {target_webid!r} not connected and no gateway URL known. "
                               "Share your Proxion address (DID@gateway-url) so peers can reach you.",
                }))

        return True

    async def _handle_upload_prekeys(self, websocket, data: dict) -> None:
        """Store caller's prekey bundle (signed prekey + one-time prekeys) in local DB."""
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid or not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return
        bundle = data.get("bundle", {})
        spk_id = bundle.get("signed_prekey_id")
        spk_pub = bundle.get("signed_prekey_pub_b64")
        spk_priv = bundle.get("signed_prekey_priv_b64", "")
        if spk_id and spk_pub:
            self._store.save_prekey(spk_id, owner_webid, spk_pub, spk_priv, one_time=False)
        # Cap one-time prekeys: each entry is a dm_prekeys row, and a single 4MB
        # frame can pack tens of thousands. Truncate the per-request batch, then
        # stop once the owner's unused pool would exceed the ceiling, so repeated
        # uploads can't grow the table without bound.
        one_time = bundle.get("one_time_prekeys", [])
        if not isinstance(one_time, list):
            one_time = []
        _remaining = MAX_UNUSED_ONE_TIME_PREKEYS - self._store.count_unused_one_time_prekeys(owner_webid)
        _inserted = 0
        for opk in one_time[:MAX_ONE_TIME_PREKEYS_PER_UPLOAD]:
            if _inserted >= _remaining:
                break
            if not isinstance(opk, dict):
                continue
            opk_id = opk.get("id")
            opk_pub = opk.get("pub_b64")
            opk_priv = opk.get("priv_b64", "")
            if opk_id and opk_pub:
                self._store.save_prekey(opk_id, owner_webid, opk_pub, opk_priv, one_time=True)
                _inserted += 1
        await websocket.send(json.dumps({"type": "prekeys_uploaded", "owner_webid": owner_webid}))

    async def _handle_get_prekey_bundle(self, websocket, data: dict) -> None:
        """Return the public prekey bundle for a peer (one-time prekey is claimed and consumed)."""
        if not self._store:
            await websocket.send(json.dumps({"type": "error", "message": "no_store"}))
            return
        peer_webid = data.get("peer_webid", "")
        bundle = self._store.get_prekey_bundle(peer_webid) if peer_webid else None
        await websocket.send(json.dumps({
            "type": "prekey_bundle",
            "peer_webid": peer_webid,
            "bundle": bundle,
        }))

    async def _handle_session_unknown(self, websocket, data: dict) -> None:
        """Client received a DM with an unknown session_id (e.g. after app reinstall).

        Relay a reset request to the original peer so they can re-initiate X3DH.
        If the peer is offline, store a pending reset flag and deliver on next connect.
        """
        requester_webid = self._client_webids.get(websocket, "unknown")
        if requester_webid == "unknown":
            await websocket.send(json.dumps({"type": "error", "message": "Not registered"}))
            return
        session_id = data.get("session_id", "")
        if not session_id:
            await websocket.send(json.dumps({"type": "error", "message": "session_id required"}))
            return

        # Look up the original peer from the session record
        peer_webid = ""
        if self._store:
            sess = self._store.get_dm_session_by_id(session_id)
            if sess:
                # requester is the owner (the one who lost their session state)
                peer_webid = sess.get("peer_webid") or sess.get("owner_webid", "")
                # If the requester IS the owner, the peer is peer_webid; otherwise swap.
                if sess.get("owner_webid") == requester_webid:
                    peer_webid = sess.get("peer_webid", "")
                else:
                    peer_webid = sess.get("owner_webid", "")

        reset_event = json.dumps({
            "type": "session_reset_requested",
            "from_webid": requester_webid,
            "session_id": session_id,
        })

        peer_sockets = self._sockets_for(peer_webid) if peer_webid else []
        if peer_sockets:
            for ws in peer_sockets:
                try:
                    await ws.send(reset_event)
                except Exception:
                    pass
            await websocket.send(json.dumps({
                "type": "session_reset_pending",
                "session_id": session_id,
                "peer_webid": peer_webid,
            }))
        else:
            # Peer offline — store pending reset; deliver on next peer connect
            if not hasattr(self, "_pending_session_resets"):
                self._pending_session_resets = {}
            self._pending_session_resets.setdefault(peer_webid, []).append({
                "session_id": session_id,
                "requester_webid": requester_webid,
                "event": reset_event,
            })
            await websocket.send(json.dumps({
                "type": "session_reset_deferred",
                "session_id": session_id,
                "message": "Peer offline — reset request will be delivered on reconnect.",
            }))

    async def _handle_session_ready(self, websocket, data: dict) -> None:
        """Client confirms a new session is ready; clean up the stale old session."""
        owner_webid = self._client_webids.get(websocket, "unknown")
        old_session_id = data.get("old_session_id", "")
        if old_session_id and self._store:
            self._store.delete_dm_session(old_session_id)
        await websocket.send(json.dumps({
            "type": "session_ready_ack",
            "old_session_id": old_session_id,
        }))

    async def _handle_sealed_dm(self, websocket, data: dict) -> None:
        """Relay a sealed-sender (e2e_v=3) DM. Gateway sees only recipient WebID."""
        sender_webid = self._client_webids.get(websocket, "unknown")
        if sender_webid == "unknown":
            await websocket.send(json.dumps({"type": "error", "message": "Not registered"}))
            return
        target_webid = data.get("target_webid", "")
        sealed_b64 = data.get("sealed_b64", "")
        if not target_webid or not sealed_b64:
            await websocket.send(json.dumps({"type": "error", "message": "missing_fields"}))
            return
        if target_webid and target_webid in getattr(self, "_revoked_dids", set()):
            await websocket.send(json.dumps({"type": "error", "message": "contact_revoked"}))
            return

        # A blocked sender must not be able to push sealed envelopes to a victim who
        # blocked them: every other DM path (send_dm, local_dm, fanout, relay-receive)
        # enforces the block on delivery, but sealed_dm did not, leaving an
        # unsolicited-message channel the block system is meant to close. Silently
        # ack-and-drop (don't reveal the block), scoped to the recipient's own list.
        if self._is_blocked_for(target_webid, sender_webid):
            await websocket.send(json.dumps({"type": "sealed_dm_sent", "target_webid": target_webid}))
            return

        event = {
            "type": "sealed_message",
            "e2e_v": 3,
            "sealed_b64": sealed_b64,
        }

        # Echo a minimal ack to sender
        await websocket.send(json.dumps({"type": "sealed_dm_sent", "target_webid": target_webid}))

        # Deliver to recipient sockets
        target_sockets = self._sockets_for(target_webid)
        if target_sockets:
            payload = json.dumps(event)
            for ws in target_sockets:
                try:
                    await ws.send(payload)
                except Exception as exc:
                    logger.warning("sealed_dm relay failed: %s", exc)
        else:
            # Attempt WebPush if recipient is offline and we have subscriptions
            if self._store:
                subs = self._store.get_push_subscriptions(target_webid)
                if subs:
                    _vapid_priv = getattr(self, "_vapid_private_pem", None)
                    _vapid_sub = getattr(self, "_vapid_subject", None)
                    if _vapid_priv and _vapid_sub:
                        await self._push_offline_fanout(
                            subs, {"type": "sealed_message"},
                            _vapid_priv, _vapid_sub,
                        )

    async def _handle_send_dm_fanout(self, websocket, data: dict) -> None:
        """Deliver per-device encrypted DM envelopes in one logical send.

        Expects:
            message_id: str
            from_webid:  str
            fanout: list[{to_webid, to_device_id, payload}]
        """
        message_id = data.get("message_id", "")
        # Sender identity comes from the authenticated session ONLY — a
        # client-supplied from_webid would let anyone impersonate any account
        # in fanout DMs (receivers trust it for threading + ratchet identity).
        from_webid = self._client_webids.get(websocket, "")
        fanout = data.get("fanout", [])
        if not from_webid:
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return
        if not message_id or not fanout:
            await websocket.send(json.dumps({"type": "error", "message": "message_id and fanout required"}))
            return
        # Cap the envelope count: one command fans to every socket of each target
        # account, so an unbounded list is an amplification lever.
        if not isinstance(fanout, list) or len(fanout) > 16:
            await websocket.send(json.dumps({"type": "error", "message": "fanout too large"}))
            return

        if any(isinstance(entry, dict) and isinstance(entry.get('payload'), dict) and ('native_ref_v' in entry['payload'] or 'native_action_v' in entry['payload']) for entry in fanout):
            return  # Typed references require the explicitly versioned ingress.
        delivered = []
        _pushed_accounts: set = set()  # one push per account per logical message
        for entry in fanout:
            to_webid = entry.get("to_webid", "")
            to_device_id = entry.get("to_device_id", "")
            if not to_webid or not to_device_id:
                continue
            # Blocked sender: drop every envelope for this recipient — no live
            # delivery, no queue, no offline push. Mirrors the single-DM path
            # (_gateway_dm.py local_dm) and the relay-receive twin below, scoped
            # per recipient owner so other targets in the fanout are unaffected.
            if self._is_blocked_for(to_webid, from_webid):
                continue
            if self._store:
                self._store.record_dm_delivery(message_id, to_webid, to_device_id)
            # Deliver to the addressed DEVICE's sockets (per-account delivery hid
            # offline devices: an online sibling made the list non-empty and the
            # offline device's envelope was silently lost).
            dev_sockets = self._device_sockets(to_webid, to_device_id)
            event = json.dumps({
                "type": "dm_fanout",
                "message_id": message_id,
                "from_webid": from_webid,
                "to_device_id": to_device_id,
                "payload": entry.get("payload"),
            })
            committed = await self._deliver_commit_fanout(dev_sockets, message_id, from_webid, to_device_id, entry.get("payload"))
            accepted = committed is True
            for ws in dev_sockets if committed is None else []:
                try:
                    await ws.send(event)
                    accepted = True
                    if self._store:
                        self._store.mark_dm_delivered(message_id, to_webid, to_device_id)
                except Exception as exc:
                    logger.warning("dm_fanout relay failed to %s/%s: %s", to_webid, to_device_id, exc)
            # A stale socket is offline too. Acknowledge only delivery or
            # acceptance into a retry queue, never a failed send alone.
            if not accepted and committed is None:
                account_sockets = self._sockets_for(to_webid) or []
                if not account_sockets and self._resolve_peer_gateway(to_webid):
                    accepted = await self._relay_dm_fanout_entry(message_id, to_webid, to_device_id,
                                                                 entry.get("payload"))
                else:
                    accepted = self._queue_fanout_envelope(message_id, from_webid, to_webid,
                                                           to_device_id, entry.get("payload"))
                    if accepted and not account_sockets and to_webid not in _pushed_accounts:
                        _pushed_accounts.add(to_webid)
                        await self._push_offline_dm(to_webid, from_webid,
                                                    self._name_for(websocket, from_webid))
            if accepted:
                delivered.append({"to_webid": to_webid, "to_device_id": to_device_id})

        await websocket.send(json.dumps({
            "type": "send_dm_fanout_ack",
            "message_id": message_id,
            "delivered": delivered,
        }))

    def _fanout_commit_capable(self, websocket) -> bool:
        return (self._session_meta.get(websocket) or {}).get("dm_commit_v") == 1

    @staticmethod
    def _fanout_commit_event(row: dict, device: str) -> dict:
        return {"type": "dm_fanout", "message_id": row["message_id"],
                "from_webid": row["from_webid"], "to_device_id": device,
                "payload": row["payload"],
                "receive_commit": {"v": 1, "queue_id": row["queue_id"],
                                   "envelope_digest": row["envelope_digest"]}}

    async def _deliver_commit_fanout(self, sockets, message_id, sender, device, payload):
        """None means legacy; False means admission failed. Queue BEFORE write."""
        if isinstance(payload, dict) and ('native_ref_v' in payload or 'native_action_v' in payload):
            return False  # Never use the legacy fanout path for a typed reference.
        modern = [ws for ws in sockets if self._fanout_commit_capable(ws)]
        if not modern:
            return None
        owner = self._client_webids.get(modern[0], "")
        if not self._queue_fanout_envelope(message_id, sender, owner, device, payload):
            return False
        row = next((row for row in self._store.pending_device_fanout(owner, device)
                    if row["message_id"] == message_id and row["from_webid"] == sender), None)
        if not row:
            return self._store.device_fanout_committed(owner, device, sender, message_id, payload)
        wire = json.dumps(self._fanout_commit_event(row, device))
        for ws in sockets:
            try:
                await ws.send(wire)
            except Exception:
                pass  # durable admission, not socket write, is acceptance
        return True

    async def _handle_dm_receive_commit(self, websocket, data):
        owner = self._client_webids.get(websocket, "")
        device = self._session_device_did.get(websocket) or owner
        if not owner or not self._fanout_commit_capable(websocket) or not self._store:
            return
        if self._store.is_cert_revoked(f"device:{device}"):
            return
        if data.get("v") != 1:
            return
        sender, message = data.get("from_webid"), data.get("message_id")
        if not isinstance(sender, str) or not isinstance(message, str):
            return
        row = next((row for row in self._store.pending_device_fanout(owner, device)
                    if row['queue_id'] == data.get('queue_id') and row['from_webid'] == sender and row['message_id'] == message), None)
        if row and 'native_ref_v' in row['payload']:
            if (not self._native_ref_deliverable(websocket, row['payload'])
                    or type(data.get('native_ref_v')) is not int or data['native_ref_v'] != 1
                    or 'native_action_v' in row['payload'] and (type(data.get('native_action_v')) is not int or data['native_action_v'] != 1)
                    or not self._native_ref_device(owner, device, row['payload']['recipient_pub'])):
                return
        if self._store.acknowledge_device_fanout(owner, device, data.get("queue_id"),
                                                sender, message, data.get("envelope_digest")):
            self._store.mark_dm_delivered(message, owner, device)
            receive_id = data.get("receive_id")
            if isinstance(receive_id, str) and _re.fullmatch(r"[a-f0-9]{64}", receive_id):
                await websocket.send(json.dumps({"type": "dm_receive_committed", "v": 1,
                    "receive_id": receive_id, "queue_id": data["queue_id"],
                    "from_webid": sender, "message_id": message,
                    "envelope_digest": data["envelope_digest"],
                    **({'native_ref_v': 1} if type(data.get('native_ref_v')) is int and data['native_ref_v'] == 1 and self._native_ref_capable(websocket) else {}),
                    **({'native_action_v': 1} if type(data.get('native_action_v')) is int and data['native_action_v'] == 1 and self._native_action_capable(websocket) else {})}))

    async def _handle_dm_receive_recover(self, websocket, data):
        import time
        meta = self._session_meta.get(websocket) or {}
        owner = self._client_webids.get(websocket, "")
        device = self._session_device_did.get(websocket) or owner
        if not owner or not self._fanout_commit_capable(websocket) or not self._store:
            return
        now = time.monotonic()
        if now - meta.get("dm_commit_replay_at", 0) < 4:
            return
        meta["dm_commit_replay_at"] = now
        if self._store.is_cert_revoked(f"device:{device}"):
            return
        for row in self._store.pending_device_fanout(owner, device):
            if self._client_webids.get(websocket) != owner:
                break
            if self._is_blocked_for(owner, row["from_webid"]):
                continue
            if 'native_ref_v' in row['payload'] and not self._native_ref_deliverable(websocket, row['payload']):
                continue
            await websocket.send(json.dumps(self._fanout_commit_event(row, device)))

    def _device_sockets(self, to_webid: str, to_device_id: str) -> list:
        """The specific DEVICE's live sockets within an account's sessions.
        A fanout envelope is device-addressed; delivering per-account hid
        offline devices (any online sibling made target_sockets non-empty, so
        the offline device's envelope was neither queued nor pushed). The
        primary's device id is the account did itself (no _session_device_did)."""
        out = []
        for ws in self._sockets_for(to_webid) or []:
            dev = self._session_device_did.get(ws) or self._client_webids.get(ws, "")
            if dev == to_device_id:
                out.append(ws)
        return out

    def _queue_fanout_envelope(self, message_id: str, from_webid: str,
                               to_webid: str, to_device_id: str, payload) -> bool:
        """Acknowledge offline acceptance only after the ciphertext is committed."""
        if not self._store or str(self._store.db_path) == ":memory:":
            return False
        try:
            owner = to_webid
            if to_webid == self._own_gateway_did():
                # Peers address the gateway alias, but registrations drain under
                # the actual local account. Resolve from stored ownership, never
                # by broadcasting a durable queue to arbitrary connected clients.
                registered = self._store.get_device(to_device_id)
                owner = registered.get("owner_webid") if registered else None
                if not owner and to_device_id in getattr(self, "_owner_account_dids", ()):
                    owner = to_device_id
                if not owner:
                    owner = self._store.get_relationship_owner(self._canonical_block_id(from_webid))
                if not owner:
                    return False
            return self._store.enqueue_device_fanout(message_id, from_webid, owner, to_device_id, payload)
        except Exception as exc:
            logger.warning("durable fanout acceptance failed: %s", exc)
            return False

    def _spawn_push_fanout(self, subs, payload: dict, vpk: str, vsub: str) -> None:
        """Start a web-push fan-out without waiting for it.

        For callers that answer a peer (an HTTP relay) and must not hold the
        reply for a slow push service. The task is kept referenced until done.
        """
        if not subs:
            return
        task = asyncio.ensure_future(self._push_offline_fanout(subs, payload, vpk, vsub))
        _PUSH_TASKS.add(task)
        task.add_done_callback(_PUSH_TASKS.discard)

    async def _push_offline_fanout(self, subs, payload: dict, vpk: str, vsub: str) -> None:
        """Send a web-push fan-out to *subs* off the event loop.

        ``send_web_push`` does blocking network I/O and SSRF-validates each
        endpoint itself; running the whole loop in an executor (bounded by a
        timeout) keeps a slow or hanging push service from stalling the loop.
        Awaited, not fire-and-forget, so delivery ordering is preserved.
        """
        if not subs:
            return
        from .webpush import send_web_push, bind_push_recipient

        def _fanout():
            for s in subs:
                try:
                    send_web_push(
                        subscription={
                            "endpoint": s["endpoint"],
                            "keys": {"p256dh": s["p256dh_b64"], "auth": s["auth_b64"]},
                        },
                        payload=bind_push_recipient(payload, s.get("owner_webid", "")),
                        vapid_private_pem=vpk,
                        vapid_subject=vsub,
                        on_expired=lambda s=s: self._store.expire_push_subscription(s),
                    )
                except Exception:
                    pass

        try:
            loop = asyncio.get_event_loop()
            await asyncio.wait_for(
                loop.run_in_executor(None, _fanout),
                timeout=len(subs) * 12.0 + 5.0,
            )
        except Exception:
            pass

    async def _push_offline_dm(self, to_webid: str, from_webid: str, display_name: str = "") -> None:
        """Web-push an offline account about a DM, honoring server-side mutes.
        Mirrors the plain local_dm push block — the fanout path never pushed,
        so a phone with the app closed missed multi-device DMs entirely."""
        if not self._store or not to_webid:
            return
        # A blocked sender is never pushed, even if a caller reaches here without
        # gating first. Same helper/scope as the relay-receive twin.
        if from_webid and self._is_blocked_for(to_webid, from_webid):
            return
        if from_webid and self._store.is_thread_muted(to_webid, from_webid):
            return
        _subs = self._store.get_push_subscriptions(to_webid)
        _vpk = getattr(self, "_vapid_private_pem", None)
        _vsub = getattr(self, "_vapid_subject", None)
        if not (_subs and _vpk and _vsub):
            return
        await self._push_offline_fanout(
            _subs,
            {
                "type": "message",
                "thread_id": from_webid,
                "display_name": display_name or from_webid[:12],
            },
            _vpk, _vsub,
        )

    async def _relay_dm_fanout_entry(self, message_id: str, to_webid: str,
                                     to_device_id: str, payload) -> bool:
        """Relay one per-device E2E fanout envelope to a remote peer's gateway.

        The envelope content is already device-addressed ciphertext. Signed with
        the standard relay signature over a canonical JSON body, scope-bound to
        "dm-fanout" so it can't be replayed as an ordinary DM. The transport
        message_id is `{logical}:{device}` so per-device envelopes of one logical
        message don't collapse in the receiver's relay dedup; the logical id
        rides inside the signed content. Best-effort: failures are queued for
        the standard relay retry.
        """
        peer_gw = self._resolve_peer_gateway(to_webid)
        if not peer_gw or payload is None:
            return False
        try:
            from .relay import sign_relay_message, post_relay
            from .didkey import pub_key_to_did
            import secrets as _sec
            gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
            ts = datetime.now(timezone.utc).isoformat()
            relay_nonce = _sec.token_hex(8)
            transport_id = f"{message_id}:{to_device_id}"[:128]
            content = json.dumps(
                {"message_id": message_id, "to_device_id": to_device_id, "payload": payload},
                sort_keys=True, separators=(",", ":"),
            )
            sig = sign_relay_message(
                self.agent.identity_key, gateway_did, to_webid,
                transport_id, content, ts, relay_nonce, message_scope="dm-fanout",
            )
            relay_payload = {
                "content_type": "dm_fanout",
                "from_webid": gateway_did,
                "to_webid": to_webid,
                "message_id": transport_id,
                "content": content,
                "timestamp": ts,
                "relay_nonce": relay_nonce,
                "signature": sig,
                "message_scope": "dm-fanout",
                "origin_gateway_url": self._gateway_http_url(),
            }
            # Sealed sender (same model as the plain-DM relay): when the peer
            # gateway's seal key is known, wrap the whole signed envelope so
            # from_webid/signature aren't visible to HTTP intermediaries — only
            # the receiving gateway can unseal (it re-dispatches the inner
            # dm_fanout after unsealing). Fall back to the signed-plaintext
            # relay when the seal key is unknown.
            _queued = {**relay_payload}
            _peer_seal_pub = self._resolve_peer_x25519_pub(to_webid)
            if _peer_seal_pub:
                try:
                    from .sealed_relay import seal_relay_payload as _seal
                    _queued["_q_seal"] = True
                    relay_payload = {
                        "content_type": "sealed_dm",
                        "to_webid": to_webid,
                        "message_id": transport_id,
                        "timestamp": ts,
                        "relay_nonce": relay_nonce,
                        "sealed_payload": _seal(self._with_gateway_url_claim(relay_payload),
                                                _peer_seal_pub),
                    }
                except Exception as _se:
                    logger.debug("dm_fanout seal failed, relaying signed-plaintext: %s", _se)
            http_base = peer_gw.replace("wss://", "https://").replace("ws://", "http://")
            delivered = await post_relay(http_base.rstrip("/") + "/relay", relay_payload)
            if not delivered and self._store:
                self._store.enqueue_relay(transport_id, to_webid, http_base, _queued)
                return True
            if delivered:
                self._note_peer_contact(to_webid, http_base)
            return bool(delivered)
        except Exception as exc:
            logger.warning("dm_fanout cross-gateway relay failed: %s", exc)
            return False

    async def _handle_dm_fanout_relay(self, data: dict) -> tuple:
        """Inbound relayed per-device DM fanout envelope from a peer gateway.

        Verifies the scope-bound relay signature, dedups on the transport id,
        then emits the standard dm_fanout event to the target identity's local
        sockets (each device filters by to_device_id). The payload stays opaque
        E2E ciphertext end to end.
        """
        from .relay import verify_relay_message
        from_webid = data.get("from_webid", "")
        to_webid = data.get("to_webid", "")
        transport_id = data.get("message_id", "")
        content = data.get("content", "")
        timestamp = data.get("timestamp", "")
        relay_nonce = data.get("relay_nonce", "")
        signature = data.get("signature", "")
        if not all([from_webid, to_webid, transport_id, content, timestamp, signature]):
            return "400 Bad Request", '{"error":"missing fields"}'
        if len(content) > 65536:
            return "400 Bad Request", '{"error":"content_too_large"}'
        if not verify_relay_message(
            from_webid, to_webid, transport_id, content, timestamp, signature,
            relay_nonce, message_scope="dm-fanout",
            relay_ts=str(data.get("relay_ts") or ""),
        ):
            return "400 Bad Request", '{"error":"invalid signature"}'
        # Blocked sender: silently accept but don't deliver (no block-reveal),
        # matching the plain-DM relay path. Scoped to the recipient owner (R90 B).
        if self._is_blocked_for(to_webid, from_webid):
            return "200 OK", '{"status":"received"}'
        # Dedup per transport id (one per device-envelope).
        if self._store:
            from .relay import RELAY_ID_DEDUP_TTL_SECONDS as _ID_TTL
            import hashlib
            _key = f"{from_webid}:{transport_id}:" + hashlib.sha256(content.encode("utf-8")).hexdigest()
            if self._store.has_seen_relay_id(_key, ttl_seconds=_ID_TTL):
                return "200 OK", '{"status":"duplicate"}'
        try:
            inner = json.loads(content)
            message_id = str(inner.get("message_id") or "")
            to_device_id = str(inner.get("to_device_id") or "")
            payload = inner.get("payload")
        except Exception:
            return "400 Bad Request", '{"error":"invalid fanout content"}'
        if not message_id or not to_device_id or not isinstance(payload, dict):
            return "400 Bad Request", '{"error":"invalid fanout content"}'
        if 'native_ref_v' in payload or 'native_action_v' in payload:
            return "400 Bad Request", '{"error":"native_ref_requires_versioned_relay"}'
        # A contact that moved to a new gateway proves the new URL with its key.
        _origin = str(data.get("origin_gateway_url") or "")
        if _origin and self._store and self._store.get_peer_gateway_pin(from_webid):
            from .relay import verify_gateway_url_claim, _validate_relay_target
            if ((await async_validate_url(_validate_relay_target, _origin))
                    and verify_gateway_url_claim(from_webid, _origin, data)):
                self._record_peer_gateway(from_webid, _origin, proven=True)
        event = json.dumps({
            "type": "dm_fanout",
            "message_id": message_id,
            "from_webid": from_webid,
            "to_device_id": to_device_id,
            "payload": payload,
        })
        dev_sockets = self._device_sockets(to_webid, to_device_id)
        committed = await self._deliver_commit_fanout(dev_sockets, message_id, from_webid, to_device_id, payload)
        if committed is False:
            return "503 Service Unavailable", '{"error":"fanout queue full"}'
        accepted = committed is True
        for ws in dev_sockets if committed is None else []:
            try:
                await ws.send(event)
                accepted = True
            except Exception:
                pass
        # Addressed device offline: queue for redelivery on register + push the
        # account if nothing at all is online. (Was: zero sends and a 200 back —
        # the sending gateway marked it delivered and the message was lost.)
        if not accepted:
            if not self._queue_fanout_envelope(message_id, from_webid, to_webid, to_device_id, payload):
                return "503 Service Unavailable", '{"error":"fanout queue full"}'
            if not (self._sockets_for(to_webid) or []):
                await self._push_offline_dm(to_webid, from_webid)
        if self._store:
            self._store.record_relay_id(_key)
        return "200 OK", '{"status":"received"}'

    async def _handle_dm_decrypt_failed(self, websocket, data: dict) -> None:
        """Client reports it could not decrypt a DM — initiate session recovery.

        The gateway is a sealed-DM relay and cannot decrypt; failure detection is
        client-triggered.  On receipt the gateway records the recovery attempt and
        emits ``session_recovery_required`` to the sender so they can re-send their
        ratchet state or kick off X3DH re-init.
        """
        reporter_webid = self._client_webids.get(websocket, "unknown")
        if reporter_webid == "unknown":
            await websocket.send(json.dumps({"type": "error", "message": "not_registered"}))
            return

        thread_id = data.get("thread_id", "")
        session_id = data.get("session_id", "")
        if not thread_id:
            await websocket.send(json.dumps({"type": "error", "message": "thread_id required"}))
            return

        # Resolve the peer this reporter was talking to AND require the reporter to be
        # a party to it. Without this, anyone could set thread_id=<victim webid> to
        # pollute recovery state/metrics and spoof a session_recovery_required event
        # (naming themselves as reporter) delivered to the victim's sockets.
        sender_webid = ""
        if self._store and session_id:
            sess = self._store.get_dm_session_by_id(session_id)
            if sess:
                owner = sess.get("owner_webid", "")
                peer = sess.get("peer_webid", "")
                if reporter_webid in (owner, peer):
                    sender_webid = peer if owner == reporter_webid else owner
        if not sender_webid and thread_id and self._store:
            # No verified session: trust thread_id as the peer only when the reporter
            # actually has a relationship with them.
            if self._store.get_relationship_by_did(thread_id):
                sender_webid = thread_id
        if not sender_webid:
            await websocket.send(json.dumps({
                "type": "session_recovery_deferred",
                "thread_id": thread_id,
                "session_id": session_id,
                "message": "No authorized session to recover.",
            }))
            return

        # Record the (now-authorized) attempt for metrics + observability.
        attempt_no = 1
        if self._store:
            existing = self._store.get_recovery_attempts(thread_id, reporter_webid)
            attempt_no = len(existing) + 1
            self._store.record_recovery_attempt(thread_id, session_id, reporter_webid, attempt_no)
            self._metrics["dm_decrypt_errors_total"] = self._metrics.get("dm_decrypt_errors_total", 0) + 1
            self._metrics["session_recovery_attempts_total"] = (
                self._metrics.get("session_recovery_attempts_total", 0) + 1
            )

        recovery_event = json.dumps({
            "type": "session_recovery_required",
            "thread_id": thread_id,
            "session_id": session_id,
            "reporter_webid": reporter_webid,
        })

        sender_sockets = self._sockets_for(sender_webid) if sender_webid else []
        if sender_sockets:
            for ws in sender_sockets:
                try:
                    await ws.send(recovery_event)
                except Exception:
                    pass
            await websocket.send(json.dumps({
                "type": "session_recovery_initiated",
                "thread_id": thread_id,
                "session_id": session_id,
            }))
        else:
            await websocket.send(json.dumps({
                "type": "session_recovery_deferred",
                "thread_id": thread_id,
                "session_id": session_id,
                "message": "Sender offline — recovery request queued.",
            }))

    async def _handle_save_session_state(self, websocket, data: dict) -> None:
        """Client pushes E2E session state to gateway for backup.

        Called by the client after every 5 ratchet steps. The gateway stores
        the state in SQLite and checkpoints to the pod.
        """
        owner_webid = self._client_webids.get(websocket, "")
        if not owner_webid or not self._store:
            return
        session_id = data.get("session_id", "")
        if not session_id:
            return
        session = {
            "session_id": session_id,
            "peer_webid": data.get("peer_webid", ""),
            "owner_webid": owner_webid,
            "root_key": data.get("root_key_b64", ""),
            "send_chain_key": data.get("send_chain_key_b64", ""),
            "recv_chain_key": data.get("recv_chain_key_b64", ""),
            "send_count": int(data.get("send_count", 0)),
            "recv_count": int(data.get("recv_count", 0)),
        }
        if not session["root_key"] or not session["peer_webid"]:
            return
        try:
            self._store.save_dm_session(session)
            asyncio.create_task(self._checkpoint_e2e_session(session_id))
        except Exception as exc:
            logger.debug("_handle_save_session_state: %s", exc)
