"""The DM Double Ratchet of web/e2e.js, for a client that is not a browser.

X25519 with post-quantum (MLKEM1024-P384) handshake and ratchet steps. A session
is a plain JSON-safe dict. :func:`encrypt` and :func:`decrypt` return a new
session and never change the one passed in, so a failed message costs nothing.

``peer_pub`` is the contact's long-term X25519 key, from a source the caller
trusts (their signed envelope or published key). A session remembers it: when it
changes, the next message starts a new session.
"""

from __future__ import annotations

import copy
import hashlib
import hmac
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256, SHA384
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .pq_kem import kem1024_decapsulate, kem1024_encapsulate, kem1024_keypair
from .room_e2e import b64u, unb64u

VERSION = 2
MAX_SKIP = 20
MAX_SKIPPED_KEYS = 100
_CROSSED_SEEN_MAX = 64
_PQ_PUB, _PQ_CT = 1665, 1665


class RatchetError(ValueError):
    """The message cannot be read with this session."""


class StaleSessionError(RatchetError):
    """No session held here could have written the message."""


def _hash(state: dict) -> str:
    return "sha384" if state["v"] == VERSION else "sha256"


def _kdf_rk(root: bytes, ikm: bytes, name: str) -> tuple[bytes, bytes]:
    algorithm = SHA384() if name == "sha384" else SHA256()
    out = HKDF(algorithm, 64, salt=root, info=b"ratchet").derive(ikm)
    return out[:32], out[32:]


def _advance(chain: str, name: str) -> tuple[bytes, str]:
    key = unb64u(chain)
    msg_key = hmac.new(key, b"\x01", name).digest()[:32]
    return msg_key, b64u(hmac.new(key, b"\x02", name).digest()[:32])


def _new_dh() -> tuple[str, str]:
    private = X25519PrivateKey.generate()
    return b64u(private.private_bytes_raw()), b64u(private.public_key().public_bytes_raw())


def _dh(private: X25519PrivateKey, public: str) -> bytes:
    raw = unb64u(public, 32)
    if raw is None:
        raise RatchetError("invalid ratchet key")
    try:
        return private.exchange(X25519PublicKey.from_public_bytes(raw))
    except ValueError as exc:
        raise RatchetError("invalid ratchet key") from exc


def _private(state: dict) -> X25519PrivateKey:
    return X25519PrivateKey.from_private_bytes(unb64u(state["my_priv"], 32))


def _pq_id(pub: bytes) -> str:
    return b64u(hashlib.sha256(pub).digest()[:12])


def _new_pq_self() -> dict:
    seed = os.urandom(32)
    pub = kem1024_keypair(seed)[0]
    return {"id": _pq_id(pub), "seed": b64u(seed), "pub": b64u(pub)}


def init_sender(peer_pub: str, peer_xwing: str | None = None, version: int = VERSION) -> dict:
    private, public = _new_dh()
    ikm = _dh(X25519PrivateKey.from_private_bytes(unb64u(private, 32)), peer_pub)
    pq = {}
    if peer_xwing:
        xwing = unb64u(peer_xwing, _PQ_PUB)
        if xwing is None:
            raise RatchetError("invalid post-quantum key")
        cipher_text, secret = kem1024_encapsulate(xwing)
        ikm += secret
        pq = {"pq": 1, "pq_ct_start": b64u(cipher_text)}
    name = "sha384" if version == VERSION else "sha256"
    root, send = _kdf_rk(bytes(32), ikm, name)
    return {"v": version, **pq, "root": b64u(root), "my_priv": private, "my_pub": public,
            "their_pub": peer_pub, "peer_key": peer_pub, "pending_step": False,
            "send": b64u(send), "send_n": 0, "prev_n": 0, "recv": None, "recv_n": 0, "skipped": {}}


def init_receiver(sender_ratchet_pub: str, identity: X25519PrivateKey, peer_pub: str,
                  kem: str | None = None, kem_seed: bytes | None = None, version: int = VERSION) -> dict:
    ikm = _dh(identity, sender_ratchet_pub)
    if kem:
        cipher_text = unb64u(kem, _PQ_CT)
        if cipher_text is None or kem_seed is None:
            raise RatchetError("invalid post-quantum ciphertext")
        ikm += kem1024_decapsulate(cipher_text, kem_seed)
    name = "sha384" if version == VERSION else "sha256"
    root, recv = _kdf_rk(bytes(32), ikm, name)
    private, public = _new_dh()
    root, send = _kdf_rk(root, _dh(X25519PrivateKey.from_private_bytes(unb64u(private, 32)),
                                   sender_ratchet_pub), name)
    return {"v": version, **({"pq": 1} if kem else {}), "root": b64u(root), "my_priv": private,
            "my_pub": public, "their_pub": sender_ratchet_pub, "peer_key": peer_pub,
            "pending_step": False, "send": b64u(send), "send_n": 0, "prev_n": 0,
            "recv": b64u(recv), "recv_n": 0, "skipped": {}}


def _send_step(state: dict) -> None:
    private, public = _new_dh()
    ikm = _dh(X25519PrivateKey.from_private_bytes(unb64u(private, 32)), state["their_pub"])
    state.pop("pq_chain", None)
    peer = state.pop("pq_peer", None)
    if peer:
        cipher_text, secret = kem1024_encapsulate(unb64u(peer["pub"], _PQ_PUB))
        ikm += secret
        state["pq_chain"] = {"ct": b64u(cipher_text), "ref": peer["id"]}
        state["pq_peer_used"] = peer["id"]
        state["pq"] = 1
    root, send = _kdf_rk(unb64u(state["root"]), ikm, _hash(state))
    state.update(prev_n=state["send_n"], send=b64u(send), send_n=0, root=b64u(root),
                 my_priv=private, my_pub=public, pending_step=False)


def encrypt(session: dict | None, plaintext: str, *, peer_pub: str,
            peer_xwing: str | None = None) -> tuple[dict, dict]:
    """``(new session, wire fields)``. Starts a session when there is none or the
    contact's long-term key changed."""
    if session is None or session["peer_key"] != peer_pub:
        state = init_sender(peer_pub, peer_xwing)
    else:
        state = copy.deepcopy(session)
        if state["pending_step"]:
            _send_step(state)
    if "pq_self" not in state:
        state["pq_self"] = _new_pq_self()
    msg_n, prev_n, ratchet_pub = state["send_n"], state["prev_n"], state["my_pub"]
    msg_key, state["send"] = _advance(state["send"], _hash(state))
    state["send_n"] += 1
    nonce = os.urandom(12)
    wire = {"content": b64u(AESGCM(msg_key).encrypt(nonce, plaintext.encode(), None)),
            "nonce": b64u(nonce), "msg_num": msg_n, "pn": prev_n, "ratchet_pub": ratchet_pub,
            "e2e_v": state["v"], "pq_pub": state["pq_self"]["pub"]}
    if state.get("pq_ct_start") and not state["recv"]:
        wire["kem"] = state["pq_ct_start"]
    if state.get("pq_chain"):
        wire["pq_ct"], wire["pq_ref"] = state["pq_chain"]["ct"], state["pq_chain"]["ref"]
    return state, wire


def _skip(state: dict, until: int) -> None:
    while state["recv"] and state["recv_n"] < until:
        key, state["recv"] = _advance(state["recv"], _hash(state))
        state["skipped"][f"{state['their_pub']}:{state['recv_n']}"] = b64u(key)
        state["recv_n"] += 1
    for stale in list(state["skipped"])[:-MAX_SKIPPED_KEYS]:
        del state["skipped"][stale]


def _receive_step(state: dict, wire: dict) -> None:
    retiring = state["their_pub"] + ":"
    state["skipped"] = {k: v for k, v in state["skipped"].items() if k.startswith(retiring)}
    _skip(state, min(wire["pn"], state["recv_n"] + MAX_SKIP))
    ikm = _dh(_private(state), wire["ratchet_pub"])
    if wire.get("pq_ct"):
        mine = next((k for k in (state.get("pq_self"), state.get("pq_self_prev"))
                     if k and k["id"] == wire.get("pq_ref")), None)
        cipher_text = unb64u(wire["pq_ct"], _PQ_CT)
        if mine is None or cipher_text is None:
            raise RatchetError("unknown post-quantum ratchet key")
        ikm += kem1024_decapsulate(cipher_text, unb64u(mine["seed"], 32))
        if mine is state.get("pq_self"):
            state["pq_self_prev"], state["pq_self"] = mine, _new_pq_self()
        state["pq"] = 1
    root, recv = _kdf_rk(unb64u(state["root"]), ikm, _hash(state))
    state.update(root=b64u(root), recv=b64u(recv), recv_n=0,
                 their_pub=wire["ratchet_pub"], pending_step=True)


def _gcm(key: bytes, wire: dict) -> str:
    nonce, content = unb64u(wire.get("nonce"), 12), unb64u(wire.get("content"))
    if nonce is None or content is None:
        raise RatchetError("malformed message")
    try:
        return AESGCM(key).decrypt(nonce, content, None).decode()
    except (InvalidTag, UnicodeDecodeError) as exc:
        raise RatchetError("decryption failed") from exc


def _read(state: dict, wire: dict) -> str:
    """Read one message on ``state``, which it changes."""
    number = wire["msg_num"]
    buffered = state["skipped"].pop(f"{wire['ratchet_pub']}:{number}", None)
    if buffered:
        return _gcm(unb64u(buffered, 32), wire)
    if wire["ratchet_pub"] != state["their_pub"]:
        _receive_step(state, wire)
    if number < state["recv_n"]:
        raise RatchetError("message already consumed")
    if number - state["recv_n"] > MAX_SKIP:
        raise RatchetError("too many messages skipped")
    if not state["recv"]:
        raise StaleSessionError("no receiving chain")
    _skip(state, number)
    key, state["recv"] = _advance(state["recv"], _hash(state))
    state["recv_n"] += 1
    return _gcm(key, wire)


def decrypt(session: dict | None, wire: dict, *, identity: X25519PrivateKey, kem_seed: bytes,
            peer_pub: str, peer_requires_pq: bool) -> tuple[dict, str]:
    """``(new session, plaintext)``. Only pass messages whose sender the caller
    authenticated: the headers here may start a session and teach a ratchet key."""
    number, previous = wire.get("msg_num"), wire.get("pn", 0)
    if not (type(number) is int and type(previous) is int and number >= 0 and previous >= 0
            and isinstance(wire.get("ratchet_pub"), str)):
        raise RatchetError("invalid message header")
    wire = {**wire, "pn": previous}
    version = 1 if wire.get("e2e_v") == 1 else VERSION

    def start() -> tuple[dict, str]:
        if peer_requires_pq and not wire.get("kem"):
            raise StaleSessionError("post-quantum handshake required")
        state = init_receiver(wire["ratchet_pub"], identity, peer_pub,
                              wire.get("kem"), kem_seed, version)
        return state, _read(state, wire)

    if session is None or session["peer_key"] != peer_pub:
        state, text = start()
    else:
        state = copy.deepcopy(session)
        try:
            text = _read(state, wire)
        except RatchetError as error:
            # Both sides started at once: the other's first message is no step
            # of our start. The smaller ratchet key wins (e2e.js).
            seen = f"{wire['ratchet_pub']}:{number}"
            if previous or wire["ratchet_pub"] == session["their_pub"] or number > MAX_SKIP \
                    or seen in session.get("crossed_seen", []):
                raise
            try:
                started, text = start()
            except RatchetError:
                if not session["recv"]:
                    raise StaleSessionError(str(error)) from error
                raise error
            if not session["recv"] and not session["prev_n"] and wire["ratchet_pub"] < session["my_pub"]:
                for field in ("pq_self", "pq_self_prev", "pq_peer"):
                    if field in session:
                        started[field] = session[field]
                state = started
            elif not session["recv"]:
                state = copy.deepcopy(session)      # ours wins: read theirs, keep ours
                state["crossed_seen"] = (state.get("crossed_seen", []) + [seen])[-_CROSSED_SEEN_MAX:]
                return state, text
            else:
                raise error

    if state.get("pq_ct_start") and state["recv"]:
        del state["pq_ct_start"]                    # the peer has the session
    pub = unb64u(wire.get("pq_pub"), _PQ_PUB)
    if pub is not None:
        ident = _pq_id(pub)
        if ident != state.get("pq_peer_used") and ident != (state.get("pq_peer") or {}).get("id"):
            state["pq_peer"] = {"id": ident, "pub": wire["pq_pub"]}
    return state, text
