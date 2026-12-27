"""Key backup, format v2 (docs/KEY_BACKUP.md).

The same file format as ``web/key-backup.js``: an envelope written by either
side opens on the other, and both refuse the same inputs. Checked against
shared fixtures in ``tests/fixtures/key-backup-v2/``::

    envelope  = {"@type":"ProxionKeyBackup","v":2,"hdr":b64u(H),"ct":b64u(C)}
    H         = {"v":2,"kdf":{"alg":"argon2id","m":..,"t":..,"p":1,"salt":b64u(16)},
                 "aead":"A256GCM","iv":b64u(12),"secret":"code"|"passphrase"}
    key       = HKDF-SHA-384(Argon2id(NFKC(secret), salt), salt, "proxion-key-backup-v2")
    C         = AES-256-GCM(key, iv, plaintext, aad = the exact bytes of H)
    plaintext = UTF-8 JSON {"v":2,"sections":[...],"pad":"000..."}, exactly one
                bucket long (16 KiB, 64 KiB, 256 KiB or 1 MiB)

Every failure to open a backup raises the same :class:`KeyBackupError` with
the same message, so the error says nothing about which check failed.

Account sections: ``browser-account`` (the browser build) and
``desktop-agent`` (this gateway, see :func:`desktop_section`). A backup holds
exactly one of them, and at most one ``browser-retired-xwing`` section (the
browser's replaced X-Wing seeds); sections of other types pass through untouched.
"""
from __future__ import annotations

import base64
import binascii
import json
import math
import os
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Optional
from urllib.parse import urlsplit

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA384
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

KEY_BACKUP_TYPE = "ProxionKeyBackup"
KEY_BACKUP_VERSION = 2
KEY_BACKUP_INFO = b"proxion-key-backup-v2"

# Argon2id memory in KiB, as Argon2 counts it.
MIN_M, MIN_T, MIN_PASSPHRASE_T = 64 * 1024, 3, 4
MAX_M, MAX_T = 1024 * 1024, 16
CODE_KDF = {"m": 64 * 1024, "t": 3, "p": 1}
PASSPHRASE_KDF = {"m": 64 * 1024, "t": 4, "p": 1}

BUCKETS = (16 * 1024, 64 * 1024, 256 * 1024, 1024 * 1024)
SALT_BYTES, IV_BYTES, KEY_BYTES, TAG_BYTES = 16, 12, 32, 16
MAX_HDR_BYTES = 512
MAX_ENVELOPE_CHARS = (64 + math.ceil((BUCKETS[-1] + TAG_BYTES) * 4 / 3)
                      + math.ceil(MAX_HDR_BYTES * 4 / 3))
MAX_PASSPHRASE_CHARS = 1024

CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ"
CODE_GROUPS, CODE_GROUP_LEN = 7, 4
CODE_LENGTH = CODE_GROUPS * CODE_GROUP_LEN
CODE_BITS = CODE_LENGTH * math.log2(len(CODE_ALPHABET))

SECTION_BROWSER_ACCOUNT = "browser-account"
SECTION_DESKTOP_AGENT = "desktop-agent"
# X-Wing seeds a browser account used before it replaced or restored its keys,
# newest first (at most 8), so a restore still opens room key files wrapped to them.
SECTION_RETIRED_XWING = "browser-retired-xwing"
MAX_RETIRED_XWING = 8
ACCOUNT_SECTIONS = (SECTION_BROWSER_ACCOUNT, SECTION_DESKTOP_AGENT)
MAX_SECTIONS, MAX_PEERS, MAX_URL, MAX_PEER_ID = 16, 2000, 2048, 2048
ACCOUNT_KEYS = {"ed25519_seed": 32, "x25519_priv": 32, "xwing_seed": 32, "mldsa87_seed": 32}
ACCOUNT_PUBS = {"ed25519": 32, "x25519": 32, "xwing": 1665, "mldsa87": 2592}
DESKTOP_KEYS = {"ed25519_seed": 32, "x25519_store": 32}
DESKTOP_PUBS = {"ed25519": 32, "x25519_store": 32, "mldsa87": 2592, "pq_seal": 1665}

_MAX_SAFE_INT = 2 ** 53 - 1


class KeyBackupError(Exception):
    """The one error for every failure to open a backup."""

    code = "key-backup-unopenable"

    def __init__(self) -> None:
        super().__init__("The key backup could not be opened")


class KeyBackupAccountMismatchError(Exception):
    """Only after a successful, authenticated decrypt: the backup is fine but
    belongs to another account. Reaching it needs the right secret."""

    code = "key-backup-other-account"

    def __init__(self) -> None:
        super().__init__("The key backup belongs to another account")


def _fail():
    raise KeyBackupError()


def _js_len(s: str) -> int:
    """String length as JavaScript counts it (UTF-16 code units)."""
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def _js_decode(data: bytes) -> str:
    """Strict UTF-8 like ``new TextDecoder('utf-8', {fatal: true})``, which
    also drops one leading byte order mark."""
    return data.decode("utf-8-sig")


def _no_constants(name: str):
    raise ValueError(name)


def _json_loads(text: str) -> Any:
    # JSON.parse refuses NaN and Infinity; Python accepts them unless told not to.
    return json.loads(text, parse_constant=_no_constants)


def _json_dumps(obj: Any) -> str:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


# ── base64url, canonical only ────────────────────────────────────────────────

_B64U_RE = re.compile(r"[A-Za-z0-9_-]*")


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(bytes(data)).rstrip(b"=").decode("ascii")


def unb64u_strict(value: Any, length: Optional[int] = None) -> Optional[bytes]:
    """Bytes for a canonical unpadded base64url string, else None (padding, bad
    characters, impossible lengths and nonzero trailing bits all fail)."""
    if not isinstance(value, str) or not _B64U_RE.fullmatch(value) or len(value) % 4 == 1:
        return None
    try:
        out = base64.urlsafe_b64decode(value + "=" * ((4 - len(value) % 4) % 4))
    except (binascii.Error, ValueError):
        return None
    if length is not None and len(out) != length:
        return None
    return out if b64u(out) == value else None


# ── recovery codes ───────────────────────────────────────────────────────────

# The characters JavaScript's \s matches, plus hyphens, dashes, underscore, dot
# and middle dot: the separators web/key-backup.js normaliseCode removes.
_CODE_SEPARATORS = re.compile(
    "[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
    "\\-\u2010-\u2015\u2212_.\u00b7]")


def _group(code: str) -> str:
    return "-".join(code[i:i + CODE_GROUP_LEN] for i in range(0, len(code), CODE_GROUP_LEN))


def generate_recovery_code() -> tuple[str, str]:
    """A new recovery code as ``(formatted, normalised)``: XXXX-XXXX-...-XXXX to
    show, and the 28 symbols the KDF reads."""
    limit = 256 - (256 % len(CODE_ALPHABET))  # 240: b % 30 is unbiased below it
    chars: list[str] = []
    while len(chars) < CODE_LENGTH:
        for b in os.urandom(CODE_LENGTH * 2):
            if len(chars) == CODE_LENGTH:
                break
            if b < limit:
                chars.append(CODE_ALPHABET[b % len(CODE_ALPHABET)])
    normalised = "".join(chars)
    return _group(normalised), normalised


def normalise_code(value: Any) -> Optional[str]:
    """The 28-symbol form of a typed or pasted code (any case, full-width forms,
    spaces, hyphens and other separators allowed), or None if it is not one."""
    if not isinstance(value, str) or _js_len(value) > 256:
        return None
    try:
        stripped = _CODE_SEPARATORS.sub("", unicodedata.normalize("NFKC", value).upper())
    except UnicodeError:
        return None
    if len(stripped) != CODE_LENGTH or any(c not in CODE_ALPHABET for c in stripped):
        return None
    return stripped


def format_code(value: Any) -> Optional[str]:
    n = normalise_code(value)
    return _group(n) if n else None


def _secret_bytes(secret: Any, kind: str) -> Optional[bytearray]:
    try:
        if kind == "code":
            n = normalise_code(secret)
            return bytearray(n.encode("utf-8")) if n else None
        if kind == "passphrase" and isinstance(secret, str):
            n = unicodedata.normalize("NFKC", secret)
            if 0 < _js_len(n) <= MAX_PASSPHRASE_CHARS:
                return bytearray(n.encode("utf-8"))
    except UnicodeError:
        return None
    return None


# ── header and envelope ──────────────────────────────────────────────────────

def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _int_in(v: Any, lo: int, hi: int) -> bool:
    """Number.isSafeInteger(v) and lo <= v <= hi (1.0 counts as 1, as in JS)."""
    if not _is_num(v) or (isinstance(v, float) and not (math.isfinite(v) and v.is_integer())):
        return False
    return abs(v) <= _MAX_SAFE_INT and lo <= v <= hi


def _exact_keys(obj: Any, keys) -> bool:
    return isinstance(obj, dict) and len(obj) == len(keys) and all(k in obj for k in keys)


def check_kdf_params(params: dict, kind: str) -> dict:
    """Raises ValueError unless params meet the v2 minimums for ``kind``."""
    m, t, p = (params or {}).get("m"), (params or {}).get("t"), (params or {}).get("p")
    t_min = MIN_PASSPHRASE_T if kind == "passphrase" else MIN_T
    if (not _int_in(m, MIN_M, MAX_M) or not _int_in(t, t_min, MAX_T) or not _is_num(p) or p != 1
            or kind not in ("code", "passphrase")):
        raise ValueError("Key backup KDF parameters below the v2 minimums")
    return {"m": int(m), "t": int(t), "p": 1}


def _header_text(m: int, t: int, p: int, salt: str, iv: str, secret: str) -> str:
    # The one serialisation of a header; the parser accepts nothing else.
    return _json_dumps({"v": KEY_BACKUP_VERSION,
                        "kdf": {"alg": "argon2id", "m": m, "t": t, "p": p, "salt": salt},
                        "aead": "A256GCM", "iv": iv, "secret": secret})


@dataclass(frozen=True)
class Header:
    m: int
    t: int
    p: int
    salt: bytes
    iv: bytes
    secret: str
    bytes: bytes


def parse_header(data: bytes) -> Header:
    """Strict header parse from its exact bytes, or KeyBackupError."""
    try:
        if not isinstance(data, (bytes, bytearray)) or not data or len(data) > MAX_HDR_BYTES:
            _fail()
        text = _js_decode(bytes(data))
        h = _json_loads(text)
        if (not _exact_keys(h, ("v", "kdf", "aead", "iv", "secret")) or not _is_num(h["v"])
                or h["v"] != KEY_BACKUP_VERSION or h["aead"] != "A256GCM"):
            _fail()
        k = h["kdf"]
        if not _exact_keys(k, ("alg", "m", "t", "p", "salt")) or k["alg"] != "argon2id":
            _fail()
        if h["secret"] not in ("code", "passphrase"):
            _fail()
        kdf = check_kdf_params(k, h["secret"])
        salt, iv = unb64u_strict(k["salt"], SALT_BYTES), unb64u_strict(h["iv"], IV_BYTES)
        if salt is None or iv is None:
            _fail()
        # Same bytes as the canonical form: no whitespace, reordering or duplicate keys.
        if _header_text(kdf["m"], kdf["t"], kdf["p"], k["salt"], h["iv"], h["secret"]) != text:
            _fail()
        return Header(kdf["m"], kdf["t"], kdf["p"], salt, iv, h["secret"], bytes(data))
    except Exception:
        _fail()


def parse_envelope(envelope: Any) -> tuple[Header, bytes]:
    """Strict envelope parse: ``(header, ct)`` or KeyBackupError. Takes the file
    text; bytes are read as strict UTF-8."""
    try:
        if isinstance(envelope, (bytes, bytearray)):
            if len(envelope) > 4 * MAX_ENVELOPE_CHARS:
                _fail()
            envelope = bytes(envelope).decode("utf-8")
        if not isinstance(envelope, str) or _js_len(envelope) > MAX_ENVELOPE_CHARS:
            _fail()
        e = _json_loads(envelope)
        if (not _exact_keys(e, ("@type", "v", "hdr", "ct")) or e["@type"] != KEY_BACKUP_TYPE
                or not _is_num(e["v"]) or e["v"] != KEY_BACKUP_VERSION):
            _fail()
        hdr, ct = unb64u_strict(e["hdr"]), unb64u_strict(e["ct"])
        if not hdr or not ct or (len(ct) - TAG_BYTES) not in BUCKETS:
            _fail()
        return parse_header(hdr), ct
    except Exception:
        _fail()


# ── plaintext ────────────────────────────────────────────────────────────────

_URL_FORBIDDEN = re.compile(r"[\x00-\x20\x7f<>\\^`{|}]")


def _is_url(v: Any) -> bool:
    """An absolute http or https URL with a host (the WHATWG parser's answer for
    every URL a pod or WebID uses)."""
    if not isinstance(v, str) or not v or _js_len(v) > MAX_URL or _URL_FORBIDDEN.search(v):
        return False
    try:
        u = urlsplit(v)
        return u.scheme.lower() in ("http", "https") and bool(u.hostname) and v[len(u.scheme):].startswith("://")
    except ValueError:
        return False


def _b64_fields(obj: Any, spec: dict) -> bool:
    return _exact_keys(obj, tuple(spec)) and all(unb64u_strict(obj[k], n) is not None for k, n in spec.items())


def _valid_peer(p: Any) -> bool:
    keys = ("x25519", "xwing", "verified") if isinstance(p, dict) and "xwing" in p else ("x25519", "verified")
    return (_exact_keys(p, keys) and isinstance(p["verified"], bool)
            and unb64u_strict(p["x25519"], 32) is not None
            and ("xwing" not in p or unb64u_strict(p["xwing"], ACCOUNT_PUBS["xwing"]) is not None))


def _valid_browser_account(s: dict) -> bool:
    keys = ("type", "webId", "podRoot", "epoch", "keys", "pubs")
    if not _exact_keys(s, keys + ("peers",) if "peers" in s else keys):
        return False
    if not _is_url(s["webId"]) or not _is_url(s["podRoot"]) or not _int_in(s["epoch"], 0, 2 ** 31):
        return False
    if not _b64_fields(s["keys"], ACCOUNT_KEYS) or not _b64_fields(s["pubs"], ACCOUNT_PUBS):
        return False
    if "peers" in s:
        peers = s["peers"]
        if not isinstance(peers, dict) or len(peers) > MAX_PEERS:
            return False
        if not all(pid and _js_len(pid) <= MAX_PEER_ID and _valid_peer(v) for pid, v in peers.items()):
            return False
    return True


def _valid_desktop_agent(s: dict) -> bool:
    return (_exact_keys(s, ("type", "keys", "pubs"))
            and _b64_fields(s["keys"], DESKTOP_KEYS) and _b64_fields(s["pubs"], DESKTOP_PUBS))


def _valid_retired_xwing(s: dict) -> bool:
    seeds = s.get("seeds")
    return (_exact_keys(s, ("type", "seeds")) and isinstance(seeds, list) and 1 <= len(seeds) <= MAX_RETIRED_XWING
            and all(unb64u_strict(seed, ACCOUNT_KEYS["xwing_seed"]) is not None for seed in seeds))


def _valid_sections(sections: Any) -> bool:
    if not isinstance(sections, list) or not sections or len(sections) > MAX_SECTIONS:
        return False
    accounts = retired = 0
    for s in sections:
        if not isinstance(s, dict) or not isinstance(s.get("type"), str) or not s["type"] or _js_len(s["type"]) > 64:
            return False
        if s["type"] == SECTION_BROWSER_ACCOUNT:
            if not _valid_browser_account(s):
                return False
            accounts += 1
        elif s["type"] == SECTION_DESKTOP_AGENT:
            if not _valid_desktop_agent(s):
                return False
            accounts += 1
        elif s["type"] == SECTION_RETIRED_XWING:
            retired += 1
            if retired > 1 or not _valid_retired_xwing(s):
                return False
    return accounts == 1


def _bare_size(sections: list) -> int:
    return len(_json_dumps({"v": KEY_BACKUP_VERSION, "sections": sections, "pad": ""}).encode("utf-8"))


def bucket_for(sections: list) -> Optional[int]:
    """The smallest bucket that holds ``sections``, or None when none does."""
    size = _bare_size(sections)
    return next((b for b in BUCKETS if b >= size), None)


def _pad_plaintext(sections: list) -> bytearray:
    size, bucket = _bare_size(sections), bucket_for(sections)
    if bucket is None:
        raise ValueError("Key backup contents exceed the largest bucket")
    # pad is ASCII, one byte per character, so the result is exactly `bucket` bytes.
    return bytearray(_json_dumps({"v": KEY_BACKUP_VERSION, "sections": sections,
                                  "pad": "0" * (bucket - size)}).encode("utf-8"))


_PAD_RE = re.compile("0*")


def _parse_plaintext(data: bytes) -> dict:
    if len(data) not in BUCKETS:
        _fail()
    p = _json_loads(_js_decode(bytes(data)))
    if not _exact_keys(p, ("v", "sections", "pad")) or not _is_num(p["v"]) or p["v"] != KEY_BACKUP_VERSION:
        _fail()
    if not isinstance(p["pad"], str) or not _PAD_RE.fullmatch(p["pad"]) or not _valid_sections(p["sections"]):
        _fail()
    return {"v": KEY_BACKUP_VERSION, "sections": p["sections"]}


# ── keys ─────────────────────────────────────────────────────────────────────

def _zero(buf: bytearray) -> None:
    for i in range(len(buf)):
        buf[i] = 0


def _argon2(passwd: bytearray, salt: bytes, m: int, t: int, p: int) -> bytearray:
    try:
        return bytearray(Argon2id(salt=salt, length=KEY_BYTES, iterations=t, lanes=p,
                                  memory_cost=m).derive(bytes(passwd)))
    finally:
        _zero(passwd)


def _hkdf(ikm: bytearray, salt: bytes) -> bytearray:
    try:
        return bytearray(HKDF(SHA384(), KEY_BYTES, salt=salt, info=KEY_BACKUP_INFO).derive(bytes(ikm)))
    finally:
        _zero(ikm)


@dataclass
class DerivedKey:
    """The KDF result, kept (sealed) to re-encrypt without asking for the
    secret again. ``key`` is the caller's to wipe."""

    key: bytearray
    m: int
    t: int
    p: int
    salt: bytes
    secret_kind: str


def derive_backup_key(secret: str, secret_kind: str = "code", params: Optional[dict] = None) -> DerivedKey:
    kdf = check_kdf_params(params or (PASSPHRASE_KDF if secret_kind == "passphrase" else CODE_KDF), secret_kind)
    passwd = _secret_bytes(secret, secret_kind)
    if passwd is None:
        raise ValueError("Not a recovery code" if secret_kind == "code" else "Empty or oversized passphrase")
    salt = os.urandom(SALT_BYTES)
    key = _hkdf(_argon2(passwd, salt, kdf["m"], kdf["t"], kdf["p"]), salt)
    return DerivedKey(key, kdf["m"], kdf["t"], kdf["p"], salt, secret_kind)


def encrypt_backup(sections: list, secret: Optional[str] = None, secret_kind: str = "code",
                   params: Optional[dict] = None, derived: Optional[DerivedKey] = None) -> str:
    """Encrypts ``sections`` into an envelope string. Give either ``secret``
    (with ``secret_kind`` and optional ``params``) or ``derived``. Bad input
    raises ValueError: that is the caller's bug."""
    if not _valid_sections(sections):
        raise ValueError("Key backup sections are not valid v2 sections")
    own = derived is None
    d = derived if derived is not None else derive_backup_key(secret, secret_kind, params)
    check_kdf_params({"m": d.m, "t": d.t, "p": d.p}, d.secret_kind)
    if len(d.key) != KEY_BYTES or len(d.salt) != SALT_BYTES:
        raise ValueError("Bad derived key backup key")
    plain = _pad_plaintext(sections)
    try:
        iv = os.urandom(IV_BYTES)
        hdr = _header_text(d.m, d.t, d.p, b64u(d.salt), b64u(iv), d.secret_kind).encode("utf-8")
        ct = AESGCM(bytes(d.key)).encrypt(iv, bytes(plain), hdr)
        return _json_dumps({"@type": KEY_BACKUP_TYPE, "v": KEY_BACKUP_VERSION, "hdr": b64u(hdr), "ct": b64u(ct)})
    finally:
        _zero(plain)
        if own:
            _zero(d.key)


def decrypt_backup(envelope: Any, secret: Any, expect_web_id: Optional[str] = None) -> dict:
    """Opens an envelope. Returns ``{"v": 2, "sections": [...]}``. Any failure to
    open raises KeyBackupError; with ``expect_web_id``, a browser backup of
    another account raises KeyBackupAccountMismatchError after it opened."""
    header, ct = parse_envelope(envelope)
    try:
        passwd = _secret_bytes(secret, header.secret)
        if passwd is None:
            _fail()
        key = _hkdf(_argon2(passwd, header.salt, header.m, header.t, header.p), header.salt)
        try:
            plain = bytearray(AESGCM(bytes(key)).decrypt(header.iv, ct, header.bytes))
        finally:
            _zero(key)
    except Exception:
        _fail()
    try:
        result = _parse_plaintext(plain)
    except Exception:
        _fail()
    finally:
        _zero(plain)
    if expect_web_id is not None:
        account = account_section(result)
        if account is None or account.get("webId") != expect_web_id:
            raise KeyBackupAccountMismatchError()
    return result


def account_section(opened: dict) -> Optional[dict]:
    """The browser-account section of an opened backup, if it has one."""
    return next((s for s in opened["sections"] if s["type"] == SECTION_BROWSER_ACCOUNT), None)


# ── the desktop agent ────────────────────────────────────────────────────────

def _desktop_pubs(ed_seed: bytes, store_priv: bytes) -> dict:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

    from .pq_kem import kem1024_keypair
    from .relay_envelope import derive_mldsa87_key

    pq_seal_seed = HKDF(SHA384(), 32, salt=b"proxion-gw-pq-seal-v1", info=b"").derive(ed_seed)
    return {
        "ed25519": b64u(Ed25519PrivateKey.from_private_bytes(ed_seed).public_key().public_bytes_raw()),
        "x25519_store": b64u(X25519PrivateKey.from_private_bytes(store_priv).public_key().public_bytes_raw()),
        "mldsa87": b64u(derive_mldsa87_key(ed_seed).public_key().public_bytes_raw()),
        "pq_seal": b64u(kem1024_keypair(pq_seal_seed)[0]),
    }


def desktop_section(agent) -> dict:
    """The ``desktop-agent`` section for an AgentState: the Ed25519 identity seed
    and the X25519 store key. The gateway's seal, ML-DSA-87 and MLKEM1024-P384
    seal keys are derived from the identity seed, so the seed restores them;
    their public keys are included for checking."""
    from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat

    ed = agent.identity_key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    store = agent.store_key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    return {"type": SECTION_DESKTOP_AGENT,
            "keys": {"ed25519_seed": b64u(ed), "x25519_store": b64u(store)},
            "pubs": _desktop_pubs(ed, store)}


def export_agent(agent, secret: str, secret_kind: str = "passphrase", params: Optional[dict] = None) -> str:
    """A v2 envelope holding the agent's desktop-agent section."""
    return encrypt_backup([desktop_section(agent)], secret=secret, secret_kind=secret_kind, params=params)


def import_agent(envelope: Any, secret: Any):
    """Opens a v2 envelope with a desktop-agent section and returns a new
    AgentState. A browser backup, or keys that do not match their public keys,
    raise KeyBackupError like every other failure."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

    from .persist import AgentState

    opened = decrypt_backup(envelope, secret)
    section = next((s for s in opened["sections"] if s["type"] == SECTION_DESKTOP_AGENT), None)
    if section is None:
        _fail()
    try:
        ed = unb64u_strict(section["keys"]["ed25519_seed"], 32)
        store = unb64u_strict(section["keys"]["x25519_store"], 32)
        if _desktop_pubs(ed, store) != section["pubs"]:
            _fail()
        return AgentState(identity_key=Ed25519PrivateKey.from_private_bytes(ed),
                          store_key=X25519PrivateKey.from_private_bytes(store))
    except Exception:
        _fail()


def is_v2_envelope(data: bytes) -> bool:
    """Whether a restore body claims to be a v2 key backup (it may still fail to open)."""
    try:
        obj = json.loads(bytes(data).decode("utf-8"))
    except Exception:
        return False
    return isinstance(obj, dict) and obj.get("@type") == KEY_BACKUP_TYPE
