"""Room end-to-end encryption for a member client (the MCP agent), byte for
byte the format the web client writes: web/room-e2e.js (wraps and messages),
web/native-room-keys.js (key controls) and web/dmsig.js (signatures).

Only the member side is here. Rooms are keyed by their owner; this client asks
for keys, checks that they are signed by that owner, and keeps its own wraps.
"""

from __future__ import annotations

import base64
import json
import os

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA87PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA384
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .didkey import did_to_pub_key
from .pq_kem import kem1024_decapsulate, kem1024_encapsulate, kem1024_keypair

VERSION = 1
MESSAGE_PREFIX = "[proxion-room-e2e:v1]"
KEYREQ_PREFIX = "[proxion-room-keyreq:v1]"
KEYS_PREFIX = "[proxion-room-keys:v1]"
_PQ_CONTEXT = b"proxion-room-keys-v1"
_MAX_CONTROL = 32768
_MAX_CONTENT = 512 * 1024


class RoomKeyUnavailable(RuntimeError):
    """The room is encrypted and this device has no key for its current epoch."""


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64u(text, length: int | None = None) -> bytes | None:
    if not isinstance(text, str) or not text.replace("-", "").replace("_", "").isalnum():
        return None
    try:
        data = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except ValueError:
        return None
    return data if length is None or len(data) == length else None


def canonical(*fields: str) -> bytes:
    """Each field with a 4-byte big-endian length, joined by ``|``."""
    parts = [f.encode() for f in fields]
    return b"|".join(len(p).to_bytes(4, "big") + p for p in parts)


def js_json(value) -> str:
    """``JSON.stringify`` of plain data (strings, integers, lists, objects)."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _ordered(value):
    if isinstance(value, list):
        return [_ordered(v) for v in value]
    if isinstance(value, dict):
        # JavaScript sorts by UTF-16 code units.
        return {k: _ordered(value[k]) for k in sorted(value, key=lambda k: k.encode("utf-16-be"))}
    return value


def sign_proof(data: bytes, identity_key, did: str) -> str:
    return f"{did}|{base64.b64encode(identity_key.sign(data)).decode()}"


def verify_proof(data: bytes, proof) -> str | None:
    """The signer's did:key when ``proof`` is its signature over ``data``."""
    if not isinstance(proof, str) or "|" not in proof:
        return None
    did, sig = proof.split("|", 1)
    try:
        Ed25519PublicKey.from_public_bytes(did_to_pub_key(did)).verify(base64.b64decode(sig), data)
    except (InvalidSignature, ValueError):
        return None
    return did


def room_keys_bytes(record: dict) -> bytes:
    payload = {k: v for k, v in record.items() if k not in ("proof", "pq_sig", "pq_pub")}
    return canonical("proxion-room-keys-v1", js_json(_ordered(payload)))


def _hkdf(secret: bytes, salt: str, info: str) -> bytes:
    return HKDF(SHA384(), 32, salt=salt.encode(), info=info.encode()).derive(secret)


def _binding(room_id: str, epoch: int, device: str) -> str:
    return js_json(["proxion-room-key-v1", room_id, epoch, device])


def wrap_room_key(room_id: str, epoch: int, key: bytes, device: str, xwing_pub: bytes) -> dict:
    cipher_text, secret = kem1024_encapsulate(xwing_pub)
    binding, iv = _binding(room_id, epoch, device), os.urandom(12)
    kek = _hkdf(secret, binding, "proxion-room-key-wrap")
    return {"v": VERSION, "room": room_id, "epoch": epoch, "to": device, "kem": b64u(cipher_text),
            "iv": b64u(iv), "key": b64u(AESGCM(kek).encrypt(iv, key, binding.encode()))}


def unwrap_room_key(wrap, room_id: str, epoch: int, device: str, kem_seed: bytes) -> bytes | None:
    if not isinstance(wrap, dict) or (wrap.get("v"), wrap.get("room"), wrap.get("epoch"), wrap.get("to")) \
            != (VERSION, room_id, epoch, device):
        return None
    kem, iv, wrapped = unb64u(wrap.get("kem"), 1665), unb64u(wrap.get("iv"), 12), unb64u(wrap.get("key"), 48)
    if not (kem and iv and wrapped):
        return None
    binding = _binding(room_id, epoch, device)
    try:
        kek = _hkdf(kem1024_decapsulate(kem, kem_seed), binding, "proxion-room-key-wrap")
        return AESGCM(kek).decrypt(iv, wrapped, binding.encode())
    except (InvalidTag, ValueError):
        return None


def _message_aad(room_id: str, epoch: int, message_id: str, sender: str) -> bytes:
    return js_json(["proxion-room-msg-v1", room_id, epoch, message_id, sender]).encode()


def encrypt_message(room_id: str, epoch: int, key: bytes, message_id: str, sender: str, body) -> str:
    iv = os.urandom(12)
    ct = AESGCM(_hkdf(key, "proxion-room-msg-v1", room_id)).encrypt(
        iv, js_json(body).encode(), _message_aad(room_id, epoch, message_id, sender))
    return MESSAGE_PREFIX + js_json({"epoch": epoch, "iv": b64u(iv), "ct": b64u(ct)})


def _parse(content, prefix: str, limit: int) -> dict | None:
    if not isinstance(content, str) or not content.startswith(prefix) or len(content) > limit:
        return None
    try:
        value = json.loads(content[len(prefix):])
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _is_epoch(value) -> bool:
    return type(value) is int and 0 <= value < 2 ** 53


def parse_message(content) -> dict | None:
    value = _parse(content, MESSAGE_PREFIX, _MAX_CONTENT)
    if value is None or sorted(value) != ["ct", "epoch", "iv"] or not _is_epoch(value["epoch"]) \
            or not unb64u(value["iv"], 12) or not unb64u(value["ct"]):
        return None
    return value


def decrypt_message(content, room_id: str, message_id: str, sender: str, key: bytes):
    """The message body, or None for a wrong key or altered content."""
    value = parse_message(content)
    if value is None:
        return None
    try:
        plain = AESGCM(_hkdf(key, "proxion-room-msg-v1", room_id)).decrypt(
            unb64u(value["iv"], 12), unb64u(value["ct"]),
            _message_aad(room_id, value["epoch"], message_id, sender))
        return json.loads(plain)
    except (InvalidTag, ValueError):
        return None


def is_key_control(content) -> bool:
    return isinstance(content, str) and content.startswith((KEYREQ_PREFIX, KEYS_PREFIX))


class MemberRoomKeys:
    """This device's room keyrings, kept in an :class:`~.e2e_store.E2EStore`."""

    def __init__(self, store, identity_key, did: str, kem_seed: bytes):
        self._store, self._identity_key, self.did = store, identity_key, did
        self._kem_seed = kem_seed
        self.xwing_pub = b64u(kem1024_keypair(kem_seed)[0])

    def _state(self, room_id: str) -> dict | None:
        return self._store.get("room", room_id)

    def status(self, room_id: str) -> dict:
        state = self._state(room_id)
        if not state:
            return {"e2e": False, "ready": False}
        return {"e2e": True, "epoch": state["epoch"], "owner": state["owner"],
                "ready": str(state["epoch"]) in state["wraps"]}

    def keyreq_content(self, room_id: str) -> str:
        """Asks the room owner to wrap the key to this device (device == account)."""
        sig = sign_proof(canonical("proxion-device-kem-v2", self.did, self.xwing_pub),
                         self._identity_key, self.did)
        return KEYREQ_PREFIX + js_json({"v": VERSION, "room": room_id, "device": self.did,
                                        "xwing_pub": self.xwing_pub, "xwing_sig": sig,
                                        "device_certs": []})

    def receive(self, room_id: str, content: str, sender: str) -> bool:
        """Take in a key record. True when a wrap for this device was stored."""
        rec = _parse(content, KEYS_PREFIX, _MAX_CONTROL)
        if rec is None or rec.get("v") != VERSION or rec.get("room") != room_id \
                or not _is_epoch(rec.get("epoch")) or rec.get("history") not in ("from_join", "shared"):
            return False
        owner = rec.get("owner")
        if sender != owner or verify_proof(room_keys_bytes(rec), rec.get("proof")) != owner:
            return False
        state = self._state(room_id) or {"owner": owner, "epoch": rec["epoch"], "wraps": {}, "pq_pub": None}
        if state["owner"] != owner:
            return False
        # The owner's post-quantum key is pinned on first sight; afterwards a
        # record must carry its signature.
        pq_pub = state["pq_pub"] or rec.get("pq_pub")
        if pq_pub is not None or "pq_sig" in rec:
            pub, sig = unb64u(pq_pub, 2592), unb64u(rec.get("pq_sig"), 4627)
            if not (pub and sig):
                return False
            try:
                MLDSA87PublicKey.from_public_bytes(pub).verify(sig, room_keys_bytes(rec), _PQ_CONTEXT)
            except (InvalidSignature, ValueError):
                return False
            state["pq_pub"] = pq_pub
        state["epoch"] = max(state["epoch"], rec["epoch"])
        wraps = rec.get("wraps")
        mine = wraps.get(self.did) if isinstance(wraps, dict) else None
        stored = bool(mine) and unwrap_room_key(mine, room_id, rec["epoch"], self.did, self._kem_seed) is not None
        if stored:
            state["wraps"][str(rec["epoch"])] = mine
        self._store.put("room", room_id, state)
        return stored

    def _key(self, room_id: str, epoch: int) -> bytes | None:
        wrap = ((self._state(room_id) or {}).get("wraps") or {}).get(str(epoch))
        return unwrap_room_key(wrap, room_id, epoch, self.did, self._kem_seed) if wrap else None

    def seal(self, room_id: str, message_id: str, text: str) -> str:
        state = self._state(room_id)
        key = self._key(room_id, state["epoch"]) if state else None
        if key is None:
            raise RoomKeyUnavailable("room_key_unavailable")
        return encrypt_message(room_id, state["epoch"], key, message_id, self.did, {"text": text})

    def open(self, room_id: str, content: str, message_id: str, sender: str) -> str | None:
        """The text of a sealed message, or None when it cannot be read."""
        value = parse_message(content)
        key = self._key(room_id, value["epoch"]) if value else None
        body = decrypt_message(content, room_id, message_id, sender, key) if key else None
        text = body.get("text") if isinstance(body, dict) else None
        return text if isinstance(text, str) else None

    def forget(self, room_id: str) -> None:
        self._store.delete("room", room_id)
