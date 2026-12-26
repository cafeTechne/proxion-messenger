"""PodSyncMixin — Solid Pod connection, polling, and federation for ProxionGateway.

Mixin class: add to ProxionGateway's MRO so all methods share `self`.
Requires on self: agent, config, dm_clients, _store, _pod_url, _pod_webid,
                  _pod_available, _peer_gateway_urls, read_state, message_cache,
                  identity_cache, blocklist, room_memberships, outbox, _stop_event,
                  _local_rooms, _client_webids, broadcast(), process_command(),
                  process_link_previews(), _ws_public_url().
"""
from __future__ import annotations

from .network import async_validate_url
import asyncio
import functools
import json
import logging
import time
from datetime import datetime, timezone
from .command_validation import seq_int
from typing import Optional

import httpx

from .inbox import InboxEntry, poll_inbox
from .didkey import pub_key_to_did
from .msgcrypto import decrypt_message, derive_message_key, is_encrypted

logger = logging.getLogger("proxion_messenger_core.gateway")

# A queued relay whose signature is older than this is re-signed before a retry
# (receivers accept signatures within +-5 minutes).
_RESIGN_AFTER_SECONDS = 240
# At most one queue flush per peer per this many seconds after it makes contact.
_PEER_FLUSH_MIN_INTERVAL = 10.0
# Relays that change stored state on the peer. When the peer gateway is down
# these are queued and retried like DMs; presence, typing and voice signalling
# stay fire-and-forget (stale by the time the peer is back).
_DURABLE_RELAY_TYPES = frozenset({
    "dm_edit", "dm_delete", "dm_reaction", "dm_pin", "dm_disappear_timer",
    "room_message", "room_edit", "room_delete", "room_reaction",
    "room_moderation", "room_emoji", "room_update",
    "contact_removed",
})

# The routes a PXE1 envelope carries (relay_envelope.ROUTES); every one of
# them is posted to the peer's /relay inside the envelope.
_PXE_ROUTES = frozenset({"/relay", "/relay/receipt", "/invite", "/invite/decline", "/invite/withdraw"})
_INVITE_ROUTES = frozenset({"/invite", "/invite/decline", "/invite/withdraw"})

# Room message event fields that travel in a room_message relay.
_ROOM_RELAY_EVENT_FIELDS = frozenset({
    "source", "thread_id", "from_webid", "from_display_name", "content",
    "timestamp", "message_id", "local", "seq_num", "prev_hash", "reply_to_id",
})


def _norm_gateway_url(url: str) -> str:
    url = (url or "").strip()
    url = url.replace("wss://", "https://", 1) if url.startswith("wss://") else url
    url = url.replace("ws://", "http://", 1) if url.startswith("ws://") else url
    return url.rstrip("/")


def _derive_cred_key(identity_key) -> bytes:
    """Derive a 32-byte Fernet key from the agent's Ed25519 private key via HKDF."""
    from cryptography.hazmat.primitives.serialization import Encoding, PrivateFormat, NoEncryption
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    from cryptography.hazmat.primitives.hashes import SHA256
    from cryptography.hazmat.backends import default_backend
    raw_priv = identity_key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    return HKDF(
        algorithm=SHA256(),
        length=32,
        salt=b"proxion-pod-creds-v2",
        info=b"",
        backend=default_backend(),
    ).derive(raw_priv)


POD_CREDS_LABEL = "pod-creds"


def _encrypt_creds(identity_key, plaintext: bytes) -> str:
    """Encrypt *plaintext* with a Fernet key derived from the identity key."""
    import base64
    from cryptography.fernet import Fernet
    key = base64.urlsafe_b64encode(_derive_cred_key(identity_key))
    return Fernet(key).encrypt(plaintext).decode("ascii")


def _decrypt_creds(identity_key, token: str) -> bytes:
    """Decrypt a token previously produced by _encrypt_creds."""
    import base64
    from cryptography.fernet import Fernet
    key = base64.urlsafe_b64encode(_derive_cred_key(identity_key))
    return Fernet(key).decrypt(token.encode("ascii"))


def extract_mentions(content: str, known_display_names: dict) -> list:
    """Identify mentioned WebIDs in content based on @display_name."""
    import re
    mentions = []
    matches = re.findall(r"@(\w+)", content)
    for name in matches:
        if name in known_display_names:
            mentions.append(known_display_names[name])
    return list(set(mentions))



def _remote_device_entry(d: dict) -> dict:
    """A remote roster entry with only known fields, each bounded. The X-Wing
    fields are passed on unverified: the client checks the device signature."""
    entry = {"device_id": str(d.get("device_id", ""))[:256], "pub_b64u": str(d.get("pub_b64u", ""))[:256]}
    xwing, sig, certs = d.get("xwing_pub"), d.get("xwing_sig"), d.get("device_certs")
    if isinstance(xwing, str) and isinstance(sig, str) and len(xwing) <= 2300 and len(sig) <= 512:
        entry["xwing_pub"], entry["xwing_sig"] = xwing, sig
        if isinstance(certs, list) and len(certs) <= 3 and all(isinstance(c, dict) for c in certs) \
                and len(json.dumps(certs)) <= 4096:
            entry["device_certs"] = certs
    return entry


def _apply_pod_edit(body, fields_json):
    """*body* (a JSON object as text) with the JSON object *fields_json* set
    on it, as text; None when either is not a JSON object."""
    try:
        obj = json.loads(body) if isinstance(body, (str, bytes)) else None
        fields = json.loads(fields_json) if isinstance(fields_json, (str, bytes)) else None
    except (ValueError, TypeError):
        return None
    if not isinstance(obj, dict) or not isinstance(fields, dict):
        return None
    obj.update(fields)
    return json.dumps(obj)


class PodSyncMixin:

    # ── Identity / Relationship helpers ─────────────────────────────────────

    def _rehydrate_relationships(self, pod_client) -> int:
        """Load stored relationship certs into dm_clients so pod DMs work after restart."""
        if not self._store:
            return 0
        count = 0
        for cert_dict in self._store.list_relationships():
            try:
                from .federation import RelationshipCertificate
                cert = RelationshipCertificate.from_dict(cert_dict)
                cert_id = cert.certificate_id
                if cert_id and cert_id not in self.dm_clients:
                    self.dm_clients[cert_id] = (cert, pod_client)
                    count += 1
            except Exception as exc:
                logger.warning(f"Could not rehydrate relationship {cert_dict.get('certificate_id')}: {exc}")
        logger.info(f"Rehydrated {count} relationship certs into dm_clients")
        return count

    def _pod_client(self):
        """Return the live DPoP SolidClient if a pod is connected, else None."""
        if not self._pod_webid:
            return None
        entry = self.own_pod_clients.get(self._pod_webid)
        if entry is None:
            return None
        _, client = entry
        return client

    def _resolve_peer_gateway(self, did: str) -> Optional[str]:
        """Return the known HTTP base URL for a peer gateway, or None."""
        url = self._peer_gateway_urls.get(did)
        if url:
            return url
        if self._store:
            url = self._store.get_peer_gateway(did)
            if url:
                self._peer_gateway_urls[did] = url
                return url
        return None

    async def _fetch_remote_device_keys(self, peer_did: str) -> list:
        """Fetch a REMOTE peer's device E2E roster from their gateway's signed,
        relationship-gated POST /devices (cross-gateway multi-device fanout).

        Returns [{device_id, pub_b64u}] (plus a device-signed X-Wing key when
        the device published one) or [] on any failure. Results are cached
        60s in memory so a DM open doesn't hammer the peer gateway.
        """
        peer_gw = self._resolve_peer_gateway(peer_did)
        if not peer_gw:
            return []
        cache = getattr(self, "_remote_device_cache", None)
        if cache is None:
            cache = self._remote_device_cache = {}
        hit = cache.get(peer_did)
        now = time.monotonic()
        if hit and now - hit[1] < 60:
            return hit[0]
        try:
            import base64 as _b64
            import secrets as _sec
            from datetime import datetime as _dt, timezone as _tz
            from .didkey import pub_key_to_did as _p2d
            from .network import async_safe_post_content as _post
            own_did = _p2d(self.agent.identity_pub_bytes)
            ts = _dt.now(_tz.utc).isoformat()
            nonce = _sec.token_hex(8)
            sig = _b64.urlsafe_b64encode(
                self.agent.identity_key.sign(f"{own_did}|{peer_did}|{ts}|{nonce}".encode())
            ).rstrip(b"=").decode()
            url = (peer_gw.replace("wss://", "https://").replace("ws://", "http://")
                   .rstrip("/") + "/devices")
            raw = await _post(url, {
                "requester_did": own_did, "target_did": peer_did,
                "ts": ts, "nonce": nonce, "signature": sig,
            }, timeout=8.0)
            devices = json.loads(raw).get("devices") or []
            devices = [
                _remote_device_entry(d) for d in devices[:16]
                if isinstance(d, dict) and d.get("device_id") and d.get("pub_b64u")
            ]
            cache[peer_did] = (devices, now)
            return devices
        except Exception as exc:
            logger.debug("remote device-key fetch failed for %s: %s", peer_did[:24], exc)
            cache[peer_did] = ([], now)  # negative-cache failures too
            return []

    def _record_peer_gateway(self, did: str, gateway_url: str, proven: bool = False) -> None:
        """Store a peer gateway URL in memory and (if available) SQLite.

        R8: First-seen URL becomes the trust pin. Subsequent changes create a
        pending change request and queue outbound relay until approved, unless
        *proven*: the new URL came with a fresh claim signed by the pinned DID's
        own key (a contact who restored on a new computer), which is followed.
        """
        now = time.time()
        if self._store:
            pin = self._store.get_peer_gateway_pin(did)
            if pin is not None and proven and pin["pinned_gateway_url"] != gateway_url:
                self._store.upsert_peer_gateway_pin(
                    peer_did=did,
                    pinned_gateway_url=gateway_url,
                    pinned_at=now,
                    last_seen_gateway_url=gateway_url,
                    last_seen_at=now,
                    pending_change=False,
                )
                try:
                    self._store.retarget_pending_relays(did, gateway_url)
                    self._store.save_security_event(
                        "peer_gateway_moved", "info",
                        details=f"peer_did={did} old={pin['pinned_gateway_url']} new={gateway_url}",
                    )
                except Exception:
                    logger.debug("peer gateway move bookkeeping failed", exc_info=True)
                self._peer_gateway_urls[did] = gateway_url
                self._store.save_peer_gateway(did, gateway_url)
                asyncio.create_task(self._sync_peer_gateway_to_pod(did, gateway_url))
                return
            if pin is None:
                # First seen — pin it
                self._store.upsert_peer_gateway_pin(
                    peer_did=did,
                    pinned_gateway_url=gateway_url,
                    pinned_at=now,
                    last_seen_gateway_url=gateway_url,
                    last_seen_at=now,
                    pending_change=False,
                )
                self._peer_gateway_urls[did] = gateway_url
                self._store.save_peer_gateway(did, gateway_url)
                asyncio.create_task(self._sync_peer_gateway_to_pod(did, gateway_url))
            elif pin["pinned_gateway_url"] != gateway_url:
                # URL changed from pinned value — create a change request
                if not pin.get("pending_change"):
                    if self._store:
                        try:
                            self._store.save_security_event(
                                "peer_gateway_change_pending",
                                "warning",
                                details=f"peer_did={did} old={pin['pinned_gateway_url']} new={gateway_url}",
                            )
                        except Exception:
                            pass
                    # The account holding the contact reviews it (approve/reject).
                    try:
                        asyncio.get_running_loop().create_task(self._push_peer_gateway_changes())
                    except RuntimeError:
                        pass
                # Update last-seen but keep pinned URL; mark pending
                self._store.upsert_peer_gateway_pin(
                    peer_did=did,
                    pinned_gateway_url=pin["pinned_gateway_url"],
                    pinned_at=pin["pinned_at"],
                    last_seen_gateway_url=gateway_url,
                    last_seen_at=now,
                    pending_change=True,
                )
                # Keep using the pinned URL for outbound relay (do NOT update in-memory or store URL)
                return
            else:
                # Same URL — update last_seen only
                self._store.upsert_peer_gateway_pin(
                    peer_did=did,
                    pinned_gateway_url=pin["pinned_gateway_url"],
                    pinned_at=pin["pinned_at"],
                    last_seen_gateway_url=gateway_url,
                    last_seen_at=now,
                    pending_change=bool(pin.get("pending_change")),
                )
                self._peer_gateway_urls[did] = gateway_url
                self._store.save_peer_gateway(did, gateway_url)
                asyncio.create_task(self._sync_peer_gateway_to_pod(did, gateway_url))
        else:
            self._peer_gateway_urls[did] = gateway_url

    def _stun_public_host(self) -> str:
        import ipaddress
        from urllib.parse import urlparse
        host = urlparse(self._gateway_http_url()).hostname or ""
        try:
            ip = ipaddress.ip_address(host)
            if ip.is_loopback or ip.is_unspecified:
                return ""
        except ValueError:
            if not host or host == "localhost":
                return ""
        return host

    async def _start_stun(self) -> None:
        """Answer STUN (and optional first-party TURN) on PROXION_STUN_PORT (UDP).

        Off unless set: tunnels and UPnP forward only the HTTP port, so only a
        gateway with a reachable UDP port is useful as a STUN/TURN server.
        """
        import os
        import secrets
        from .gateway import _stun_port_setting
        turn_flag = os.environ.get("PROXION_TURN_ENABLED", "").strip()
        port = _stun_port_setting()
        if not port and turn_flag == "1":
            port = 3478
        if not port:
            return
        from .stun_server import start_stun_server
        # Peers reach it over the network, not loopback: all interfaces unless set.
        host = os.environ.get("PROXION_STUN_HOST", "").strip() or "0.0.0.0"
        pub_host = self._stun_public_host()
        want_turn = turn_flag == "1" or (turn_flag != "0" and not self.config.turn_url and bool(pub_host))
        turn_relay = None
        if want_turn:
            from .turn_server import TurnRelay, resolve_host_ips
            if not self.config.turn_secret:
                self.config.turn_secret = secrets.token_urlsafe(32)
            advertised = os.environ.get("PROXION_TURN_ADVERTISED_IP", "").strip() or None
            turn_relay = TurnRelay(self.config.turn_secret, bind_host=host, advertised_ip=advertised,
                                   resolved_ips=await resolve_host_ips(pub_host))
        self._stun_transport = await start_stun_server(host, port, turn_relay=turn_relay)
        if self._stun_transport is not None and turn_relay is not None and not self.config.turn_url:
            sockname = self._stun_transport.get_extra_info("sockname")
            actual_port = int(sockname[1]) if sockname else port
            turn_host = pub_host or ("127.0.0.1" if host == "0.0.0.0" else host)
            self.config.turn_url = f"turn:{turn_host}:{actual_port}"
            logger.info("Built-in TURN relay enabled on UDP port %s", actual_port)
        elif self._stun_transport is not None and turn_relay is None:
            logger.info("Built-in TURN relay disabled (STUN only on UDP port %s)", port)
        elif self._stun_transport is None and turn_relay is not None:
            turn_relay.close()

    def _stun_urls(self) -> list[str]:
        """STUN URLs for this gateway's own clients: PROXION_STUN_URL, or the
        public host with PROXION_STUN_PORT once the responder is running."""
        import os
        explicit = [u.strip() for u in os.environ.get("PROXION_STUN_URL", "").split(",") if u.strip()]
        if explicit:
            return [u for u in explicit if u.startswith(("stun:", "stuns:"))][:4]
        if getattr(self, "_stun_transport", None) is None:
            return []
        from .gateway import _stun_port_setting
        host = self._stun_public_host()
        if not host:
            return []
        return [f"stun:{host}:{_stun_port_setting()}"]

    # The gateway event the web UI shows when a contact's pinned ML-DSA-87 key
    # changes (docs/RELAY_ENVELOPE.md, "A changed pinned key").
    PQ_KEY_CHANGED_EVENT = "peer_pq_key_changed"

    def _pin_peer_pq_sig(self, peer_did: str, pq_sig_pub, binding, source: str) -> Optional[str]:
        """Pin *peer_did*'s ML-DSA-87 key when its binding to the did verifies.

        Returns the store's outcome (``pinned``, ``same``, ``changed``,
        ``still_changed``), or None when nothing valid was offered. A changed
        key stops sealing to the peer (``peer_pq_seal_blocked``), is logged as
        a security event and is shown to the owner, once per new key.
        """
        if not self._store or not isinstance(pq_sig_pub, str) or not pq_sig_pub or binding is None:
            return None
        pin = self._store.get_peer_pq_pin(peer_did)
        if pin and pin["pq_sig_pub"] == pq_sig_pub:
            return "same"
        from .relay_envelope import verify_pq_sig_binding
        if not verify_pq_sig_binding(peer_did, pq_sig_pub, binding):
            logger.debug("ignored an ML-DSA-87 key whose binding to %s does not verify", peer_did)
            return None
        outcome = self._store.pin_peer_pq_sig(peer_did, pq_sig_pub, source)
        if outcome == "changed":
            logger.warning("the pinned ML-DSA-87 key of %s changed; sealing to it is stopped", peer_did)
            self._store.save_security_event(
                "peer_pq_sig_key_changed", "critical",
                details=f"peer_did={peer_did} source={source}",
            )
            self._emit_peer_pq_key_changed(peer_did, pq_sig_pub)
        return outcome

    def _peer_pq_key_changed_event(self, peer_did: str, pq_sig_pub: str) -> str:
        import hashlib
        return json.dumps({
            "type": self.PQ_KEY_CHANGED_EVENT,
            "peer_did": peer_did,
            "pq_sig_pub": pq_sig_pub,
            "fingerprint": hashlib.sha256(pq_sig_pub.encode("ascii")).hexdigest()[:32],
        })

    async def _send_peer_pq_key_changes(self, websocket) -> None:
        """Replay the changes still awaiting a decision to a session that may decide them."""
        if not self._store:
            return
        for row in self._store.list_peer_pq_key_changes():
            if self._may_review_peer_gateway(websocket, row["peer_did"]):
                await websocket.send(self._peer_pq_key_changed_event(
                    row["peer_did"], row["changed_pq_sig_pub"]))

    async def _handle_accept_peer_pq_key(self, websocket, data: dict) -> None:
        """The owner accepts a contact's new post-quantum signing key, which
        resumes sealing to that contact. Only the key the pin was flagged for
        is accepted, so a stale prompt cannot pin another."""
        peer_did = data.get("peer_did", "")
        expected = data.get("expected_pq_sig_pub", "")
        if (not isinstance(peer_did, str) or not peer_did
                or not isinstance(expected, str) or not expected):
            await websocket.send(json.dumps({"type": "error", "code": "E_BAD_REQUEST",
                "cmd": "accept_peer_pq_key", "message": "peer_did and expected_pq_sig_pub required"}))
            return
        if not self._store or not self._may_review_peer_gateway(websocket, peer_did):
            await websocket.send(json.dumps({
                "type": "error", "code": "E_FORBIDDEN", "cmd": "accept_peer_pq_key",
                "message": "not_your_contact"}))
            return
        accepted = self._store.accept_peer_pq_key_change(peer_did, expected)
        if accepted:
            try:
                self._store.save_security_event(
                    "peer_pq_sig_key_accepted", "info",
                    webid=self._client_webids.get(websocket, "") or None,
                    details=f"peer_did={peer_did}",
                )
            except Exception:
                pass
        await websocket.send(json.dumps({
            "type": "peer_pq_key_accepted", "peer_did": peer_did, "accepted": accepted}))

    def _emit_peer_pq_key_changed(self, peer_did: str, pq_sig_pub: str) -> None:
        event = self._peer_pq_key_changed_event(peer_did, pq_sig_pub)
        try:
            owners = set(self._store.relationship_owners(peer_did)) if self._store else set()
        except Exception:
            owners = set()
        owners = owners or {self._own_gateway_did()}
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        for owner in owners:
            loop.create_task(self._send_to_identity(owner, event))

    def _note_peer_pq_discovery(self, did: str, result: dict) -> list:
        """Pin from a discovery document (trust on first use) and verify its
        inbound key descriptors against the pins.

        Returns the descriptors that verified as ``(epoch, inbound_pub, not_after)``
        and records the highest epoch and the sticky PXE flag. Nothing verifies
        for a peer whose pinned key changed.
        """
        if not self._store:
            return []
        self._pin_peer_pq_sig(did, result.get("pq_sig_pub"), result.get("pq_sig_bind"), "tofu")
        descs = result.get("inbound_keys")
        if not isinstance(descs, list) or not descs:
            return []
        pin = self._store.get_peer_pq_pin(did)
        if not pin or pin["key_changed"]:
            return []
        from . import inbound_keys as _ik
        from . import relay_envelope as _re
        try:
            pq_pub = _re.unb64u(pin["pq_sig_pub"], 4 * _re.MLDSA87_PUB_BYTES)
        except _re.EnvelopeError:
            return []
        last = pin["max_epoch"] if pin["max_epoch"] >= 0 else None
        now = _ik.now()
        verified = []
        for d in descs[:4]:
            try:
                epoch, pub = _re.verify_descriptor(d, did, pq_pub, now, last)
            except _re.EnvelopeError:
                continue
            verified.append((epoch, pub, d["not_before"], d["not_after"]))
        if verified:
            self._store.note_peer_inbound_key(did, max(v[0] for v in verified), True)
        # What _pxe_current_key seals to: (epoch, inbound_pub, not_before, not_after).
        cache = self.__dict__.setdefault("_peer_inbound_keys", {})
        if len(cache) >= 4096 and did not in cache:
            cache.pop(next(iter(cache)))
        cache[did] = verified
        # Kept across restarts, so the first send after one needs no fetch.
        try:
            self._store.replace_peer_inbound_keys(
                did, [(e, _re.b64u(pub), nb, na) for e, pub, nb, na in verified])
        except Exception:
            logger.debug("the inbound key cache was not stored", exc_info=True)
        if verified:
            self._adm_schedule_issue(did)
        return [(e, pub, na) for e, pub, _nb, na in verified]

    def _load_pxe_state(self) -> None:
        """Load what the store keeps for sealed relay envelopes: the verified
        inbound key descriptors of peers (pruned of expired ones) and the
        admission keys (both directions and the slot list)."""
        from .admission import AdmissionKeys, AdmissionQuota
        self._peer_inbound_keys = {}
        self._adm_keys = AdmissionKeys()
        self._adm_quota = AdmissionQuota()
        self._adm_given = {}
        store = getattr(self, "_store", None)
        if store is None:
            return
        from . import inbound_keys as _ik
        from . import relay_envelope as _re
        from .pq_kem import MLKEM1024_P384_PUB_BYTES
        try:
            rows = store.all_peer_inbound_keys(_ik.now() - _re.DESCRIPTOR_SKEW)
        except Exception:
            logger.debug("the inbound key cache could not be read", exc_info=True)
            rows = {}
        for did, keys in rows.items():
            got = []
            for e, pub_b64, nb, na in keys:
                try:
                    pub = _re.unb64u(pub_b64, 4 * MLKEM1024_P384_PUB_BYTES)
                except _re.EnvelopeError:
                    continue
                if len(pub) == MLKEM1024_P384_PUB_BYTES:
                    got.append((e, pub, nb, na))
            if got and len(self._peer_inbound_keys) < 4096:
                self._peer_inbound_keys[did] = got
        try:
            self._adm_given = {d: k for d, k in ((d, self._adm_key_bytes(v)) for d, v in
                                                 store.given_pxe_admission_keys().items()) if k}
            self._adm_publish(store.pxe_admission_slots(), notify=False)
        except Exception:
            logger.warning("the admission keys could not be loaded", exc_info=True)

    # ── admission keys (docs/RELAY_ENVELOPE.md "Admission") ────────────────
    #
    # Each contact whose gateway is PXE-capable, while this one is too, gets a
    # random 32-byte key from us in a sealed control relay (content type
    # pxe_admission) and tags what it sends us with it. The keys we gave out
    # are tried on every envelope, locked or not (admission.keys holds them
    # for the locked phase, with decoys and no names). Removing or blocking a
    # contact withdraws its key.

    @staticmethod
    def _adm_key_bytes(value) -> Optional[bytes]:
        from . import relay_envelope as _re
        try:
            raw = _re.unb64u(value, 64)
        except _re.EnvelopeError:
            return None
        return raw if len(raw) == _re.ADM_KEY_BYTES else None

    def _adm_publish(self, slots_b64: list, *, notify: bool = True, withdrawn: Optional[bytes] = None) -> None:
        """Rebuild the slot list from the issued keys in the store, store it and
        use it; *withdrawn* is replaced by a fresh decoy first."""
        from . import admission as _adm
        from . import relay_envelope as _re
        store = self._store
        slots = [k for k in (self._adm_key_bytes(s) for s in slots_b64) if k]
        if withdrawn is not None:
            slots = _adm.withdraw(slots, withdrawn)
        real = [k for k in (self._adm_key_bytes(s) for s in store.issued_pxe_admission_keys()) if k]
        new = _adm.update_slots(slots, real)
        if set(new) != set(slots) or withdrawn is not None:
            store.replace_pxe_admission_slots([_re.b64u(k) for k in new])
        self._adm_keys = _adm.AdmissionKeys(new)
        if notify and self.on_public_change is not None:
            try:
                self.on_public_change()  # rewrites admission.keys for the locked phase
            except Exception:
                logger.debug("the admission key file was not rewritten", exc_info=True)

    def _adm_eligible(self, did: str) -> bool:
        """Whether *did* should hold an admission key from us now."""
        store = getattr(self, "_store", None)
        if store is None or getattr(self, "_inbound_keys", None) is None:
            return False
        try:
            return (store.peer_pxe_capable(did) and not store.peer_pq_seal_blocked(did)
                    and bool(self._authorized_relationship(did))
                    and not self._is_blocked_for("", did))
        except Exception:
            return False

    def _adm_schedule_issue(self, did: str) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        row = self._store.get_pxe_admission(did) if self._store else None
        if row and row["issued_key"] and row["issued_sent"]:
            return
        loop.create_task(self._adm_issue(did))

    async def _adm_issue(self, did: str) -> bool:
        """Give *did* an admission key (made now unless one is waiting to be sent)
        in a sealed control relay. True when the peer took it."""
        from . import admission as _adm
        from . import relay_envelope as _re
        inflight = self.__dict__.setdefault("_adm_inflight", set())
        if did in inflight or not self._adm_eligible(did):
            return False
        inflight.add(did)
        try:
            store = self._store
            row = store.get_pxe_admission(did)
            key_b64 = row["issued_key"] if row and row["issued_key"] else ""
            if key_b64 and row["issued_sent"]:
                return True
            if not key_b64:
                if len(store.issued_pxe_admission_keys()) >= _adm.MAX_SLOTS:
                    return False
                key_b64 = _re.b64u(_adm.new_key())
                store.issue_pxe_admission_key(did, key_b64)
                self._adm_publish(store.pxe_admission_slots())
            url = self._resolve_peer_gateway(did)
            if not url:
                return False
            import secrets as _sec
            from .relay import sign_relay_envelope
            payload = {
                "content_type": "pxe_admission",
                "from_webid": self._own_gateway_did(),
                "to_webid": did,
                "admission_key": key_b64,
                "relay_sig_did": self._own_gateway_did(),
                "relay_ts": datetime.now(timezone.utc).isoformat(),
                "relay_nonce": _sec.token_hex(8),
            }
            payload["signature"] = sign_relay_envelope(self.agent.identity_key, payload)

            async def _never_clear(_url, _payload):
                return None  # the key only ever travels sealed

            ok = await self._send_to_peer(did, url, "/relay", payload, legacy_post=_never_clear)
            if ok:
                store.mark_pxe_admission_sent(did, key_b64)
            return ok
        except Exception:
            logger.debug("the admission key for %s was not sent", did, exc_info=True)
            return False
        finally:
            inflight.discard(did)

    def _adm_withdraw(self, did: str) -> None:
        """Forget both admission keys of *did* (removed or blocked). Its
        envelopes count against the stranger quota from now on."""
        store = getattr(self, "_store", None)
        if store is None or not did:
            return
        try:
            self._adm_given.pop(did, None)
            dropped = store.drop_pxe_admission(did)
            if dropped:
                self._adm_publish(store.pxe_admission_slots(), withdrawn=self._adm_key_bytes(dropped))
        except Exception:
            logger.warning("the admission key of a removed contact was not withdrawn", exc_info=True)

    async def _adm_sweep(self) -> None:
        """Send admission keys still waiting, and issue them to eligible contacts
        that have none (run hourly)."""
        store = getattr(self, "_store", None)
        if store is None or getattr(self, "_inbound_keys", None) is None:
            return
        try:
            todo = list(store.unsent_pxe_admission_peers())
            for rel in store.list_relationships()[:4096]:
                did = rel.get("peer_did", "")
                if did and did not in todo and not store.get_pxe_admission(did) and self._adm_eligible(did):
                    todo.append(did)
        except Exception:
            return
        for did in todo[:256]:
            await self._adm_issue(did)

    async def _handle_pxe_admission_relay(self, data: dict) -> tuple[str, str]:
        """A contact's gateway gives us the key to tag what we send it with.
        Only accepted from inside an envelope that opened, from a contact."""
        did = data.get("from_webid", "")
        key = self._adm_key_bytes(data.get("admission_key"))
        if key is None or not did or not self._store or not self._authorized_relationship(did):
            return "200 OK", '{"status":"received"}'
        if self._is_blocked_for("", did):
            return "200 OK", '{"status":"received"}'
        from . import relay_envelope as _re
        self._store.set_given_pxe_admission_key(did, _re.b64u(key))
        self._adm_given[did] = key
        # It sealed to us, so it is upgraded: make sure we seal to it too.
        if not self._store.peer_pxe_capable(did):
            url = self._resolve_peer_gateway(did)
            if url:
                self._pxe_discover_now(did, url)
        else:
            self._adm_schedule_issue(did)
        return "200 OK", '{"status":"ok"}'

    def _pxe_discover_now(self, did: str, http_base: str) -> None:
        """Fetch a new contact's descriptors now (a relationship was made or a
        peer learned), so the first messages to it already go sealed. Sends
        made meanwhile wait for it (see :meth:`_pxe_plan`)."""
        base = _norm_gateway_url(http_base)
        if not base or not did or not getattr(self, "_store", None):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        inflight = self.__dict__.setdefault("_pxe_discovering", {})
        task = inflight.get(did)
        if task is not None and not task.done():
            return
        task = loop.create_task(self._refresh_peer_pxe(did, base, force=True))
        inflight[did] = task
        task.add_done_callback(lambda _t, d=did: inflight.pop(d, None) if inflight.get(d) is _t else None)

    # ── the central sender: PXE1 to upgraded peers (docs/RELAY_ENVELOPE.md) ──
    #
    # Every gateway-to-gateway delivery on /relay, /relay/receipt, /invite,
    # /invite/decline and /invite/withdraw goes through _send_to_peer. A peer
    # recorded as PXE-capable (it once served a verified descriptor with
    # caps.pxe = 1) only ever gets PXE1: when no current descriptor can be
    # fetched, or its pinned ML-DSA key changed, nothing is sent and durable
    # deliveries stay on the outbound relay queue, which keeps the inner payload
    # and reseals it with the then current key on every retry. Peers that never
    # advertised PXE get today's path for the route.

    # A missing descriptor is fetched again at most this often per peer.
    _PXE_REFRESH_MIN_INTERVAL = 30.0
    # Peers not known to be PXE-capable are rediscovered in the background at
    # most this often each.
    _PXE_PROBE_INTERVAL = 600.0

    def _pxe_current_key(self, did: str) -> Optional[tuple]:
        """``(epoch, inbound_pub)`` of the verified descriptor whose window holds
        the clock (5 minutes of skew allowed when none holds it exactly)."""
        from . import inbound_keys as _ik
        from .relay_envelope import DESCRIPTOR_SKEW
        now = _ik.now()
        exact = loose = None
        for epoch, pub, nb, na in self.__dict__.get("_peer_inbound_keys", {}).get(did, ()):
            if nb <= now < na:
                if exact is None or epoch > exact[0]:
                    exact = (epoch, pub)
            elif nb - DESCRIPTOR_SKEW <= now < na + DESCRIPTOR_SKEW:
                if loose is None or epoch > loose[0]:
                    loose = (epoch, pub)
        return exact or loose

    async def _refresh_peer_pxe(self, did: str, http_base: str, *, force: bool = False) -> str:
        """Fetch the peer's discovery document and verify its inbound key
        descriptors against the pins. Returns the gateway did it names (when
        it matches *did*, or *did* is empty or not a gateway with pins), else ''.

        Unlike _discover_peer_gateway this changes no gateway URL pin.
        """
        base = _norm_gateway_url(http_base)
        if not base or not getattr(self, "_store", None):
            return ""
        key = did or base
        last = self.__dict__.setdefault("_pxe_refresh_at", {})
        now = time.monotonic()
        if not force and now - last.get(key, -1e9) < self._PXE_REFRESH_MIN_INTERVAL:
            return ""
        if len(last) >= 4096 and key not in last:
            last.clear()
        last[key] = now
        from .network import async_safe_get, NetworkError
        try:
            raw = await async_safe_get(base + "/.well-known/proxion", timeout=5, max_bytes=65536,
                                       headers={"Accept": "application/json", "User-Agent": "Proxion/0.1"})
            result = json.loads(raw)
        except (NetworkError, ValueError) as exc:
            logger.debug("inbound key refresh from %s failed: %s", base, exc)
            return ""
        if not isinstance(result, dict):
            return ""
        rdid = result.get("did")
        if not isinstance(rdid, str) or not rdid.startswith("did:key:"):
            return ""
        if did and rdid != did and isinstance(self._store.get_peer_pq_pin(did), dict):
            logger.warning("inbound key refresh: %s answered for another did", base)
            return ""
        try:
            self._note_peer_pq_discovery(rdid, result)
        except Exception:
            logger.warning("peer key pins could not be updated for %s", rdid, exc_info=True)
            return ""
        if isinstance(self._store.get_peer_pq_pin(rdid), dict):
            urls = self.__dict__.setdefault("_pxe_did_by_url", {})
            if len(urls) >= 4096 and base not in urls:
                urls.clear()
            urls[base] = rdid
        return rdid

    def _pxe_kick(self, did: str, http_base: str) -> None:
        """Rediscover a peer not known to be PXE-capable, in the background."""
        base = _norm_gateway_url(http_base)
        key = did or base
        if not key or not base:
            return
        probed = self.__dict__.setdefault("_pxe_probe_at", {})
        now = time.monotonic()
        if now - probed.get(key, -1e9) < self._PXE_PROBE_INTERVAL:
            return
        if len(probed) >= 4096:
            probed.clear()
        probed[key] = now
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        loop.create_task(self._refresh_peer_pxe(did, base, force=True))

    async def _pxe_plan(self, peer_did: str, http_base: str, *, probe: bool = True) -> tuple:
        """How to reach a peer now: ``("pxe", did, (epoch, pub))``, ``("legacy", did)``
        or ``("held", did)`` (PXE-capable but no current descriptor, or its
        pinned key changed: send nothing).

        *probe*: rediscover a peer not known to be PXE-capable in the
        background. Off for friend requests and their notices, so a new
        contact's key is pinned from the signed invite and acceptance, not
        from discovery."""
        store = getattr(self, "_store", None)
        if store is None or getattr(self, "agent", None) is None:
            return ("legacy", peer_did)
        hint = peer_did if isinstance(peer_did, str) and peer_did.startswith("did:key:") else ""
        pending = self.__dict__.get("_pxe_discovering", {}).get(hint) if hint else None
        if pending is not None and not pending.done():
            try:
                await asyncio.wait_for(asyncio.shield(pending), 6)
            except Exception:
                pass
        try:
            did = hint if hint and isinstance(store.get_peer_pq_pin(hint), dict) else ""
            if not did:
                did = self.__dict__.get("_pxe_did_by_url", {}).get(_norm_gateway_url(http_base), "")
            if not did:
                if probe:
                    self._pxe_kick(hint, http_base)
                return ("legacy", peer_did)
            if store.peer_pq_seal_blocked(did) is True:
                return ("held", did)
            if store.peer_pxe_capable(did) is not True:
                if probe:
                    self._pxe_kick(did, http_base)
                return ("legacy", peer_did)
        except Exception:
            logger.debug("PXE pin lookup failed", exc_info=True)
            return ("legacy", peer_did)
        key = self._pxe_current_key(did)
        if key is None:
            await self._refresh_peer_pxe(did, http_base)
            key = self._pxe_current_key(did)
        if key is None:
            return ("held", did)
        return ("pxe", did, key)

    async def _send_to_peer_status(self, peer_did: str, http_base: str, route: str, inner: dict, *,
                                   eph: bool = False, legacy_payload=None, legacy_post=None,
                                   mailbox: bool = False) -> Optional[int]:
        """Deliver *inner* (the relay JSON for *route*) to a peer gateway.

        Returns the HTTP status, or None when the peer was not reached or the
        delivery was held (see :meth:`_pxe_plan`). *legacy_payload* (a dict or a
        callable making one) is what a peer that never advertised PXE gets in
        place of *inner*, posted with *legacy_post* (default: ``post_relay`` for
        /relay, ``async_safe_post`` otherwise). *mailbox*: on failure, try the
        sealed relay-node mailbox (R38).
        """
        base = (http_base or "").replace("wss://", "https://").replace("ws://", "http://").rstrip("/")
        if not base or route not in _PXE_ROUTES:
            return None
        plan = await self._pxe_plan(peer_did, base, probe=route not in _INVITE_ROUTES)
        if plan[0] == "held":
            logger.info("a %s delivery is held: no current inbound key for %s", route, plan[1])
            return None
        if plan[0] == "pxe":
            from . import network as _net
            from . import relay_envelope as _re
            did, (epoch, pub) = plan[1], plan[2]
            body = inner
            if (route == "/relay" and "relay_sig_did" not in body
                    and body.get("content_type") in (None, "", "dm_fanout")):
                body = self._with_gateway_url_claim(body)
            try:
                outer = _re.seal(body, route, did, epoch, pub, eph=1 if eph else 0)
                adm_key = self.__dict__.get("_adm_given", {}).get(did)
                if adm_key is not None:
                    # The admission tag covers the exact box (docs/RELAY_ENVELOPE.md).
                    box = _re.unb64u(outer["box"], _re.MAX_BOX_CHARS)
                    tagged = {k: outer[k] for k in ("pxe", "epoch", "eph")}
                    tagged["adm"] = _re.b64u(_re.admission_tag(adm_key, epoch, box))
                    tagged["box"] = outer["box"]
                    outer = tagged
            except _re.EnvelopeError:
                logger.warning("a %s delivery could not be sealed (too large or malformed)", route)
                return None
            status = await _net.async_safe_post_status(base + "/relay", outer)
            box_payload, box_did = outer, did
        else:
            payload = legacy_payload() if callable(legacy_payload) else legacy_payload
            if payload is None:
                payload = inner
            post = legacy_post
            if post is None:
                if route == "/relay":
                    from . import relay as _relay_mod
                    post = _relay_mod.post_relay
                else:
                    from . import network as _net
                    post = _net.async_safe_post
            got = await post(base + route, payload)
            status = (200 if got else None) if isinstance(got, bool) else got
            box_payload, box_did = payload, peer_did
        if (status is None or not 200 <= status < 300) and mailbox and box_did:
            try:
                from ._gateway_mailbox import relay_fallback_url as _rfu
                if _rfu() and hasattr(self, "_send_via_mailbox"):
                    if await self._send_via_mailbox(box_did, box_payload):
                        logger.info("a %s delivery went through the mailbox fallback", route)
                        status = 200
            except Exception as _mb_exc:
                logger.debug("mailbox fallback failed: %s", _mb_exc)
        return status

    async def _send_to_peer(self, peer_did: str, http_base: str, route: str, inner: dict, **kw) -> bool:
        """:meth:`_send_to_peer_status`, True when the peer gateway took it (2xx)."""
        status = await self._send_to_peer_status(peer_did, http_base, route, inner, **kw)
        return status is not None and 200 <= status < 300

    def _note_peer_pq_fields(self, did: str) -> None:
        """Remember that *did*'s gateway forwards the post-quantum ratchet fields."""
        known = self.__dict__.setdefault("_peer_pq_relay", {})
        if len(known) >= 4096 and did not in known:
            known.pop(next(iter(known)))
        known[did] = True

    def _peer_pq_fields(self, did: str) -> bool:
        """True when *did*'s gateway is known to accept the post-quantum fields.

        Unknown peers are rediscovered in the background (at most every ten
        minutes each); their /.well-known/proxion says whether it does.
        """
        known = self.__dict__.setdefault("_peer_pq_relay", {})
        if known.get(did):
            return True
        checked = self.__dict__.setdefault("_peer_pq_checked", {})
        now = time.monotonic()
        url = self._resolve_peer_gateway(did)
        if url and now - checked.get(did, -1e9) > 600:
            if len(checked) >= 4096:
                checked.pop(next(iter(checked)))
            checked[did] = now
            try:
                from .relay import format_proxion_address
                asyncio.get_running_loop().create_task(self._discover_peer_gateway(format_proxion_address(did, url)))
            except Exception:
                pass
        return False

    def _resolve_peer_x25519_pub(self, did: str) -> Optional[str]:
        """Return the known X25519 public key (base64url) for a peer DID, or None."""
        if self._store:
            return self._store.get_gateway_seal_key(did)
        return None

    async def _discover_peer_gateway(self, address: str) -> Optional[dict]:
        """Fetch /.well-known/proxion from a peer gateway and cache the result.

        Accepts 'did:key:z6Mk...@https://gateway.example.com' or a bare gateway URL.
        Returns the parsed .well-known JSON dict, or None on any error.
        """
        from .relay import parse_proxion_address

        peer_did: Optional[str] = None
        gateway_url: Optional[str] = None
        try:
            peer_did, gateway_url = parse_proxion_address(address)
        except Exception:
            if address.startswith(("http://", "https://")):
                gateway_url = address
            else:
                return None

        if not gateway_url:
            return None

        gateway_http = gateway_url.replace("wss://", "https://").replace("ws://", "http://")
        well_known_url = gateway_http.rstrip("/") + "/.well-known/proxion"

        # SSRF-safe fetch: per-hop IP pinning + private-range block + redirect
        # re-validation (gateway_url is user-supplied via discover_peer). Mirrors
        # the other outbound federation calls.
        from .network import async_safe_get, NetworkError
        try:
            raw = await async_safe_get(
                well_known_url,
                timeout=5,
                max_bytes=65536,
                headers={"Accept": "application/json", "User-Agent": "Proxion/0.1"},
            )
            result = json.loads(raw)
        except (NetworkError, ValueError, json.JSONDecodeError) as exc:
            logger.debug("_discover_peer_gateway %s: %s", well_known_url, exc)
            return None

        if not isinstance(result, dict):
            return None

        discovered_did = result.get("did", "")
        discovered_http = result.get("gateway_http_url", "")

        if not discovered_did or not discovered_http:
            return None

        # Fingerprint check: DID in address must match DID in response
        if peer_did and peer_did != discovered_did:
            logger.warning("_discover_peer_gateway: DID mismatch expected=%s got=%s", peer_did, discovered_did)
            return None

        # Cache the gateway URL — validate first to prevent SSRF pinning to a
        # private/loopback host supplied by the peer's .well-known response.
        from .relay import _validate_relay_target as _is_safe_gateway_url
        if (await async_validate_url(_is_safe_gateway_url, discovered_http)):
            self._record_peer_gateway(discovered_did, discovered_http)
        else:
            logger.debug("_discover_peer_gateway: rejected unsafe gateway_http_url %s", discovered_http)

        # Cache the peer gateway's seal key for sealed relay (prefer CNSA 2.0
        # MLKEM1024-P384 pq_seal_pub when advertised, else fall back to x25519_pub).
        if self._store:
            _pq_seal = result.get("pq_seal_pub")
            if isinstance(_pq_seal, str) and len(_pq_seal) == 2220:
                self._store.save_gateway_seal_key(discovered_did, _pq_seal)
            elif "x25519_pub" in result:
                self._store.save_gateway_seal_key(discovered_did, result["x25519_pub"])
        if result.get("pq_dm_fields") == 1:
            self._note_peer_pq_fields(discovered_did)
        try:
            self._note_peer_pq_discovery(discovered_did, result)
        except Exception:
            logger.warning("peer key pins could not be updated for %s", discovered_did, exc_info=True)

        return result

    # ── Pod connection ───────────────────────────────────────────────────────

    def _proxion_address(self) -> str:
        """Return this gateway's full Proxion address: did:key:...@https://gateway_url."""
        from .relay import format_proxion_address
        gateway_did = pub_key_to_did(self.agent.identity_pub_bytes)
        http_url = self._gateway_http_url()
        if not http_url:
            ws_url = self._ws_public_url()
            http_url = ws_url.replace("wss://", "https://").replace("ws://", "http://")
        return format_proxion_address(gateway_did, http_url)

    def _connect_css_sync(self, css_url: str, email: str, password: str):
        """Synchronous pod connect — runs in executor. Returns (creds, pod_url, webid).

        Detects the Solid server type and routes accordingly: CSS uses DPoP client
        credentials; JSS and NSS use the standard-OIDC bearer path. Detection that is
        inconclusive (server briefly unreachable) falls back to CSS, the historical
        default, so existing CSS deployments are unaffected.
        """
        from pathlib import Path
        from .nss_setup import detect_server_type
        server_type = detect_server_type(css_url)

        if server_type in ("css", "unknown"):
            from .css_setup import CssAccountManager, build_dpop_client
            mgr = CssAccountManager(css_url)
            creds, pod_url, webid = mgr.connect_agent(self.agent.identity_key, email, password)
            client = build_dpop_client(creds, pod_url)
        else:
            # JSS / NSS: OIDC discovery + bearer token (JSS creates the pod if needed).
            from .nss_setup import make_pod_client
            creds, pod_url, webid, client = make_pod_client(
                css_url, self.agent.identity_key, email, password)

        self.own_pod_clients[webid] = (creds, client)   # R90 A: our own pod client
        self._pod_url = pod_url
        self._pod_webid = webid
        logger.info(f"Connected Solid Pod ({server_type}): {pod_url} (webid={webid})")

        if self.config.db_path:
            # Only CSS creds (client_id/secret) support password-less reconnect from disk;
            # bearer servers (JSS/NSS) reconnect from config, so persist only for CSS.
            if server_type in ("css", "unknown"):
                cred_path = Path(self.config.db_path).parent / "pod_creds.json"
                plaintext = json.dumps({
                    "css_url": css_url,
                    "client_id": creds.client_id,
                    "client_secret": creds.client_secret,
                    "pod_url": pod_url,
                    "webid": webid,
                }).encode()
                self._write_pod_creds(cred_path, plaintext)
            self._rehydrate_relationships(client)

        return creds, pod_url, webid

    def _write_pod_creds(self, cred_path, plaintext: bytes) -> None:
        """Persist pod credentials: sealed under the vault DEK when there is one,
        else Fernet under a key derived from identity.key (v2)."""
        sealer = getattr(self, "_sealer", None)
        if sealer is not None:
            sealer.write(cred_path, plaintext, POD_CREDS_LABEL)
            return
        enc_token = _encrypt_creds(self.agent.identity_key, plaintext)
        cred_path.write_text(json.dumps({"v": 2, "enc": enc_token}))
        import stat as _stat
        try:
            cred_path.chmod(_stat.S_IRUSR | _stat.S_IWUSR)
        except OSError:
            pass  # Windows: chmod not supported

    def _reconnect_stored_pod_sync(self) -> Optional[tuple]:
        """Load saved pod credentials from disk and reconnect without password."""
        if not self.config.db_path:
            return None
        from pathlib import Path
        cred_path = Path(self.config.db_path).parent / "pod_creds.json"
        if not cred_path.exists():
            return None
        sealer = getattr(self, "_sealer", None)
        from .data_seal import is_sealed_file
        if sealer is not None and is_sealed_file(cred_path):
            data = json.loads(sealer.read(cred_path, POD_CREDS_LABEL))
        else:
            raw = json.loads(cred_path.read_text())
            if raw.get("v") == 2:
                data = json.loads(_decrypt_creds(self.agent.identity_key, raw["enc"]))
                if sealer is not None:
                    # identity.key is sealed too, so the v2 file was authentic;
                    # move it to the DEK.
                    self._write_pod_creds(cred_path, json.dumps(data).encode())
                    logger.info("Sealed pod_creds.json under the vault key")
            elif sealer is not None:
                # Plaintext credentials are not trusted once the data dir is sealed.
                raise ValueError("unsealed pod_creds.json refused")
            else:
                data = raw  # v1 plaintext: migrate immediately
                _v1_keys = ("css_url", "client_id", "client_secret", "pod_url", "webid")
                plaintext = json.dumps({k: data[k] for k in _v1_keys if k in data}).encode()
                self._write_pod_creds(cred_path, plaintext)
                logger.info("Migrated pod_creds.json v1→v2 (encrypted)")
        from .css_setup import build_dpop_client
        from .css_auth import CssClientCredentials
        creds = CssClientCredentials(
            css_base_url=data["css_url"],
            client_id=data["client_id"],
            client_secret=data["client_secret"],
            identity_key=self.agent.identity_key,
        )
        pod_url = data["pod_url"]
        webid = data["webid"]
        client = build_dpop_client(creds, pod_url)
        self.own_pod_clients[webid] = (creds, client)   # R90 A: our own pod client
        self._pod_url = pod_url
        self._pod_webid = webid
        logger.info(f"Auto-reconnected pod from stored credentials: {pod_url}")
        self._rehydrate_relationships(client)
        return creds, pod_url, webid

    async def _setup_pod_connection(self) -> None:
        """If CSS credentials are configured, connect to the Solid Pod at startup."""
        try:
            result = await asyncio.get_event_loop().run_in_executor(
                None, self._reconnect_stored_pod_sync
            )
            if result:
                await self._restore_revocations_from_pod()
                await self._restore_relationships_from_pod()
                await self._restore_dms_from_pod()
                await self._restore_local_dms_from_pod()
                await self._restore_read_positions_from_pod()
                await self._restore_verifications_from_pod()
                await self._restore_peer_gateways_from_pod()
                await self._restore_rooms_from_pod()
                await self._ensure_pod_room_containers()
                await self._restore_devices_from_pod()
                await self._restore_push_subscriptions_from_pod()
                await self._flush_pending_pod_ops()
                asyncio.create_task(self._run_pod_backfill())
                return
        except Exception as exc:
            logger.warning(f"Stored pod reconnect failed: {exc}")
            if self.config.db_path:
                from pathlib import Path
                cred_path = Path(self.config.db_path).parent / "pod_creds.json"
                cred_path.unlink(missing_ok=True)

        if not (self.config.css_url and self.config.css_email and self.config.css_password):
            return
        logger.info(f"Connecting to Solid Pod at {self.config.css_url} ...")
        try:
            await asyncio.get_event_loop().run_in_executor(
                None,
                self._connect_css_sync,
                self.config.css_url,
                self.config.css_email,
                self.config.css_password,
            )
            logger.info("Solid Pod connection established.")
            await self._restore_revocations_from_pod()
            await self._restore_relationships_from_pod()
            await self._restore_dms_from_pod()
            await self._restore_local_dms_from_pod()
            await self._restore_read_positions_from_pod()
            await self._restore_verifications_from_pod()
            await self._restore_peer_gateways_from_pod()
            await self._restore_rooms_from_pod()
            await self._ensure_pod_room_containers()
            await self._restore_devices_from_pod()
            await self._restore_push_subscriptions_from_pod()
            await self._flush_pending_pod_ops()
            asyncio.create_task(self._run_pod_backfill())
        except Exception as exc:
            logger.warning(f"Could not connect to Solid Pod at startup: {exc}")

        self._pod_available = bool(self._pod_url)
        try:
            from .solid_migration import migration_store, current_auth_mode
            migration_store.set_auth_mode(current_auth_mode())
        except Exception:
            pass

    async def _pod_health_check(self):
        """Lightweight liveness check: HEAD on pod root.

        Returns
        -------
        True
            Pod is reachable and responding normally.
        "auth_expired"
            Pod returned 401 or 403 — credentials need refresh.
        False
            Pod is unreachable or returned a 5xx error.
        """
        if not self._pod_url:
            return False
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.head(self._pod_url)
                if r.status_code in (401, 403):
                    return "auth_expired"
                return r.status_code < 500
        except Exception:
            return False

    async def _pod_watchdog(self) -> None:
        """Background task: monitors pod reachability and reconnects on failure."""
        if not self._pod_url and not (
            self.config.css_url and self.config.css_email and self.config.css_password
        ):
            return

        backoff = 60.0
        MAX_BACKOFF = 300.0

        while True:
            await asyncio.sleep(backoff)

            health = await self._pod_health_check()
            if health is True:
                if not self._pod_available:
                    self._pod_available = True
                    logger.info("Pod reconnected — broadcasting pod_status available=true")
                    await self.broadcast({"type": "pod_status", "available": True})
                backoff = 60.0
                continue

            # Auth expired: reconnect immediately without incrementing backoff
            if health == "auth_expired":
                logger.info("Pod credentials expired — attempting immediate re-auth …")
                try:
                    await self._setup_pod_connection()
                    if self._pod_available:
                        # R13.2: broadcast restored so client can dismiss warning
                        await self.broadcast({"type": "pod_auth_restored"})
                        await self.broadcast({"type": "pod_status", "available": True})
                    else:
                        await self.broadcast({
                            "type": "pod_auth_error",
                            "message": "Pod credentials expired — re-enter in Settings",
                        })
                except Exception as exc:
                    logger.warning(f"Pod re-auth failed: {exc}")
                    await self.broadcast({
                        "type": "pod_auth_error",
                        "message": "Pod credentials expired — re-enter in Settings",
                    })
                continue

            if self._pod_available:
                self._pod_available = False
                logger.warning("Pod unreachable — broadcasting pod_status available=false")
                await self.broadcast({"type": "pod_status", "available": False})

            logger.info(f"Attempting pod reconnect (backoff={backoff:.0f}s) …")
            try:
                await self._setup_pod_connection()
                if self._pod_available:
                    await self.broadcast({"type": "pod_status", "available": True})
                    backoff = 60.0
                    continue
            except Exception as exc:
                logger.warning(f"Pod reconnect attempt failed: {exc}")

            backoff = min(backoff * 2, MAX_BACKOFF)

    def _gateway_http_url(self) -> str:
        """Return the HTTP base URL for this gateway's /relay endpoint.

        Invite links, room links and the Proxion address all derive from this,
        so it prefers a URL other people can reach: an explicit
        PROXION_HTTP_PUBLIC_URL, then an http(s) public_url (the app tunnel or a
        UPnP mapping, both of which forward to the HTTP port), then host:port.
        A ws(s):// public_url names the websocket port and is not used here."""
        if self.config.http_public_url:
            return self.config.http_public_url.rstrip("/")
        pub = (self.config.public_url or "").strip().rstrip("/")
        if pub.startswith(("https://", "http://")):
            # UPnP reports http://; a gateway that terminates TLS answers https.
            if pub.startswith("http://") and self.config.ssl_certfile and self.config.ssl_keyfile:
                pub = "https://" + pub[len("http://"):]
            return pub
        return self._gateway_local_http_url()

    def _gateway_local_http_url(self) -> str:
        """The HTTP base URL on this machine (host:port), ignoring public URLs."""
        if self.config.http_port:
            scheme = "https" if (self.config.ssl_certfile and self.config.ssl_keyfile) else "http"
            host = self.config.host if self.config.host != "0.0.0.0" else "127.0.0.1"
            return f"{scheme}://{host}:{self.config.http_port}"
        return ""

    def _is_own_http_url(self, url: str) -> bool:
        """True when *url* names this gateway: its current public HTTP URL, its
        local host:port (links minted before a tunnel came up) or its WS URL."""
        u = (url or "").replace("wss://", "https://").replace("ws://", "http://").rstrip("/")
        if not u:
            return False
        own = {self._gateway_http_url(), self._gateway_local_http_url(), self._ws_public_url()}
        return u in {o.replace("wss://", "https://").replace("ws://", "http://").rstrip("/")
                     for o in own if o}

    # ── Outbound relay queue ─────────────────────────────────────────────────
    #
    # A relay that could not be delivered is stored in pending_relays and retried
    # until its expires_at. Each retry re-signs it with a fresh transport
    # timestamp and nonce (the receiver only accepts signatures made in the last
    # few minutes) and keeps the original message timestamp as data. Queue-only
    # bookkeeping rides in the stored payload under "_q_" keys and is stripped
    # before sending: _q_sender is the local account to tell about the outcome,
    # _q_seal asks for the payload to be sealed to the peer gateway at send time.

    def _relay_queue_lock(self) -> asyncio.Lock:
        lock = self.__dict__.get("_relay_q_lock")
        if lock is None:
            lock = asyncio.Lock()
            self.__dict__["_relay_q_lock"] = lock
        return lock

    def _queued_relay_sender(self, payload: dict) -> str:
        """The local identity to notify about a queued relay's outcome."""
        if "_q_sender" in payload:
            return str(payload.get("_q_sender") or "")
        # Rows queued before the sender was stored. A from_webid equal to our own
        # gateway did would reach every local socket (_sockets_for fallback), so
        # only a distinct identity is notified.
        sender = payload.get("from_webid", "") or ""
        try:
            if sender and sender == self._own_gateway_did():
                return ""
        except Exception:
            pass
        return sender

    def _with_gateway_url_claim(self, p: dict) -> dict:
        """*p* plus a signed claim of our gateway URL, for a payload about to be
        sealed. Only sealed payloads carry it: older receivers reject unknown
        top-level relay fields but never check the fields inside a seal."""
        own = self._own_gateway_did()
        url = p.get("origin_gateway_url") or ""
        if not url or p.get("from_webid") != own:
            return p
        from .relay import sign_gateway_url_claim
        return {**p, **sign_gateway_url_claim(self.agent.identity_key, own, url)}

    def _resign_queued_relay(self, p: dict) -> dict:
        """Re-sign a queued relay this gateway signed, so it verifies now."""
        from .relay import sign_relay_envelope, sign_relay_message
        import secrets as _sec
        own = self._own_gateway_did()
        now = datetime.now(timezone.utc)
        now_iso = now.isoformat()
        if p.get("relay_sig_did"):
            # Envelope-signed (DM/room secondary ops, room messages): relay_ts is
            # the transport timestamp already, so a fresh one is compatible with
            # every receiver.
            if p["relay_sig_did"] != own:
                return p
            p.pop("signature", None)
            p["relay_ts"] = now_iso
            p["relay_nonce"] = _sec.token_hex(8)
            p["signature"] = sign_relay_envelope(self.agent.identity_key, p)
            return p
        if not (p.get("signature") and p.get("from_webid") == own and p.get("timestamp")):
            return p
        try:
            signed_at = datetime.fromisoformat(
                str(p.get("relay_ts") or p["timestamp"]).replace("Z", "+00:00"))
            age = (now - signed_at).total_seconds()
        except Exception:
            age = float("inf")
        if 0 <= age < _RESIGN_AFTER_SECONDS:
            # Still inside the receiver's window: send it as first signed, which
            # older receivers (no relay_ts support) also accept.
            return p
        nonce = _sec.token_hex(8)
        p["relay_nonce"] = nonce
        p["relay_ts"] = now_iso
        p["signature"] = sign_relay_message(
            self.agent.identity_key, own, p.get("to_webid", ""), p.get("message_id", ""),
            p.get("content", ""), p["timestamp"], nonce,
            sender_webid=p.get("sender_webid", ""),
            message_scope=p.get("message_scope", ""),
            relay_ts=now_iso,
        )
        return p

    def _queued_relay_inner(self, stored: dict) -> dict:
        """A stored relay's payload, without queue bookkeeping, re-signed so it
        verifies now. This is what a PXE1 envelope carries (sealed at send time
        with the peer's then current inbound key)."""
        p = {k: v for k, v in stored.items() if not k.startswith("_q_")}
        try:
            p = self._resign_queued_relay(p)
        except Exception:
            logger.debug("re-signing queued relay failed", exc_info=True)
        return p

    def _prepare_queued_relay(self, stored: dict, inner: Optional[dict] = None) -> dict:
        """The legacy wire payload for a stored relay (a peer that never
        advertised PXE): re-signed, and sealed to the peer gateway's
        discovery seal key if asked (``_q_seal``)."""
        p = self._queued_relay_inner(stored) if inner is None else inner
        if stored.get("_q_seal"):
            peer = p.get("to_webid", "")
            pub = self._resolve_peer_x25519_pub(peer) if peer else None
            if pub:
                try:
                    from .sealed_relay import seal_relay_payload as _seal
                    p = self._with_gateway_url_claim(p)
                    p = {
                        "content_type": "sealed_dm",
                        "to_webid": peer,
                        "message_id": p.get("message_id", ""),
                        "timestamp": p.get("timestamp", ""),
                        "relay_nonce": p.get("relay_nonce", ""),
                        "sealed_payload": _seal(p, pub),
                    }
                except Exception as _se:
                    logger.debug("sealing queued relay failed, sending signed plaintext: %s", _se)
        return p

    async def _fail_queued_relay(self, relay: dict, why: str) -> None:
        """Mark a queued relay failed for good and tell its sender (relay_expired)."""
        self._store.mark_relay_permanently_failed(relay["id"])
        logger.warning("Relay %s expired before delivery (%s)", relay["id"], why)
        try:
            stored = json.loads(relay["payload_json"])
            self._store.append_relay_delivery_event(
                relay["id"], stored.get("to_webid", "") or "", "expired")
            sender = self._queued_relay_sender(stored)
            if sender:
                await self._send_to_identity(sender, json.dumps({
                    "type": "relay_expired",
                    "message_id": relay["id"],
                }), exact=True)
        except Exception:
            pass

    async def _expire_stale_relays(self) -> None:
        """Fail relays that passed their expiry while still queued and tell each
        sender (relay_expired), so their message stops showing as queued."""
        for relay in self._store.take_expired_relays():
            logger.warning("Relay %s expired before delivery", relay["id"])
            try:
                stored = json.loads(relay["payload_json"])
                if stored.get("content_type") == "friend_request":
                    await self._friend_request_undeliverable(stored, "expired")
                    continue
                self._store.append_relay_delivery_event(
                    relay["id"], stored.get("to_webid", "") or "", "expired")
                sender = self._queued_relay_sender(stored)
                if sender:
                    await self._send_to_identity(sender, json.dumps({
                        "type": "relay_expired",
                        "message_id": relay["id"],
                    }), exact=True)
            except Exception:
                pass

    async def _attempt_queued_invite_decline(self, relay: dict, stored: dict) -> bool:
        """Retry a queued friend-request decline to the requester's gateway,
        signed afresh so the receiver's timestamp window still accepts it."""
        try:
            delivered = await self._send_to_peer(
                str(stored.get("to_webid") or ""), relay["to_gateway_url"], "/invite/decline",
                self._signed_invite_decline(str(stored.get("invitation_id") or "")))
        except Exception:
            delivered = False
        if delivered:
            self._store.mark_relay_delivered(relay["id"])
        else:
            self._store.increment_relay_attempt(relay["id"])
        return delivered

    async def _attempt_queued_invite_withdraw(self, relay: dict, stored: dict) -> bool:
        """Retry a queued friend-request withdrawal to the target's gateway,
        signed afresh like a queued decline."""
        try:
            delivered = await self._send_to_peer(
                str(stored.get("to_webid") or ""), relay["to_gateway_url"], "/invite/withdraw",
                self._signed_invite_withdraw(str(stored.get("invitation_id") or "")))
        except Exception:
            delivered = False
        if delivered:
            self._store.mark_relay_delivered(relay["id"])
        else:
            self._store.increment_relay_attempt(relay["id"])
        return delivered

    async def _friend_request_undeliverable(self, stored: dict, reason: str) -> None:
        """A queued friend request expired or was refused: it is over, and the
        sender's "waiting to deliver" entry goes."""
        invitation_id = str(stored.get("invitation_id") or "")
        if not invitation_id:
            return
        row = self._store.get_pending_invite_row(invitation_id)
        if not row or row.get("status") != "pending":
            return
        self._store.mark_invite_status(invitation_id, reason)
        sender = self._store.get_pending_invite_sender(invitation_id) or ""
        await self._send_to_identity(sender or self._own_gateway_did(), json.dumps({
            "type": "friend_request_failed",
            "invitation_id": invitation_id,
            "reason": reason,
        }))

    async def _attempt_queued_friend_request(self, relay: dict, stored: dict) -> bool:
        """Deliver a friend request that was queued because the target gateway
        was down. True once the peer has it (or it no longer needs sending)."""
        invitation_id = str(stored.get("invitation_id") or "")
        row = self._store.get_pending_invite_row(invitation_id) if invitation_id else None
        if not row or row.get("status") != "pending" or not isinstance(stored.get("invite"), dict):
            # Withdrawn, answered or settled meanwhile: nothing left to send.
            self._store.mark_relay_delivered(relay["id"])
            return True
        from . import network as _net
        try:
            status = await self._send_to_peer_status(
                str(stored.get("to_webid") or ""), relay["to_gateway_url"], "/invite", stored["invite"],
                legacy_post=lambda url, body: _net.async_safe_post_status(url, body))
        except Exception:
            status = None
        # 409 is the peer saying it already has this request (an earlier try
        # reached it but the answer was lost).
        if status is not None and (200 <= status < 300 or status == 409):
            self._store.mark_relay_delivered(relay["id"])
            sender = self._store.get_pending_invite_sender(invitation_id) or ""
            await self._send_to_identity(sender or self._own_gateway_did(), json.dumps({
                "type": "friend_request_delivered",
                "invitation_id": invitation_id,
            }))
            return True
        if status is not None and 400 <= status < 500 and status != 429:
            # Their gateway answered and refused it: retrying will not help.
            self._store.mark_relay_permanently_failed(relay["id"])
            await self._friend_request_undeliverable(stored, "failed")
            return True
        self._store.increment_relay_attempt(relay["id"])
        return False

    async def _attempt_pending_relay(self, relay: dict) -> bool:
        """Try one queued relay now. Returns True when it was delivered."""
        try:
            stored = json.loads(relay["payload_json"])
        except Exception:
            stored = {}
        if stored.get("content_type") == "invite_decline":
            return await self._attempt_queued_invite_decline(relay, stored)
        if stored.get("content_type") == "invite_withdraw":
            return await self._attempt_queued_invite_withdraw(relay, stored)
        if stored.get("content_type") == "friend_request":
            return await self._attempt_queued_friend_request(relay, stored)
        sender = self._queued_relay_sender(stored)
        peer_did = stored.get("to_webid", "") or ""
        # The row keeps the inner payload and its route (/relay unless the row
        # says otherwise), never a sealed box: each try seals afresh, so a
        # retry after an epoch change uses the peer's current inbound key.
        route = stored.get("_q_route") or "/relay"
        try:
            inner = self._queued_relay_inner(stored)
            # R38: when direct delivery fails, the sealed relay-node mailbox
            # (works when the recipient gateway is unreachable / behind CGNAT).
            delivered = await self._send_to_peer(
                peer_did, relay["to_gateway_url"], route, inner,
                legacy_payload=(lambda: self._prepare_queued_relay(stored, inner)) if route == "/relay" else None,
                mailbox=True)
        except Exception:
            logger.debug("queued relay %s failed", relay.get("id"), exc_info=True)
            delivered = False

        if delivered:
            self._store.mark_relay_delivered(relay["id"])
            try:
                self._store.append_relay_delivery_event(relay["id"], peer_did, "delivered")
            except Exception:
                pass
            logger.info("Pending relay %s delivered on retry", relay["id"])
            # R9.4.1: notify the sender (only their sockets) of delivery
            if sender:
                try:
                    await self._send_to_identity(sender, json.dumps({
                        "type": "relay_delivered",
                        "message_id": relay["id"],
                    }))
                except Exception:
                    pass
        else:
            try:
                self._store.append_relay_delivery_event(relay["id"], peer_did, "failed")
            except Exception:
                pass
            self._store.increment_relay_attempt(relay["id"])
        return delivered

    async def _relay_retry_pass(self) -> None:
        """One pass over the outbound relay queue."""
        import random as _random
        SEVEN_DAYS = 7 * 24 * 3600
        async with self._relay_queue_lock():
            await self._flush_friend_acceptances()
            await self._expire_stale_relays()
            self._store.prune_finished_relays()
            pending = self._store.get_pending_relays(limit=50)
            now = time.time()
            reachable: set = set()
            for relay in pending:
                # Rows from before expires_at existed (0) still expire after 7 days.
                if not relay.get("expires_at") and now - relay.get("created_at", now) > SEVEN_DAYS:
                    await self._fail_queued_relay(relay, "7 days")
                    continue
                url = relay["to_gateway_url"]
                if url not in reachable:
                    # R9.3.1: exponential backoff, capped at 1 hour, with jitter.
                    # Retries continue until expires_at; a peer that comes back is
                    # flushed promptly through _note_peer_contact.
                    attempt = relay["attempt_count"]
                    last = relay["last_attempt_at"] or 0.0
                    next_delay = min(30 * (2 ** min(attempt, 10)), 3600)
                    next_delay *= _random.uniform(0.75, 1.25)
                    if (now - last) < next_delay:
                        continue
                try:
                    if await self._attempt_pending_relay(relay):
                        # Peer is back: the rest of its queue goes now, not after
                        # each row's own backoff.
                        reachable.add(url)
                except Exception:
                    logger.warning("Retrying relay %s failed", relay.get("id"), exc_info=True)

    async def _relay_retry_loop(self) -> None:
        """Background task: retry pending outbound relays with exponential backoff.

        Relays are retried until their expires_at (then relay_expired goes to the
        sender), not for a fixed number of attempts. A failing pass (for example
        "database is locked") is logged and retried; it must not end the task,
        since the gateway shuts down when a background task dies.
        """
        if not self._store:
            return
        failures = 0
        while True:
            await asyncio.sleep(30)
            try:
                await self._relay_retry_pass()
                failures = 0
            except Exception as exc:
                failures += 1
                logger.warning("Relay retry pass failed (%s), will retry", exc)
                await asyncio.sleep(min(30 * (2 ** min(failures, 5)), 600))

    def _note_peer_contact(self, did: str = "", gateway_url: str = "") -> None:
        """A peer gateway answered or sent us a verified relay: deliver anything
        queued for it now instead of waiting out each row's backoff."""
        if not getattr(self, "_store", None):
            return
        url = _norm_gateway_url(gateway_url)
        key = f"{did}|{url}"
        if key == "|":
            return
        kicks = self.__dict__.setdefault("_relay_kick_at", {})
        now = time.monotonic()
        if now - kicks.get(key, -1e9) < _PEER_FLUSH_MIN_INTERVAL:
            return
        if len(kicks) > 1024:
            kicks.clear()
        kicks[key] = now
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        loop.create_task(self._flush_relays_to_peer(did, url))

    async def _flush_relays_to_peer(self, did: str, url: str) -> None:
        try:
            async with self._relay_queue_lock():
                rows = [
                    r for r in self._store.get_pending_relays(limit=200)
                    if (did and r.get("to_webid") == did)
                    or (url and _norm_gateway_url(r.get("to_gateway_url", "")) == url)
                ]
                for relay in rows:
                    if not await self._attempt_pending_relay(relay):
                        break  # gone again; the retry loop takes over
        except Exception as exc:
            logger.warning("Flushing queued relays to %s failed: %s", url or did, exc)

    # ── Polling ──────────────────────────────────────────────────────────────

    async def trigger_poll(self):
        """Trigger an immediate poll (used by push notifications)."""
        await self.do_poll()

    def _pod_entry_recipients(self, entry) -> list:
        """The local identities a polled pod entry belongs to.

        dm  -> the account owning the relationship cert (R53's owner column).
        room-> the room's member identities (offline ones are a no-op send;
               remote members are served by their own gateways' polls).
        []  -> caller falls back to broadcast — single-user-safe (older
               relationship rows lack an owner), and the one case where
               broadcast == correct delivery.
        """
        try:
            if not self._store:
                return []
            source = getattr(entry, "source", "")
            if source == "dm":
                cert_id = getattr(entry.cert, "certificate_id", "") or ""
                owner = self._store.get_relationship_owner_by_cert_id(cert_id) if cert_id else ""
                return [owner] if owner else []
            if source == "room":
                room_id = getattr(entry, "thread_id", "") or ""
                return self._store.get_room_members(room_id) if room_id else []
        except Exception:
            pass
        return []

    async def do_poll(self):
        """Internal polling logic."""
        try:
            from .federation import RelationshipCertificate
            rel_pairs = [
                (cert, client)
                for cert, client in self.dm_clients.values()
                if isinstance(cert, RelationshipCertificate)
            ]
            # Pod reads go through a blocking HTTP client: off the event loop,
            # so sockets keep being served while a slow pod answers.
            new_entries = await asyncio.to_thread(
                poll_inbox,
                self.agent,
                rel_pairs,
                list(self.room_memberships.values()),
                since=self.read_state.get_last_poll_time() if self.read_state else None,
            )

            known_names = {}
            for webid, info in self.identity_cache.items():
                if "display_name" in info:
                    known_names[info["display_name"]] = webid

            for entry in new_entries:
                msg_id = entry.message.message_id
                # Per-owner + canonicalized (R90 B): from_pub_hex is a pubkey hex; derive
                # the local owner of the relationship with that sender and normalize forms.
                _from = entry.message.from_pub_hex
                _owner = ""
                try:
                    _owner = self._store.get_relationship_owner(self._canonical_block_id(_from)) or "" if self._store else ""
                except Exception:
                    pass
                if self._is_blocked_for(_owner, _from):
                    continue

                if self.read_state and self.read_state.is_seen(msg_id):
                    continue
                if self.read_state:
                    self.read_state.mark_seen(msg_id)

                self.message_cache.append(entry)  # deque(maxlen=2000) auto-evicts oldest

                if self._store and getattr(entry, "source", None) == "dm":
                    try:
                        ts_iso = datetime.fromtimestamp(entry.message.timestamp, tz=timezone.utc).isoformat()
                        thread_id = getattr(entry.cert, "certificate_id", None) or msg_id
                        self._store.save_message(
                            message_id=msg_id,
                            thread_id=thread_id,
                            thread_type="dm",
                            from_webid=entry.message.from_pub_hex,
                            from_display_name=None,
                            content=entry.message.content,
                            timestamp=ts_iso,
                            seq_num=seq_int(getattr(entry.message, "seq_num", None) or 0),
                            prev_hash=str(getattr(entry.message, "prev_hash", None) or ""),
                        )
                    except Exception as exc:
                        logger.debug(f"Could not persist pod DM message: {exc}")

                # Scope polled entries to their participants (a DM's owner, a
                # room's members) instead of every session on the gateway; fall
                # back to broadcast only when the entry can't be attributed
                # (older ownerless relationship rows — single-user-safe).
                _event = self._entry_to_event(entry, entry.source, known_names)
                _recips = self._pod_entry_recipients(entry)
                if _recips:
                    _payload = json.dumps(_event)
                    for _r in set(_recips):
                        await self._send_to_identity(_r, _payload)
                else:
                    await self.broadcast(_event)

                from .linkpreview import extract_urls
                if self._link_previews_enabled and extract_urls(entry.message.content):
                    asyncio.create_task(self.process_link_previews(
                        entry.message.content, entry.source,
                        entry.message.message_id, recipients=_recips))

            if new_entries and self.read_state:
                latest_ts = max(e.message.timestamp for e in new_entries)
                self.read_state.set_last_poll_time(datetime.fromtimestamp(latest_ts, tz=timezone.utc))

            await self._poll_handshake_completions()
        except Exception as exc:
            logger.error(f"Error in do_poll: {exc}")

    def _get_store(self):
        """Return SolidStore if a pod client is available, else a no-op MemoryStore."""
        _pc_entry = self._any_pod_client_entry()
        if _pc_entry:
            _, pod_client = _pc_entry
            from .solid_store import SolidStore
            return SolidStore(pod_client)
        from .store import MemoryStore
        return MemoryStore()

    async def _poll_handshake_completions(self):
        """Check for inbound acceptances and certificates; finalize if found."""
        if not self._store:
            return
        store = self._get_store()

        try:
            from . import handshake
            from .federation import FederationInvite

            # The store reads and writes the pod with a blocking client: off the loop.
            acceptances = await asyncio.to_thread(handshake.receive_acceptances, self.agent.store_key, store)
            for acceptance, valid in acceptances:
                if not valid:
                    continue
                invite_dict = self._store.get_pending_invite(acceptance.invitation_id)
                if not invite_dict:
                    continue
                try:
                    original_invite = FederationInvite.from_dict(invite_dict)
                except Exception:
                    continue
                try:
                    cert = handshake.finalize_handshake(
                        acceptance, original_invite, self.agent.identity_key
                    )
                except Exception:
                    continue
                try:
                    peer_store_pub = bytes.fromhex(acceptance.responder["store_key"])
                    await asyncio.to_thread(handshake.send_certificate, cert, peer_store_pub, store)
                except Exception:
                    pass
                try:
                    peer_did = pub_key_to_did(bytes.fromhex(cert.subject))
                    self._store.save_relationship(cert.to_dict(), peer_did=peer_did)
                    self._store.mark_invite_status(acceptance.invitation_id, "finalized")
                    asyncio.create_task(self._sync_cert_to_pod(cert.to_dict()))
                except Exception:
                    pass
                try:
                    pod_client = None
                    if self._pod_webid and self._pod_webid in self.own_pod_clients:
                        _, pod_client = self.own_pod_clients[self._pod_webid]
                    if pod_client and cert.certificate_id:
                        self.dm_clients[cert.certificate_id] = (cert, pod_client)
                except Exception as exc:
                    logger.warning(f"Could not wire outbound cert into dm_clients: {exc}")
                await self.broadcast({
                    "type": "relationship_established",
                    "certificate_id": cert.certificate_id,
                    "peer_did": peer_did if 'peer_did' in locals() else None,
                })

            certs = await asyncio.to_thread(handshake.receive_certificates, self.agent.store_key, store)
            owner_pub_hex = self.agent.identity_pub_bytes.hex()
            from .federation import cert_authorizes_owner
            from .handshake import _ed25519_verify
            for cert, valid in certs:
                if not valid:
                    continue
                # `valid` only proves the ISSUER signed the cert; anyone who knows
                # our store pubkey can seal a signed cert into our mailbox naming us
                # as subject. The stored row IS the authorization, so require the
                # durable SUBJECT counter-signature by this owner's key (R113): only
                # the real owner, having accepted the invite, could have produced it.
                # An unsolicited self-signed cert naming us as subject now fails here.
                if not cert_authorizes_owner(cert, owner_pub_hex, _ed25519_verify):
                    logger.warning(
                        "_poll_handshake_completions: rejected inbound cert %s — "
                        "owner is not a consenting party (missing subject consent)",
                        cert.certificate_id,
                    )
                    continue
                # A revoked certificate_id must stay revoked. save_relationship is
                # INSERT OR REPLACE, so re-delivering a cert under a revoked id would
                # clear the revoked flag and resurrect the relationship (FIND-3).
                if self._store and self._store.relationship_is_revoked(cert.certificate_id):
                    logger.warning(
                        "_poll_handshake_completions: rejected inbound cert %s — "
                        "certificate_id is revoked (resurrection attempt)",
                        cert.certificate_id,
                    )
                    continue
                # When THIS owner is the subject, require the cert-bound (v2) subject
                # consent for a freshly network-delivered cert. The legacy pair-only
                # consent authorizes any cert with the same pair, so a retained old
                # signature could otherwise be re-attached to a fresh cert and replayed
                # here; a peer on the current protocol always issues v2. verify_mutual
                # keeps the legacy fallback for stored/restore/import paths, so this does
                # not break already-established relationships. (FIND-3)
                if cert.subject == owner_pub_hex and (cert.consent_version or 1) < 2:
                    logger.warning(
                        "_poll_handshake_completions: rejected inbound cert %s — "
                        "legacy subject consent not accepted for a network-delivered "
                        "owner-as-subject cert",
                        cert.certificate_id,
                    )
                    continue
                try:
                    peer_did = pub_key_to_did(bytes.fromhex(cert.issuer))
                    self._store.save_relationship(cert.to_dict(), peer_did=peer_did)
                    asyncio.create_task(self._sync_cert_to_pod(cert.to_dict()))
                    try:
                        pod_client = None
                        if self._pod_webid and self._pod_webid in self.own_pod_clients:
                            _, pod_client = self.own_pod_clients[self._pod_webid]
                        if pod_client and cert.certificate_id:
                            self.dm_clients[cert.certificate_id] = (cert, pod_client)
                    except Exception as exc:
                        logger.warning(f"Could not wire inbound cert into dm_clients: {exc}")
                    await self.broadcast({
                        "type": "relationship_established",
                        "certificate_id": cert.certificate_id,
                        "peer_did": peer_did,
                    })
                except Exception as exc:
                    logger.warning(f"Failed to process inbound certificate: {exc}")

            if self._store:
                warn_threshold = int(time.time()) + 7 * 86400
                for cert_dict in self._store.list_relationships():
                    expires_at = cert_dict.get("expires_at", 0)
                    if 0 < expires_at < warn_threshold:
                        await self.broadcast({
                            "type": "cert_expiring_soon",
                            "certificate_id": cert_dict.get("certificate_id") or cert_dict.get("id"),
                            "peer_did": cert_dict.get("peer_did"),
                            "expires_at": expires_at,
                        })
        except Exception as exc:
            logger.debug(f"Error in _poll_handshake_completions: {exc}")

    async def poll_loop(self):
        """Standard polling loop with exponential backoff on persistent errors.

        Respects ``PROXION_SOLID_NOTIFS_MODE``:
        - ``sdk``: SDK-based push notifications (not yet fully implemented;
          falls back to polling and records the fallback reason).
        - ``auto`` (default): try SDK, fall back to polling on error.
        - ``legacy``: polling only.

        Skips the poll while no WebSocket clients are connected, and starts
        polling within about a second of the first client connecting.
        """
        import os as _os_nm
        notifs_mode = _os_nm.environ.get("PROXION_SOLID_NOTIFS_MODE", "auto")
        if notifs_mode == "sdk":
            try:
                from .solid_migration import migration_store
                migration_store.record_notifs_fallback("sdk_not_implemented")
            except Exception:
                pass
            logger.warning(
                "PROXION_SOLID_NOTIFS_MODE=sdk requested but SDK notifications not fully "
                "implemented; falling back to polling (SOLID_NOT_SUPPORTED)"
            )

        backoff = self.config.poll_interval
        max_backoff = 120.0
        _IDLE_CHECK = 1.0
        while not self._stop_event.is_set():
            if not self.clients:
                # Re-check often: a 30 minute sleep here meant a client that
                # connected just after startup got no pod poll for 30 minutes.
                try:
                    await asyncio.wait_for(self._stop_event.wait(), timeout=_IDLE_CHECK)
                except asyncio.TimeoutError:
                    pass
                continue
            try:
                await self.do_poll()
                backoff = self.config.poll_interval
            except Exception as exc:
                logger.warning(f"poll_loop unhandled error: {exc}")
                backoff = min(backoff * 2, max_backoff)
            await asyncio.sleep(backoff)

    async def flush_loop(self):
        """Periodically try to send queued messages."""
        while not self._stop_event.is_set():
            try:
                # Each queued item is a blocking pod write; keep them off the loop.
                await asyncio.get_running_loop().run_in_executor(None, self._flush_outbox_once)
            except Exception as exc:
                # One bad pass (e.g. "database is locked") must not end the task:
                # the gateway shuts down when a background task dies.
                logger.warning("flush_loop pass failed (%s), will retry", exc)
            await asyncio.sleep(60.0)

    def _flush_outbox_once(self) -> None:
        items = self.outbox.get_items()
        if items:
            logger.info(f"Flush loop: {len(items)} items pending")
            for item in items:
                client = None
                if item.target_cert_id and item.target_cert_id in self.dm_clients:
                    _, client = self.dm_clients[item.target_cert_id]
                elif item.room_id and item.room_id in self.room_memberships:
                    _, client = self.room_memberships[item.room_id]

                if client:
                    try:
                        from .messaging import send as msend
                        msend(item.message, client)
                        self.outbox.remove(item.item_id)
                        logger.info(f"Flushed message {item.item_id}")
                    except Exception as e:
                        logger.debug(f"Flush failed for {item.item_id}: {e}")

    # ── Pod room helpers ─────────────────────────────────────────────────────

    def _disappear_cutoff_iso(self, thread_id: str, is_dm: bool) -> Optional[str]:
        """Return the ISO cutoff for a thread's disappearing-message timer, or None.

        Re-import must never resurrect a message that has already expired: the
        expiry sweep deletes the local row and best-effort deletes the pod object,
        but a pod delete can fail (pod unreachable), leaving an orphan a later
        backfill/restore would re-import with no cutoff. Skipping anything older
        than this cutoff makes resurrection impossible even if the pod object
        survives."""
        if not self._store:
            return None
        ms = 0
        try:
            if is_dm:
                ms = self._store.get_dm_disappear_timer(thread_id) or 0
                if not ms:
                    ms = getattr(self, "_dm_disappear_timers", {}).get(thread_id, 0) or 0
            else:
                ms = self._store.get_room_disappear_timer(thread_id) or 0
                if not ms:
                    ms = getattr(self, "_room_disappear_timers", {}).get(thread_id, 0) or 0
        except Exception:
            ms = 0
        if not ms or ms <= 0:
            return None
        # Clamp + overflow-guard via the shared helper so a poisoned timer row
        # cannot raise OverflowError here (which would abort a backfill/restore).
        from ._gateway_rooms import _disappear_cutoff
        return _disappear_cutoff(ms)

    async def _backfill_rooms_from_pod(self, room_ids: list) -> None:
        """Pull pod room history into SQLite cache for a list of room_ids."""
        client = self._pod_client()
        if not client or not self._store:
            return
        from .pod_room_store import PodRoomStore
        store = PodRoomStore(client)
        loop = asyncio.get_event_loop()
        # The pod poll keeps rooms in step once a client is connected, so a
        # room only needs this cold-cache pull once per process, not on every
        # register. Files whose message is already cached are not fetched.
        done = self.__dict__.setdefault("_pod_backfilled_rooms", set())
        local = self._store

        def _cached(mid: str) -> bool:
            return local.get_message(mid) is not None

        for room_id in room_ids:
            if room_id in done:
                continue
            done.add(room_id)
            _cutoff = self._disappear_cutoff_iso(room_id, is_dm=False)
            _since = self._disappear_since_iso(room_id)
            # R13: retry logic with 3 attempts and 2s backoff
            for _attempt in range(3):
                try:
                    msgs = await loop.run_in_executor(
                        None, functools.partial(store.read_messages, room_id, skip_message=_cached))
                    for m in msgs:
                        message_id = m["message_id"]
                        # R13: deduplication — skip if already exists
                        if self._store.get_message(message_id):
                            continue
                        # F5: do not resurrect an expired disappearing message.
                        if _cutoff and _since <= (m.get("timestamp") or "") < _cutoff:
                            continue
                        try:
                            self._store.save_message(
                                message_id, room_id, "room",
                                m.get("from_webid", ""), m.get("from_display_name"),
                                m.get("content", ""), m.get("timestamp", ""),
                                reply_to_id=m.get("reply_to_id"),
                                seq_num=seq_int(m.get("seq_num") or 0),
                                prev_hash=str(m.get("prev_hash") or ""),
                            )
                        except Exception:
                            pass
                    break
                except Exception as exc:
                    if _attempt == 2:
                        done.discard(room_id)  # try again on the next register
                        logger.warning("_backfill_rooms_from_pod failed after 3 attempts: %s", exc)
                    else:
                        await asyncio.sleep(2)

    async def _restore_relationships_from_pod(self) -> None:
        """Pull relationship certs from pod into SQLite and dm_clients.

        Pod path: stash://pod/relationships/{cert_id}.json
        Ensures the contact graph survives a SQLite cold start or DID rotation.
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()
        container = "stash://pod/relationships/"
        try:
            member_uris = await loop.run_in_executor(None, client.list, container)
        except Exception as exc:
            logger.debug("_restore_relationships_from_pod: list failed: %s", exc)
            return

        known_ids = {r.get("certificate_id") for r in self._store.list_relationships()}
        restored = 0
        for uri in member_uris:
            if not uri.endswith(".json"):
                continue
            try:
                raw = await loop.run_in_executor(None, client.get, uri)
                cert_dict = json.loads(raw.decode("utf-8"))
                cert_id = cert_dict.get("certificate_id")
                if not cert_id or cert_id in known_ids:
                    continue
                # Do not resurrect a revoked contact. A revoked cert still lives on
                # the pod (still owner-signed) and is absent from list_relationships
                # (revoked=0 filter), so save_relationship (INSERT OR REPLACE) would
                # otherwise clear its revoked flag. The durable revocation authority
                # — the revocations table + relationships.revoked column, hydrated
                # from the pod tombstones by _restore_revocations_from_pod, which
                # runs first — wins over the pod cert copy.
                _cert_peer = cert_dict.get("peer_did") or ""
                if (self._store.is_cert_revoked(cert_id)
                        or self._store.relationship_is_revoked(cert_id)
                        or (_cert_peer and self._store.is_revoked(_cert_peer))
                        or (_cert_peer and _cert_peer in self._revoked_dids)):
                    logger.info(
                        "_restore_relationships_from_pod: skipped revoked cert %s", cert_id
                    )
                    continue
                from .federation import RelationshipCertificate as _RC, cert_authorizes_owner
                from .handshake import _ed25519_verify
                cert = _RC.from_dict(cert_dict)
                # The stored row IS the authorization, so require owner consent
                # before trusting pod contents (which any writer to the container
                # could have added). Owner-as-issuer: issuer signature suffices.
                # Owner-as-subject: require the durable subject counter-signature
                # by the owner's own key (R113) — an issuer-only cert naming us as
                # subject is refused.
                owner_pub_hex = self.agent.identity_pub_bytes.hex()
                if not cert_authorizes_owner(cert, owner_pub_hex, _ed25519_verify):
                    logger.warning(
                        "_restore_relationships_from_pod: rejected cert %s — "
                        "owner is not a consenting party (missing/invalid signature)",
                        cert_id,
                    )
                    continue
                peer_pub = cert.subject if cert.issuer == owner_pub_hex else cert.issuer
                peer_did = None
                if peer_pub:
                    peer_did = pub_key_to_did(bytes.fromhex(peer_pub))
                # peer_did is only known after parsing the cert, so re-check the
                # revocation authority against it (a peer_did tombstone / DID
                # rotation) before re-importing.
                if peer_did and (self._store.is_revoked(peer_did)
                                 or peer_did in self._revoked_dids):
                    logger.info(
                        "_restore_relationships_from_pod: skipped cert %s for revoked peer",
                        cert_id,
                    )
                    continue
                self._store.save_relationship(cert_dict, peer_did=peer_did)
                if cert_id not in self.dm_clients:
                    self.dm_clients[cert_id] = (cert, client)
                known_ids.add(cert_id)
                restored += 1
            except Exception as exc:
                logger.debug("_restore_relationships_from_pod: failed for %s: %s", uri, exc)

        if restored:
            logger.info("_restore_relationships_from_pod: restored %d cert(s) from pod", restored)

    async def _restore_dms_from_pod(self) -> None:
        """Pull DM message history from the pod into SQLite for all known relationships.

        Calls messaging.receive() for each RelationshipCertificate in dm_clients and
        saves any messages not yet in SQLite. This is the pod→SQLite mirror step for DMs.
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        from .messaging import receive as _msg_receive
        from .federation import RelationshipCertificate as _RC2
        loop = asyncio.get_event_loop()

        certs = [
            cert for cert, _ in self.dm_clients.values()
            if isinstance(cert, _RC2)
        ]
        if not certs:
            return

        restored = 0
        for cert in certs:
            try:
                _cutoff = self._disappear_cutoff_iso(cert.certificate_id, is_dm=True)
                _since = self._disappear_since_iso(cert.certificate_id)
                messages = await loop.run_in_executor(None, _msg_receive, cert, client)
                for msg in messages:
                    if self._store.get_message(msg.message_id):
                        continue
                    ts_iso = datetime.fromtimestamp(msg.timestamp, tz=timezone.utc).isoformat()
                    # F5: do not resurrect an expired disappearing message.
                    if _cutoff and _since <= ts_iso < _cutoff:
                        continue
                    try:
                        self._store.save_message(
                            message_id=msg.message_id,
                            thread_id=cert.certificate_id,
                            thread_type="dm",
                            from_webid=msg.from_pub_hex,
                            from_display_name=None,
                            content=msg.content,
                            timestamp=ts_iso,
                            seq_num=seq_int(msg.seq_num or 0),
                            prev_hash=str(msg.prev_hash or ""),
                        )
                        restored += 1
                    except Exception:
                        pass
            except Exception as exc:
                logger.debug("_restore_dms_from_pod: failed for cert %s: %s",
                             cert.certificate_id[:8], exc)

        if restored:
            logger.info("_restore_dms_from_pod: restored %d DM message(s) from pod", restored)

    async def _sync_cert_to_pod(self, cert_dict: dict) -> None:
        """Write a relationship cert to the pod for durability.

        Pod path: stash://pod/relationships/{cert_id}.json
        Call fire-and-forget via asyncio.create_task() alongside save_relationship().
        """
        client = self._pod_client()
        if not client:
            return
        cert_id = cert_dict.get("certificate_id")
        if not cert_id:
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                uri = f"stash://pod/relationships/{cert_id}.json"
                data = json.dumps(cert_dict).encode("utf-8")
                await loop.run_in_executor(
                    None, lambda: client.put(uri, data, content_type="application/json")
                )
            except Exception as exc:
                logger.debug("_sync_cert_to_pod failed for %s: %s", cert_id[:8], exc)

    async def _sync_revocation_to_pod(self, cert_id: str, peer_did: str) -> None:
        """Write a revocation tombstone to the pod so a revoked contact stays
        revoked across a SQLite cold start or DID rotation.

        Pod path: stash://pod/revocations/{cert_id}.json
        This tombstone is the durable authority consulted first on restore
        (_restore_revocations_from_pod, before relationships). A tombstone only
        ever removes access, so a lost write fails safe; it is still recorded as
        a pending pod op and retried so the harasser-resurrection case is closed.
        """
        if not cert_id:
            return
        uri = f"stash://pod/revocations/{cert_id}.json"
        record = {
            "cert_id": cert_id,
            "peer_did": peer_did or "",
            "revoked_at": time.time(),
        }
        body = json.dumps(record)
        client = self._pod_client()
        if not client:
            if self._store:
                self._store.record_pending_pod_op(uri, "put", body)
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                await loop.run_in_executor(
                    None,
                    lambda: client.put(uri, body.encode("utf-8"),
                                       content_type="application/json"),
                )
                if self._store:
                    self._store.clear_pending_pod_op(uri)
            except Exception as exc:
                logger.debug("_sync_revocation_to_pod failed for %s: %s", cert_id[:8], exc)
                if self._store:
                    self._store.record_pending_pod_op(uri, "put", body)

    async def _delete_revocation_tombstones_from_pod(self, cert_ids: list) -> None:
        """Remove contact revocation tombstones after the owner re-added the
        contact. A delete that cannot land now is queued and retried, and
        _restore_revocations_from_pod skips a tombstone with a queued delete."""
        client = self._pod_client()
        for cert_id in cert_ids:
            if not cert_id or cert_id.startswith("device:"):
                continue
            uri = f"stash://pod/revocations/{cert_id}.json"
            if not client:
                if self._store:
                    self._store.record_pending_pod_op(uri, "delete")
                continue
            async with self._pod_sync_sem:
                try:
                    loop = asyncio.get_event_loop()
                    from .solid_client import SolidError
                    def _del(u=uri):
                        try:
                            client.delete(u)
                        except SolidError as e:
                            if e.status_code != 404:
                                raise
                    await loop.run_in_executor(None, _del)
                    if self._store:
                        self._store.clear_pending_pod_op(uri)
                except Exception as exc:
                    logger.debug("_delete_revocation_tombstones_from_pod failed [%s]: %s", cert_id[:8], exc)
                    if self._store:
                        self._store.record_pending_pod_op(uri, "delete")

    async def _restore_revocations_from_pod(self) -> None:
        """Pull revocation tombstones from the pod into the local revocations
        table + relationships.revoked column + in-memory set BEFORE relationships
        are restored, so a revoked contact is never re-imported on a SQLite cold
        start or DID rotation. The pod tombstone is the durable authority.

        Pod path: stash://pod/revocations/{cert_id}.json
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()
        try:
            member_uris = await loop.run_in_executor(
                None, client.list, "stash://pod/revocations/"
            )
        except Exception as exc:
            logger.debug("_restore_revocations_from_pod: list failed: %s", exc)
            return
        # A tombstone with a queued delete belongs to a contact the owner re-added.
        pending_delete_uris = {
            op.get("uri", "") for op in self._store.list_pending_pod_ops()
            if op.get("op") == "delete"
        }
        restored = 0
        for uri in member_uris:
            if not uri.endswith(".json") or uri in pending_delete_uris:
                continue
            try:
                raw = await loop.run_in_executor(None, client.get, uri)
                rec = json.loads(raw.decode("utf-8"))
                cert_id = rec.get("cert_id", "")
                peer_did = rec.get("peer_did", "")
                if not cert_id and not peer_did:
                    continue
                self._store.mark_revoked(cert_id or "", peer_did or "")
                if cert_id:
                    self._store.revoke_relationship(cert_id)
                if peer_did:
                    self._store.revoke_relationships_for_peer(peer_did)
                    _rev_at = rec.get("revoked_at")
                    if isinstance(_rev_at, (int, float)):
                        self._store.cancel_pending_invites_for_peer(
                            peer_did, created_before=_rev_at)
                    self._revoked_dids.add(peer_did)
                restored += 1
            except Exception as exc:
                logger.debug("_restore_revocations_from_pod: failed for %s: %s", uri, exc)
        if restored:
            logger.info(
                "_restore_revocations_from_pod: restored %d revocation(s) from pod", restored
            )

    async def _flush_pending_pod_ops(self) -> None:
        """Reattempt pod writes/deletes queued while the pod was unreachable or
        errored, so a failed device delete or revocation tombstone is not lost to
        resurrection on the next reconnect."""
        client = self._pod_client()
        if not client or not self._store or getattr(self, "_pod_flush_running", False):
            return
        self._pod_flush_running = True
        try:
            await self._flush_pending_pod_ops_once(client)
        finally:
            self._pod_flush_running = False

    def _kick_pod_flush(self) -> None:
        """A pod write just landed: if writes were queued while it was down,
        send them now instead of at the next reconnect."""
        if getattr(self, "_pod_ops_queued", False) and not getattr(self, "_pod_flush_running", False):
            self._pod_ops_queued = False
            asyncio.create_task(self._flush_pending_pod_ops())

    def _queue_pod_put(self, uri: str, body: str) -> None:
        """Queue a pod write that failed, for _flush_pending_pod_ops.

        An edit of the same object queued meanwhile is folded into the body,
        so the write cannot undo it."""
        if self._store:
            pending = self._store.get_pending_pod_op(uri)
            if pending and pending.get("op") == "edit":
                body = _apply_pod_edit(body, pending.get("body")) or body
            self._store.record_pending_pod_op(uri, "put", body)
            self._pod_ops_queued = True

    def _queue_pod_edit(self, uri: str, fields: dict) -> None:
        """Queue an edit (fields to set on a JSON object on the pod).

        A queued write of the object takes the fields itself, a queued edit is
        merged with them (later wins), and a queued delete is left alone.
        Otherwise an "edit" op is queued, which the flush applies by
        read-modify-write."""
        if not self._store:
            return
        pending = self._store.get_pending_pod_op(uri)
        kind = (pending or {}).get("op")
        if kind == "delete":
            return
        if kind == "put":
            merged = _apply_pod_edit(pending.get("body"), json.dumps(fields))
            if merged is not None:
                self._store.record_pending_pod_op(uri, "put", merged,
                                                  pending.get("content_type") or "application/json")
                self._pod_ops_queued = True
                return
        if kind == "edit":
            merged = _apply_pod_edit(pending.get("body"), json.dumps(fields))
            if merged is not None:
                self._store.record_pending_pod_op(uri, "edit", merged)
                self._pod_ops_queued = True
                return
        self._store.record_pending_pod_op(uri, "edit", json.dumps(fields))
        self._pod_ops_queued = True

    async def _flush_pending_pod_ops_once(self, client) -> None:
        from .solid_client import SolidError
        loop = asyncio.get_event_loop()
        held_rooms = set()
        unreachable = 0
        for op in self._store.list_pending_pod_ops():
            uri = op.get("uri", "")
            kind = op.get("op", "")
            if not uri or not kind:
                continue
            if uri.startswith("stash://pod/rooms/") and self._room_pod_held(uri.split("/")[4]):
                held_rooms.add(uri.split("/")[4])
                continue  # waits for the room's ACL (_init_room_on_pod)
            async with self._pod_sync_sem:
                try:
                    if kind == "delete":
                        def _del(u=uri):
                            try:
                                client.delete(u)
                            except SolidError as e:
                                if e.status_code != 404:
                                    raise
                        await loop.run_in_executor(None, _del)
                    elif kind == "put":
                        body = (op.get("body") or "").encode("utf-8")
                        ctype = op.get("content_type") or "application/json"
                        await loop.run_in_executor(
                            None,
                            lambda u=uri, b=body, c=ctype: client.put(u, b, content_type=c),
                        )
                    elif kind == "edit":
                        def _edit(u=uri, fields=op.get("body") or ""):
                            try:
                                current = client.get(u)
                            except SolidError as e:
                                if e.status_code == 404:
                                    return  # never landed (or deleted): nothing to edit
                                raise
                            merged = _apply_pod_edit(current.decode("utf-8", errors="replace"), fields)
                            if merged is not None:
                                client.put(u, merged.encode("utf-8"), content_type="application/json")
                        await loop.run_in_executor(None, _edit)
                    else:
                        self._store.clear_pending_pod_op(uri)
                        continue
                    self._store.clear_pending_pod_op(uri)
                except Exception as exc:
                    logger.debug("_flush_pending_pod_ops: retry failed for %s: %s", uri, exc)
                    self._store.bump_pending_pod_op_attempt(uri)
                    self._pod_ops_queued = True
                    _status = getattr(exc, "status_code", None)
                    if isinstance(_status, int) and 400 <= _status < 500:
                        unreachable = 0
                        continue
                    unreachable += 1
                    if unreachable >= 3:
                        break  # the pod is still unreachable: keep the rest queued
                else:
                    unreachable = 0
        # Set the held rooms up again; each flushes its writes once it has its ACL.
        for room_id in held_rooms:
            room = self._local_rooms.get(room_id)
            if not room:
                # Left over from a room deleted while its pod setup was still
                # running: nothing of it may go to the pod now.
                prefix = f"stash://pod/rooms/{room_id}/"
                for op in self._store.list_pending_pod_ops():
                    if (op.get("uri") or "").startswith(prefix):
                        self._store.clear_pending_pod_op(op["uri"])
                continue
            asyncio.create_task(self._init_room_on_pod(
                room_id, room.get("name", ""), room.get("creator_webid", ""),
                code=room.get("code", ""), history_mode=room.get("history_mode", "none")))

    async def _sync_profile_to_pod(
        self, identity: str, display_name: str = "", x25519_pub: str = ""
    ) -> None:
        """Write the operator's own profile to the pod.

        Pod path: stash://pod/profile/me.json
        Provides a pod-durable record of identity and display name that survives
        SQLite cold starts. Called fire-and-forget after register.
        """
        client = self._pod_client()
        if not client:
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                profile: dict = {"identity": identity,
                                 "updated_at": datetime.now(timezone.utc).isoformat()}
                if display_name:
                    profile["display_name"] = display_name
                if x25519_pub:
                    profile["x25519_pub"] = x25519_pub
                data = json.dumps(profile).encode("utf-8")
                await loop.run_in_executor(
                    None, lambda: client.put(
                        "stash://pod/profile/me.json", data, content_type="application/json"
                    )
                )
            except Exception as exc:
                logger.debug("_sync_profile_to_pod failed: %s", exc)

    async def _sync_local_dm_to_pod(self, thread_id: str, message: dict) -> None:
        """Write a gateway-relayed (non-federated) DM message to the pod.

        Pod path: stash://pod/local_dms/{thread_key}/{message_id}.json
        thread_key is sha256(thread_id)[:16] to ensure path-safety.
        """
        client = self._pod_client()
        if not client:
            return
        message_id = message.get("message_id", "")
        if not message_id:
            return
        import hashlib as _hl
        thread_key = _hl.sha256(thread_id.encode()).hexdigest()[:16]
        payload = json.dumps({**message, "thread_id": thread_id}).encode("utf-8")
        uri = f"stash://pod/local_dms/{thread_key}/{message_id}.json"
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                await loop.run_in_executor(
                    None, lambda: client.put(uri, payload, content_type="application/json")
                )
                if self._store:
                    self._store.clear_pending_pod_op(uri)
            except Exception as exc:
                # Queued and retried when the pod is back (_flush_pending_pod_ops).
                logger.debug("_sync_local_dm_to_pod failed [%s]: %s", thread_id[:20], exc)
                self._queue_pod_put(uri, payload.decode("utf-8"))
                return
        self._kick_pod_flush()

    async def _delete_local_dm_on_pod(self, thread_id: str, message_id: str) -> None:
        """Remove a gateway-relayed DM message from the pod after expiry/delete.

        Mirrors _sync_local_dm_to_pod's path derivation so the object deleted is
        the one that was written:
        stash://pod/local_dms/{sha256(thread_id)[:16]}/{message_id}.json
        """
        client = self._pod_client()
        if not message_id:
            return False
        import hashlib as _hl
        thread_key = _hl.sha256(thread_id.encode()).hexdigest()[:16]
        uri = f"stash://pod/local_dms/{thread_key}/{message_id}.json"
        if self._store:
            # A write still queued from an outage must not bring it back.
            self._store.clear_pending_pod_op(uri)
        if not client:
            return False
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                from .solid_client import SolidError
                def _del() -> bool:
                    try:
                        client.delete(uri)
                    except SolidError as e:
                        # Already gone counts as deleted; other errors do not.
                        if e.status_code == 404:
                            return True
                        raise
                    return True
                return bool(await loop.run_in_executor(None, _del))
            except Exception as exc:
                logger.debug("_delete_local_dm_on_pod failed [%s/%s]: %s",
                             thread_id[:20], message_id, exc)
                return False

    async def _restore_local_dms_from_pod(self) -> None:
        """Pull gateway-relayed DM messages from pod into SQLite on cold start.

        Pod path: stash://pod/local_dms/{thread_key}/
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()
        try:
            thread_uris = await loop.run_in_executor(None, client.list, "stash://pod/local_dms/")
        except Exception as exc:
            logger.debug("_restore_local_dms_from_pod: list failed: %s", exc)
            return

        restored = 0
        for thread_uri in thread_uris:
            try:
                msg_uris = await loop.run_in_executor(None, client.list, thread_uri)
            except Exception:
                continue
            for uri in msg_uris:
                if not uri.endswith(".json"):
                    continue
                try:
                    raw = await loop.run_in_executor(None, client.get, uri)
                    msg = json.loads(raw.decode("utf-8"))
                    message_id = msg.get("message_id", "")
                    thread_id = msg.get("thread_id", "")
                    if not message_id or not thread_id:
                        continue
                    if self._store.get_message(message_id):
                        continue
                    self._store.save_message(
                        message_id=message_id,
                        thread_id=thread_id,
                        thread_type="dm",
                        from_webid=msg.get("from_webid", ""),
                        from_display_name=msg.get("from_display_name"),
                        content=msg.get("content", ""),
                        timestamp=msg.get("timestamp", ""),
                        reply_to_id=msg.get("reply_to_id"),
                        seq_num=seq_int(msg.get("seq_num") or 0),
                        prev_hash=str(msg.get("prev_hash") or ""),
                    )
                    restored += 1
                except Exception as exc:
                    logger.debug("_restore_local_dms_from_pod: failed for %s: %s", uri, exc)

        if restored:
            logger.info("_restore_local_dms_from_pod: restored %d local DM message(s) from pod", restored)

    async def _read_position_flush_loop(self) -> None:
        """Background task: flush dirty read positions to pod every 30 s."""
        while True:
            await asyncio.sleep(30)
            if not getattr(self, "_dirty_read_positions", None):
                continue
            try:
                await self._sync_read_positions_to_pod()
            except Exception as exc:
                logger.debug("_read_position_flush_loop error: %s", exc)

    async def _sync_read_positions_to_pod(self) -> None:
        """Write every read position to the pod as a single JSON document.

        Pod path: stash://pod/read_positions.json
        Format: { webid: { channel_id: ts, ... }, ... }

        The document is the whole backup, so it is rebuilt from what the pod
        already holds plus every SQLite row plus the dirty entries (latest
        timestamp wins). Writing only the dirty entries replaced the backup with
        whatever changed in the last 30 s.
        """
        dirty = getattr(self, "_dirty_read_positions", {})
        if not dirty:
            return
        client = self._pod_client()
        if not client:
            return
        # Snapshot + clear before the await so new dirty entries aren't lost
        snapshot = dict(dirty)
        dirty.clear()

        def _take(into: dict, webid, channel_id, ts) -> None:
            try:
                ts = float(ts)
            except (TypeError, ValueError):
                return
            if not isinstance(webid, str) or not isinstance(channel_id, str):
                return
            row = into.setdefault(webid, {})
            if ts > row.get(channel_id, float("-inf")):
                row[channel_id] = ts

        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                merged: dict = {}
                raw = b""
                try:
                    raw = await loop.run_in_executor(
                        None, client.get, "stash://pod/read_positions.json")
                except Exception as exc:
                    if getattr(exc, "status_code", None) != 404:
                        raise  # unreadable backup: retry later, never clobber it
                try:
                    existing = json.loads(raw.decode("utf-8")) if raw else {}
                except ValueError:
                    existing = {}  # a corrupt document is replaced
                if isinstance(existing, dict):
                    for webid, channels in existing.items():
                        if isinstance(channels, dict):
                            for channel_id, ts in channels.items():
                                _take(merged, webid, channel_id, ts)
                if self._store:
                    for webid, channels in self._store.get_every_last_read().items():
                        for channel_id, ts in channels.items():
                            _take(merged, webid, channel_id, ts)
                for (webid, channel_id), ts in snapshot.items():
                    _take(merged, webid, channel_id, ts)
                data = json.dumps(merged).encode("utf-8")
                await loop.run_in_executor(
                    None, lambda: client.put(
                        "stash://pod/read_positions.json", data, content_type="application/json"
                    )
                )
            except Exception as exc:
                # Restore dirty entries on failure so they're retried next cycle
                dirty.update(snapshot)
                logger.debug("_sync_read_positions_to_pod failed: %s", exc)

    async def _restore_read_positions_from_pod(self) -> None:
        """Pull last-read timestamps from pod into SQLite on cold start.

        Pod path: stash://pod/read_positions.json
        Only imports entries newer than what SQLite already has.
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()
        try:
            raw = await loop.run_in_executor(
                None, client.get, "stash://pod/read_positions.json"
            )
            data = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            logger.debug("_restore_read_positions_from_pod: %s", exc)
            return

        restored = 0
        for webid, channels in data.items():
            if not isinstance(channels, dict):
                continue
            for channel_id, ts in channels.items():
                try:
                    ts = float(ts)
                except (TypeError, ValueError):
                    continue
                current = self._store.get_last_read(webid, channel_id)
                if ts > current:
                    self._store.set_last_read_ts(webid, channel_id, ts)
                    restored += 1

        if restored:
            logger.info("_restore_read_positions_from_pod: restored %d read position(s)", restored)

    async def _sync_pin_to_pod(self, room_id: str, message_id: str, pinned_by: str,
                                content: str = "", pinned_at: float = 0.0) -> None:
        """Write a pin record to the pod.

        Pod path: stash://pod/rooms/{room_id}/pins/{message_id}.json
        """
        client = self._pod_client()
        if not client or not room_id or not message_id:
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                record = {
                    "room_id": room_id,
                    "message_id": message_id,
                    "pinned_by": pinned_by,
                    "content": content,
                    "pinned_at": pinned_at or time.time(),
                }
                data = json.dumps(record).encode("utf-8")
                uri = f"stash://pod/rooms/{room_id}/pins/{message_id}.json"
                await loop.run_in_executor(
                    None, lambda: client.put(uri, data, content_type="application/json")
                )
            except Exception as exc:
                logger.debug("_sync_pin_to_pod failed [%s/%s]: %s", room_id, message_id, exc)

    async def _delete_pin_from_pod(self, room_id: str, message_id: str) -> None:
        """Remove a pin record from the pod."""
        client = self._pod_client()
        if not client or not room_id or not message_id:
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                uri = f"stash://pod/rooms/{room_id}/pins/{message_id}.json"
                from .solid_client import SolidError
                def _del():
                    try:
                        client.delete(uri)
                    except SolidError as e:
                        if e.status_code != 404:
                            raise
                await loop.run_in_executor(None, _del)
            except Exception as exc:
                logger.debug("_delete_pin_from_pod failed [%s/%s]: %s", room_id, message_id, exc)

    async def _restore_room_pins_from_pod(self, room_id: str) -> None:
        """Pull pin records for a room from pod into SQLite.

        Pod path: stash://pod/rooms/{room_id}/pins/
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()
        container = f"stash://pod/rooms/{room_id}/pins/"
        try:
            member_uris = await loop.run_in_executor(None, client.list, container)
        except Exception:
            return  # container doesn't exist yet — not an error

        for uri in member_uris:
            if not uri.endswith(".json"):
                continue
            try:
                raw = await loop.run_in_executor(None, client.get, uri)
                pin = json.loads(raw.decode("utf-8"))
                message_id = pin.get("message_id", "")
                pinned_by = pin.get("pinned_by", "")
                content = pin.get("content", "")
                if not message_id:
                    continue
                # INSERT OR IGNORE — save_pin uses INSERT OR IGNORE so it's idempotent
                self._store.save_pin(room_id, message_id, pinned_by, content)
            except Exception as exc:
                logger.debug("_restore_room_pins_from_pod: failed for %s: %s", uri, exc)

    async def _sync_verification_to_pod(
        self, peer_webid: str, safety_numbers: str, verified_by: str
    ) -> None:
        """Write a contact verification record to the pod.

        Pod path: stash://pod/verifications/{peer_hash}.json
        peer_hash = sha256(peer_webid)[:24] to ensure path-safety.
        """
        client = self._pod_client()
        if not client or not peer_webid:
            return
        import hashlib as _hl
        peer_hash = _hl.sha256(peer_webid.encode()).hexdigest()[:24]
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                record = {
                    "peer_webid": peer_webid,
                    "safety_numbers": safety_numbers,
                    "verified_by": verified_by,
                    "verified_at": time.time(),
                }
                data = json.dumps(record).encode("utf-8")
                uri = f"stash://pod/verifications/{peer_hash}.json"
                await loop.run_in_executor(
                    None, lambda: client.put(uri, data, content_type="application/json")
                )
            except Exception as exc:
                logger.debug("_sync_verification_to_pod failed [%s]: %s", peer_webid[:20], exc)

    async def _restore_verifications_from_pod(self) -> None:
        """Pull contact verification records from pod into SQLite on cold start.

        Pod path: stash://pod/verifications/
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()
        try:
            member_uris = await loop.run_in_executor(None, client.list, "stash://pod/verifications/")
        except Exception as exc:
            logger.debug("_restore_verifications_from_pod: list failed: %s", exc)
            return

        restored = 0
        for uri in member_uris:
            if not uri.endswith(".json"):
                continue
            try:
                raw = await loop.run_in_executor(None, client.get, uri)
                rec = json.loads(raw.decode("utf-8"))
                peer_webid = rec.get("peer_webid", "")
                safety_numbers = rec.get("safety_numbers", "")
                verified_by = rec.get("verified_by", "")
                if not peer_webid or not safety_numbers:
                    continue
                existing = self._store.get_contact_verification(peer_webid)
                if existing:
                    continue
                self._store.save_contact_verification(peer_webid, safety_numbers, verified_by)
                restored += 1
            except Exception as exc:
                logger.debug("_restore_verifications_from_pod: failed for %s: %s", uri, exc)

        if restored:
            logger.info("_restore_verifications_from_pod: restored %d verification(s) from pod", restored)

    async def _sync_peer_gateway_to_pod(self, did: str, gateway_url: str) -> None:
        """Write a peer gateway URL to the pod for durability.

        Pod path: stash://pod/peer_gateways/{did_hash}.json
        did_hash = sha256(did)[:24]
        """
        client = self._pod_client()
        if not client or not did:
            return
        import hashlib as _hl
        did_hash = _hl.sha256(did.encode()).hexdigest()[:24]
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                record = {"did": did, "gateway_url": gateway_url, "updated_at": time.time()}
                data = json.dumps(record).encode("utf-8")
                uri = f"stash://pod/peer_gateways/{did_hash}.json"
                await loop.run_in_executor(
                    None, lambda: client.put(uri, data, content_type="application/json")
                )
            except Exception as exc:
                logger.debug("_sync_peer_gateway_to_pod failed [%s]: %s", did[:20], exc)

    async def _restore_peer_gateways_from_pod(self) -> None:
        """Pull peer gateway URLs from pod into SQLite on cold start.

        Pod path: stash://pod/peer_gateways/
        Pod values are lower-trust than existing SQLite pins — never override a pin.
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()
        try:
            member_uris = await loop.run_in_executor(
                None, client.list, "stash://pod/peer_gateways/"
            )
        except Exception as exc:
            logger.debug("_restore_peer_gateways_from_pod: list failed: %s", exc)
            return

        restored = 0
        for uri in member_uris:
            if not uri.endswith(".json"):
                continue
            try:
                raw = await loop.run_in_executor(None, client.get, uri)
                rec = json.loads(raw.decode("utf-8"))
                did = rec.get("did", "")
                gateway_url = rec.get("gateway_url", "")
                if not did or not gateway_url:
                    continue
                # Only restore if no existing pin — pod value is lower-trust
                pin = self._store.get_peer_gateway_pin(did)
                if pin is not None:
                    continue
                existing = self._store.get_peer_gateway(did)
                if existing:
                    continue
                self._store.save_peer_gateway(did, gateway_url)
                self._peer_gateway_urls[did] = gateway_url
                restored += 1
            except Exception as exc:
                logger.debug("_restore_peer_gateways_from_pod: failed for %s: %s", uri, exc)

        if restored:
            logger.info("_restore_peer_gateways_from_pod: restored %d peer gateway URL(s) from pod", restored)

    async def _restore_rooms_from_pod(self) -> None:
        """Pull room metadata from the pod into _local_rooms and SQLite.

        The pod is the durable source of truth. This runs at startup so that
        rooms are available even when the local SQLite mirror is cold or the
        operator's DID has rotated.
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        from .pod_room_store import PodRoomStore
        store = PodRoomStore(client)
        loop = asyncio.get_event_loop()
        try:
            room_ids = await loop.run_in_executor(None, store.list_room_ids)
        except Exception as exc:
            logger.warning("_restore_rooms_from_pod: failed to list rooms: %s", exc)
            return

        # A room deleted while its tombstone write is still queued must not be
        # restored from the stale room.json (the queue flushes after restore).
        queued_tombstones = {
            op.get("uri", "") for op in self._store.list_pending_pod_ops()
            if op.get("op") == "put" and '"deleted": true' in (op.get("body") or "")
        }
        restored = 0
        for room_id in room_ids:
            if room_id in self._local_rooms:
                continue
            try:
                if f"stash://pod/rooms/{room_id}/room.json" in queued_tombstones:
                    continue
                meta = await loop.run_in_executor(None, store.read_room_meta, room_id)
            except Exception as exc:
                logger.debug("_restore_rooms_from_pod: failed to read meta for %s: %s", room_id, exc)
                continue
            if not meta or meta.get("deleted") or meta.get("closed"):
                continue
            name = meta.get("name", room_id)
            code = meta.get("code", "")
            creator_webid = meta.get("creator_webid", "")
            history_mode = meta.get("history_mode", "none")
            invite_url = meta.get("invite_url", "")
            self._store.save_room(room_id, name, code, invite_url, history_mode, creator_webid)
            # Record the creator as a member, mirroring _hydrate_from_store. A
            # pod-restored room otherwise has an empty member set, which the relay
            # authz path treats as "no records" and would fail open on.
            if creator_webid and creator_webid not in self._store.get_room_members(room_id):
                self._store.add_room_member(room_id, creator_webid)
            # A client may have created or joined this room during the awaits
            # above. Overwriting the live entry with an empty member set + reset
            # creator drops connected members from broadcasts (D3), so merge into
            # the existing live entry rather than clobbering it: keep its members
            # set and a freshly-transferred creator, only filling gaps from meta.
            existing_live = self._local_rooms.get(room_id)
            if existing_live is not None:
                existing_live.setdefault("members", set())
                existing_live["name"] = existing_live.get("name") or name
                existing_live["code"] = existing_live.get("code") or code
                existing_live["invite_url"] = existing_live.get("invite_url") or invite_url
                existing_live["history_mode"] = existing_live.get("history_mode") or history_mode
                if not existing_live.get("creator_webid"):
                    existing_live["creator_webid"] = creator_webid
                if code:
                    self._room_codes.setdefault(code, room_id)
                asyncio.create_task(self._restore_room_pins_from_pod(room_id))
                restored += 1
                continue
            self._local_rooms[room_id] = {
                "name": name,
                "code": code,
                "invite_url": invite_url,
                "creator_webid": creator_webid,
                "history_mode": history_mode,
                "members": set(),
            }
            if code:
                self._room_codes[code] = room_id
            asyncio.create_task(self._restore_room_pins_from_pod(room_id))
            restored += 1

        if restored:
            logger.info("_restore_rooms_from_pod: restored %d room(s) from pod", restored)

    async def _ensure_pod_room_containers(self) -> None:
        """Create pod room.json for any local rooms not yet on the pod."""
        client = self._pod_client()
        if not client or not self._local_rooms:
            return
        from .pod_room_store import PodRoomStore
        store = PodRoomStore(client)
        loop = asyncio.get_event_loop()
        try:
            existing = await loop.run_in_executor(None, store.list_room_ids)
        except Exception:
            existing = []
        for room_id, room in list(self._local_rooms.items()):
            # A room whose ACL failed has a container but is still held.
            if room_id not in existing or self._room_pod_held(room_id):
                asyncio.create_task(self._init_room_on_pod(
                    room_id,
                    room["name"],
                    room.get("creator_webid", ""),
                    code=room.get("code", ""),
                    history_mode=room.get("history_mode", "none"),
                ))

    async def _sync_message_to_pod(
        self,
        pod_client,
        cert_dict: dict,
        content: str,
        message_id: str,
        from_webid: str,
    ) -> None:
        """Write a relay message to the pod for durability. Errors are swallowed."""
        async with self._pod_sync_sem:
            try:
                from .federation import RelationshipCertificate
                from .messaging import send_message
                cert = RelationshipCertificate.from_dict(cert_dict)
                loop = asyncio.get_event_loop()
                await loop.run_in_executor(
                    None,
                    send_message,
                    self.agent.identity_key,
                    cert,
                    content,
                    pod_client,
                )
            except Exception as exc:
                logger.warning("pod write-through failed: %s", exc)

    async def _sync_device_to_pod(
        self, device_id: str, owner_webid: str, device_pub_b64: str,
        attestation_b64: str, is_primary: bool = False,
        attest_timestamp: float = 0.0,
    ) -> None:
        """Write a device registration to the pod.

        Pod path: stash://pod/devices/{device_id}.json

        The attestation's signed timestamp is stored (registered_at is a plain
        wall-clock stamp that cannot re-verify the signature), so a cold-start
        restore can re-run verify_device_attestation before trusting the record.
        """
        client = self._pod_client()
        if not client or not device_id or not owner_webid:
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                record = {
                    "device_id": device_id,
                    "owner_webid": owner_webid,
                    "device_pub_b64": device_pub_b64,
                    "attestation_b64": attestation_b64,
                    "is_primary": is_primary,
                    "attest_timestamp": attest_timestamp,
                    "registered_at": time.time(),
                }
                data = json.dumps(record).encode("utf-8")
                uri = f"stash://pod/devices/{device_id}.json"
                await loop.run_in_executor(
                    None, lambda: client.put(uri, data, content_type="application/json")
                )
            except Exception as exc:
                logger.debug("_sync_device_to_pod failed [%s]: %s", device_id[:16], exc)

    async def _delete_device_from_pod(self, device_id: str) -> None:
        """Remove a device registration from the pod.

        A delete that cannot be attempted or that fails is queued as a durable
        pending pod op and retried on the next reconnect rather than swallowed:
        a device left on the pod would otherwise be resurrected by
        _restore_devices_from_pod (which also skips ids with a queued delete).
        """
        if not device_id:
            return
        uri = f"stash://pod/devices/{device_id}.json"
        client = self._pod_client()
        if not client:
            if self._store:
                self._store.record_pending_pod_op(uri, "delete")
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                from .solid_client import SolidError
                def _del():
                    try:
                        client.delete(uri)
                    except SolidError as e:
                        if e.status_code != 404:
                            raise
                await loop.run_in_executor(None, _del)
                if self._store:
                    self._store.clear_pending_pod_op(uri)
            except Exception as exc:
                logger.debug("_delete_device_from_pod failed [%s]: %s", device_id[:16], exc)
                if self._store:
                    self._store.record_pending_pod_op(uri, "delete")

    async def _restore_devices_from_pod(self) -> None:
        """Pull device registrations from pod into SQLite on cold start.

        Pod path: stash://pod/devices/
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        from .device_registry import verify_device_attestation
        loop = asyncio.get_event_loop()
        try:
            member_uris = await loop.run_in_executor(None, client.list, "stash://pod/devices/")
        except Exception as exc:
            logger.debug("_restore_devices_from_pod: list failed: %s", exc)
            return

        # A device with a queued pod delete was unregistered locally but the
        # delete has not yet landed on the pod; do not re-register it (A3).
        pending_delete_uris = {
            op.get("uri", "") for op in self._store.list_pending_pod_ops()
            if op.get("op") == "delete"
        }

        restored = 0
        for uri in member_uris:
            if not uri.endswith(".json"):
                continue
            if uri in pending_delete_uris:
                continue
            try:
                raw = await loop.run_in_executor(None, client.get, uri)
                rec = json.loads(raw.decode("utf-8"))
                device_id = rec.get("device_id", "")
                owner_webid = rec.get("owner_webid", "")
                device_pub_b64 = rec.get("device_pub_b64", "")
                attestation_b64 = rec.get("attestation_b64", "")
                if not device_id or not owner_webid:
                    continue
                existing = self._store.get_device(device_id)
                if existing:
                    continue
                # D1: only restore a roster entry whose attestation still verifies
                # against its signed timestamp, so a tampered or unverifiable pod
                # record cannot mint a device row on cold start. Records written
                # before attest_timestamp was stored are not restorable and are
                # skipped rather than trusted blindly.
                attest_ts = rec.get("attest_timestamp", 0)
                if not attest_ts or not verify_device_attestation(
                    device_pub_b64, owner_webid, device_id,
                    float(attest_ts), attestation_b64,
                ):
                    logger.warning(
                        "_restore_devices_from_pod: skipped %s — attestation not verifiable",
                        device_id[:16],
                    )
                    continue
                self._store.register_device(device_id, owner_webid, device_pub_b64, attestation_b64)
                restored += 1
            except Exception as exc:
                logger.debug("_restore_devices_from_pod: failed for %s: %s", uri, exc)

        if restored:
            logger.info("_restore_devices_from_pod: restored %d device(s) from pod", restored)

    async def _sync_push_subscription_to_pod(
        self, subscription_id: str, owner_webid: str,
        endpoint: str, p256dh_b64: str, auth_b64: str
    ) -> None:
        """Write a push subscription to the pod.

        Pod path: stash://pod/push/{subscription_id}.json
        """
        client = self._pod_client()
        if not client or not subscription_id or not owner_webid:
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                record = {
                    "subscription_id": subscription_id,
                    "owner_webid": owner_webid,
                    "endpoint": endpoint,
                    "p256dh_b64": p256dh_b64,
                    "auth_b64": auth_b64,
                    "created_at": time.time(),
                }
                data = json.dumps(record).encode("utf-8")
                uri = f"stash://pod/push/{subscription_id}.json"
                await loop.run_in_executor(
                    None, lambda: client.put(uri, data, content_type="application/json")
                )
            except Exception as exc:
                logger.debug("_sync_push_subscription_to_pod failed [%s]: %s", subscription_id[:16], exc)

    async def _delete_push_subscription_from_pod(self, subscription_id: str) -> None:
        """Remove a push subscription from the pod."""
        client = self._pod_client()
        if not client or not subscription_id:
            return
        async with self._pod_sync_sem:
            try:
                loop = asyncio.get_event_loop()
                uri = f"stash://pod/push/{subscription_id}.json"
                from .solid_client import SolidError
                def _del():
                    try:
                        client.delete(uri)
                    except SolidError as e:
                        if e.status_code != 404:
                            raise
                await loop.run_in_executor(None, _del)
            except Exception as exc:
                logger.debug("_delete_push_subscription_from_pod failed [%s]: %s", subscription_id[:16], exc)

    async def _restore_push_subscriptions_from_pod(self) -> None:
        """Pull push subscriptions from pod into SQLite on cold start.

        Pod path: stash://pod/push/
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()
        try:
            member_uris = await loop.run_in_executor(None, client.list, "stash://pod/push/")
        except Exception as exc:
            logger.debug("_restore_push_subscriptions_from_pod: list failed: %s", exc)
            return

        restored = 0
        for uri in member_uris:
            if not uri.endswith(".json"):
                continue
            try:
                raw = await loop.run_in_executor(None, client.get, uri)
                rec = json.loads(raw.decode("utf-8"))
                subscription_id = rec.get("subscription_id", "")
                owner_webid = rec.get("owner_webid", "")
                endpoint = rec.get("endpoint", "")
                p256dh_b64 = rec.get("p256dh_b64", "")
                auth_b64 = rec.get("auth_b64", "")
                if not subscription_id or not owner_webid or not endpoint:
                    continue
                # A compromised pod is a second injection route for the push
                # endpoint, so re-validate it through the same SSRF check before
                # trusting a restored subscription.
                from .webpush import is_safe_push_endpoint
                if not is_safe_push_endpoint(endpoint):
                    logger.warning(
                        "_restore_push_subscriptions_from_pod: skipping unsafe endpoint for %s",
                        subscription_id[:16],
                    )
                    continue
                existing = self._store.get_push_subscriptions(owner_webid)
                if any(s.get("subscription_id") == subscription_id for s in existing):
                    continue
                self._store.save_push_subscription(subscription_id, owner_webid, endpoint, p256dh_b64, auth_b64)
                restored += 1
            except Exception as exc:
                logger.debug("_restore_push_subscriptions_from_pod: failed for %s: %s", uri, exc)

        if restored:
            logger.info("_restore_push_subscriptions_from_pod: restored %d push subscription(s) from pod", restored)

    async def _run_pod_backfill(self) -> None:
        """One-time migration: push pre-R25 SQLite data to pod.

        Gated by stash://pod/meta/migration_version.json — skips if version >= 26.
        All pod writes are fire-and-forget tasks so startup isn't blocked.
        """
        client = self._pod_client()
        if not client or not self._store:
            return
        loop = asyncio.get_event_loop()

        # Check migration marker
        try:
            raw = await loop.run_in_executor(None, client.get, "stash://pod/meta/migration_version.json")
            marker = json.loads(raw.decode("utf-8"))
            if int(marker.get("version", 0)) >= 26:
                return
        except Exception:
            pass  # Marker missing — proceed with backfill

        logger.info("_run_pod_backfill: starting pre-R25 data backfill")

        # Backfill relationship certs
        try:
            for cert_dict in self._store.list_relationships():
                asyncio.create_task(self._sync_cert_to_pod(cert_dict))
        except Exception as exc:
            logger.debug("_run_pod_backfill: cert backfill error: %s", exc)

        # Backfill contact verifications
        if self._pod_webid:
            try:
                for v in self._store.list_contact_verifications(self._pod_webid):
                    peer_webid = v.get("peer_webid", "")
                    safety_numbers = v.get("safety_numbers", "")
                    verified_by = v.get("verified_by", "")
                    if peer_webid and safety_numbers:
                        asyncio.create_task(
                            self._sync_verification_to_pod(peer_webid, safety_numbers, verified_by)
                        )
            except Exception as exc:
                logger.debug("_run_pod_backfill: verification backfill error: %s", exc)

        # Backfill rooms (ensure pod containers exist for all local rooms)
        asyncio.create_task(self._ensure_pod_room_containers())

        # Write migration marker
        try:
            marker_data = json.dumps({
                "version": 26,
                "completed_at": time.time(),
            }).encode("utf-8")
            await loop.run_in_executor(
                None,
                lambda: client.put(
                    "stash://pod/meta/migration_version.json",
                    marker_data,
                    content_type="application/json",
                )
            )
            logger.info("_run_pod_backfill: migration marker written (version=26)")
        except Exception as exc:
            logger.debug("_run_pod_backfill: failed to write migration marker: %s", exc)

    # ── Inbox event conversion ───────────────────────────────────────────────

    def _entry_to_event(self, entry: InboxEntry, source: str, known_names: Optional[dict] = None) -> dict:
        """Convert InboxEntry to a broadcastable JSON event."""
        content = entry.message.content

        if is_encrypted(content):
            try:
                key = derive_message_key(entry.cert)
                content = decrypt_message(content, key)
            except Exception as exc:
                logger.warning(f"Failed to decrypt message {entry.message.message_id}: {exc}")
                content = "[Decryption Failed]"

        try:
            payload = json.loads(content)
            if isinstance(payload, dict) and "type" in payload:
                if payload["type"] in ["voice_invite", "voice_answer", "ice_candidate", "voice_hangup"]:
                    payload["source"] = source
                    payload["from_webid"] = entry.message.from_pub_hex
                    return payload

            if entry.message.message_type == "reaction":
                emoji = payload.get("emoji")
                target = payload.get("target")
                if emoji and target:
                    return {
                        "type": "reaction_added",
                        "thread_id": entry.thread_id if hasattr(entry, "thread_id") else "unknown",
                        "message_id": target,
                        "emoji": emoji,
                        "from_webid": entry.message.from_pub_hex,
                        "reaction_message_id": entry.message.message_id
                    }
        except Exception:
            pass

        info = self.identity_cache.get(entry.message.from_pub_hex, {
            "display_name": entry.message.from_pub_hex[:12],
            "avatar_b64": None
        })

        mentions = []
        if known_names:
            mentions = extract_mentions(content, known_names)

        return {
            "type": "message",
            "source": source,
            "thread_id": entry.thread_id if hasattr(entry, "thread_id") else "unknown",
            "from_webid": entry.message.from_pub_hex,
            "from_display_name": info.get("display_name"),
            "from_avatar_b64": info.get("avatar_b64"),
            "content": content,
            "timestamp": datetime.fromtimestamp(entry.message.timestamp, tz=timezone.utc).isoformat(),
            "message_id": entry.message.message_id,
            "reply_to_id": entry.message.reply_to_id,
            "mentions": mentions
        }

    async def _relay_room_message(self, gateway_url: str, room_id: str, event: dict) -> None:
        """Relay a room message to a federated peer gateway.

        Envelope-signed (R55): the full payload is bound to this gateway's identity
        key via ``relay_sig_did`` so the receiver can verify it wasn't tampered and
        bind ``from_webid`` to the signing gateway (see _relay_sender_gateway_ok)."""
        from .relay import sign_relay_envelope
        import secrets as _sec
        # relay_ts is when this gateway signs, not when the message was written:
        # a host forwarding an older (queued) message must still verify.
        ts = datetime.now(timezone.utc).isoformat()
        payload = {
            # Only fields the receiver's /relay allowlist accepts: the live event
            # also carries "type" and command flags, and any one of
            # them made the peer reject the whole message as unknown_relay_fields.
            # An empty reply_to_id is left out so a plain message stays readable
            # by peers that predate reply relaying.
            **{k: v for k, v in event.items() if k in _ROOM_RELAY_EVENT_FIELDS
               and not (k == "reply_to_id" and not v)},
            "content_type": "room_message",
            "room_id": room_id,
            "relay_nonce": _sec.token_hex(8),
            "relay_sig_did": self._own_gateway_did(),
            "relay_ts": ts,
            "origin_gateway_url": self._gateway_http_url(),
        }
        payload["signature"] = sign_relay_envelope(self.agent.identity_key, payload)
        await self._post_or_queue_relay(gateway_url, payload)

    async def _post_or_queue_relay(self, gateway_url: str, payload: dict) -> bool:
        """Send a signed relay (PXE1 to an upgraded peer, see _send_to_peer);
        queue it for retry if it changes stored state on the peer
        (_DURABLE_RELAY_TYPES) and the peer gateway did not take it. Other
        content types (presence, typing, voice, media control) travel with
        eph = 1: the peer may drop them when nobody can take them."""
        http_base = gateway_url.replace("wss://", "https://").replace("ws://", "http://")
        ct = payload.get("content_type", "")
        try:
            delivered = await self._send_to_peer(
                payload.get("to_webid", "") or "", http_base, "/relay", payload,
                eph=ct not in _DURABLE_RELAY_TYPES)
        except Exception as exc:
            logger.debug("relay to %s failed: %s", gateway_url, exc)
            delivered = False
        if delivered:
            self._note_peer_contact(payload.get("to_webid", "") or "", http_base)
            return True
        if ct in _DURABLE_RELAY_TYPES and getattr(self, "_store", None):
            import secrets as _sec
            relay_id = f"{ct}:{payload.get('relay_nonce') or _sec.token_hex(8)}"[:128]
            try:
                self._store.enqueue_relay(relay_id, payload.get("to_webid", "") or "",
                                          http_base, payload)
            except Exception:
                logger.warning("Could not queue %s relay for retry", ct, exc_info=True)
        return False

    async def _relay_ephemeral(self, gateway_url: str, payload: dict) -> bool:
        """POST a content_type event to a peer gateway. Presence, typing and voice
        are fire-and-forget; edits, deletes, reactions, pins, timers and room
        changes are queued for retry when the peer is down (_DURABLE_RELAY_TYPES).
        Returns True when the peer gateway took it.

        Signs the payload with this gateway's identity key (envelope signature over
        every field) so the receiver can prove which gateway originated it. Without
        this, a peer gateway could forge another gateway's ``from_webid`` on the
        unsigned ephemeral relays (the membership/relationship checks stop non-member
        injection but don't cryptographically bind the sender). Idempotent: skips
        re-signing if a ``signature`` is already present (e.g. relay retry)."""
        from .relay import sign_relay_envelope
        try:
            if "signature" not in payload and getattr(self, "agent", None) is not None:
                import secrets as _sec
                payload.setdefault("relay_sig_did", self._own_gateway_did())
                # Signed with the rest, so a contact can follow us to a new address.
                if not payload.get("origin_gateway_url") and self._gateway_http_url():
                    payload["origin_gateway_url"] = self._gateway_http_url()
                payload.setdefault("relay_ts", datetime.now(timezone.utc).isoformat())
                payload.setdefault("relay_nonce", _sec.token_hex(8))
                payload["signature"] = sign_relay_envelope(self.agent.identity_key, payload)
        except Exception:
            logger.debug("relay envelope signing failed", exc_info=True)
        return await self._post_or_queue_relay(gateway_url, payload)
