"""Gateway vault: the one plaintext file that guards the gateway's data key.

``gateway-vault.json`` holds a random 256-bit data encryption key (DEK)
wrapped by one or more slots::

    {"@type": "ProxionGatewayVault", "v": 1, "vault_id": b64u(16 bytes),
     "slots": [...]}

Every slot wraps the DEK with AES-256-GCM under its own key encryption key
(KEK), a fresh 12-byte nonce, and associated data equal to the canonical JSON
bytes of ``["proxion-gateway-vault-v1", vault_id, kind, slot_id, params]``,
so a slot cannot be moved between vaults, renamed, relabelled as another
kind, or have its parameters lowered without failing to open.

Slot kinds:

``device2``
    The caller supplies a 32-byte KEK, normally
    :func:`derive_device2_kek` over the App Lock KEK and a device secret held
    in the OS keychain (both factors are required).
``passphrase``
    The KEK is Argon2id over a passphrase (64 MiB, 3 iterations, 1 lane,
    16-byte salt). The parser refuses stored costs below the minimums.
``transfer``
    The caller supplies a 32-byte KEK from a security key's hmac-secret or
    PRF output. The slot stores the credential id and an optional expiry
    (unix seconds). After a successful import the caller removes it with
    :func:`consume_transfer_slot`, so a copied bundle opens only once.
    A moved data dir bundle (:mod:`transfer_bundle`) carries a vault with
    one transfer slot and nothing else (:func:`transfer_vault_bytes`,
    :func:`open_transfer_vault`); the KEK is :func:`transfer_kek` over the
    security key's hmac-secret output.

An optional ``spool`` field holds the public key a locked gateway seals
incoming deliveries to, with an HMAC-SHA-384 under a DEK subkey that is
checked after unlock (:func:`verified_spool_public_key`, see
``docs/AT_REST_SPOOL.md``).

Every failure to open (missing file, bad JSON, unknown field, wrong secret,
tampering, expiry) raises the same :class:`VaultError` with the same message,
so the error is not an oracle. Management refusals that do not reveal
secrets (removing the last unlock slot, bad arguments) raise
:class:`VaultPolicyError`.

The module also offers :func:`subkey` (HKDF-SHA-384 subkeys of the DEK) and
:func:`seal_file` / :func:`open_file` for small AES-256-GCM sealed files.

Key material is returned in ``bytearray`` objects so callers can wipe it
with :func:`zeroize`. Zeroing in Python is best effort only: the
``cryptography`` backend, the interpreter and the OS may keep copies that
this module cannot reach.

The vault file has a single writer (the gateway process). Writes are atomic
(temporary file, fsync, ``os.replace``, directory fsync) and owner-only
(0600) on POSIX.
"""

from __future__ import annotations

import base64
import hmac
import json
import os
import re
import secrets
import time
import unicodedata
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Iterable, Sequence

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

VAULT_FILE = "gateway-vault.json"
VAULT_TYPE = "ProxionGatewayVault"
VAULT_VERSION = 1
AAD_DOMAIN = "proxion-gateway-vault-v1"

KIND_DEVICE2 = "device2"
KIND_PASSPHRASE = "passphrase"
KIND_TRANSFER = "transfer"
KINDS = (KIND_DEVICE2, KIND_PASSPHRASE, KIND_TRANSFER)

# Optional public key a locked gateway seals incoming deliveries to (see
# docs/AT_REST_SPOOL.md). Bound to the DEK by a MAC that is checked after unlock.
SPOOL_ALG = "MLKEM1024-P384"
SPOOL_PUB_LEN = 1665
SPOOL_MAC_LEN = 48
SPOOL_MAC_SUBKEY = "spool-pub-mac-v1"
SPOOL_MAC_DOMAIN = "proxion-gateway-spool-v1"

KEY_LEN = 32
NONCE_LEN = 12
TAG_LEN = 16
VAULT_ID_LEN = 16
SLOT_ID_LEN = 16
SALT_LEN = 16
MAX_SLOTS = 16
MAX_VAULT_BYTES = 64 * 1024
MAX_CRED_ID_LEN = 1023  # CTAP2 credential ids are at most 1023 bytes
MAX_EXPIRY = 2**53
MAX_PASSPHRASE_BYTES = 4096

# Argon2id cost used when creating a passphrase slot.
ARGON2_MEMORY_KIB = 64 * 1024
ARGON2_ITERATIONS = 3
ARGON2_LANES = 1

# The parser refuses stored costs below these minimums. Tests may lower both
# sets together; production code never changes them.
MIN_ARGON2_MEMORY_KIB = 64 * 1024
MIN_ARGON2_ITERATIONS = 3
MIN_ARGON2_LANES = 1

# Upper bounds keep a tampered vault from forcing huge allocations.
MAX_ARGON2_MEMORY_KIB = 2 * 1024 * 1024
MAX_ARGON2_ITERATIONS = 32
MAX_ARGON2_LANES = 16

DEVICE2_KEK_INFO = b"proxion-gateway-kek-v1"
TRANSFER_KEK_INFO = b"proxion-transfer-kek-v1"
BUNDLE_ID_LEN = 16
SUBKEY_INFO_PREFIX = b"proxion-gateway-subkey-v1:"
SEALED_MAGIC = b"PXS1"
MAX_LABEL_LEN = 128

_OPEN_FAILED = "gateway vault cannot be opened"
_SEALED_FAILED = "sealed file cannot be opened"
_B64U_RE = re.compile(r"\A[A-Za-z0-9_-]*\Z")
_LABEL_RE = re.compile(r"\A[\x21-\x7e]+\Z")


class VaultError(Exception):
    """Uniform failure to open a vault or sealed file. Carries no detail."""


class VaultPolicyError(ValueError):
    """A management request was refused (bad argument or unsafe change)."""


# ── small helpers ──────────────────────────────────────────────────────────


def zeroize(buf: bytearray | memoryview | None) -> None:
    """Overwrite a mutable key buffer with zeros. Best effort only."""
    if buf is None:
        return
    try:
        view = memoryview(buf).cast("B")
    except TypeError:
        return
    if view.readonly:
        return
    for i in range(len(view)):
        view[i] = 0


def _b64u(data: bytes | bytearray) -> str:
    return base64.urlsafe_b64encode(bytes(data)).rstrip(b"=").decode("ascii")


def _unb64u(text: object, *, min_len: int, max_len: int) -> bytes:
    """Strict, canonical unpadded base64url decode with a length window."""
    if type(text) is not str or not _B64U_RE.match(text) or len(text) % 4 == 1:
        raise VaultError(_OPEN_FAILED)
    if len(text) > ((max_len + 2) // 3) * 4:
        raise VaultError(_OPEN_FAILED)
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (ValueError, TypeError):
        raise VaultError(_OPEN_FAILED) from None
    if _b64u(raw) != text or not (min_len <= len(raw) <= max_len):
        raise VaultError(_OPEN_FAILED)
    return raw


def _canonical(obj: object) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True,
                      allow_nan=False).encode("ascii")


def _strict_int(value: object, lo: int, hi: int) -> int:
    if type(value) is not int or not (lo <= value <= hi):
        raise VaultError(_OPEN_FAILED)
    return value


def _check_key(key: object, what: str) -> None:
    if not isinstance(key, (bytes, bytearray, memoryview)) or len(key) != KEY_LEN:
        raise VaultPolicyError(f"{what} must be {KEY_LEN} bytes")


def _fsync_dir(path: Path) -> None:
    if os.name == "nt":
        return
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


# On Windows another handle on the target or the new file (a reader without
# FILE_SHARE_DELETE, an antivirus or indexer scan) makes a rename or delete
# fail with a sharing violation for a moment. Retry briefly before giving up.
_WIN_RETRY_DELAYS = (0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5)
_SHARING_RETRY = os.name == "nt"
_TMP_RE = re.compile(r"\A\..+\.[0-9a-f]{16}\.tmp\Z")


def _retry_sharing(op, *args) -> None:
    for delay in (*_WIN_RETRY_DELAYS, None) if _SHARING_RETRY else (None,):
        try:
            op(*args)
            return
        except PermissionError:
            if delay is None:
                raise
            time.sleep(delay)


def _discard(tmp: Path) -> None:
    try:
        _retry_sharing(os.unlink, tmp)
    except FileNotFoundError:
        pass
    except OSError:
        pass  # swept by remove_stale_temps at the next start


def remove_stale_temps(directory: str | os.PathLike) -> list[str]:
    """Delete temporary files left by an :func:`_atomic_write` that never finished.

    A process killed between writing the temporary file and the rename (a hard
    stop, a power loss) leaves ``.<name>.<16 hex>.tmp`` behind. The target file
    is untouched in that case, so the leftover is never needed. Call it at
    start, before this process writes anything. Returns the names removed.
    """
    removed = []
    try:
        entries = list(os.scandir(directory))
    except OSError:
        return removed
    for entry in entries:
        if _TMP_RE.match(entry.name) and entry.is_file(follow_symlinks=False):
            try:
                _retry_sharing(os.unlink, entry.path)
                removed.append(entry.name)
            except OSError:
                pass
    return removed


def _atomic_write(path: Path, data: bytes) -> None:
    """Write ``data`` to ``path`` atomically, owner-only, fully flushed.

    The target is only ever changed by one ``os.replace``: if anything fails
    before or during it, the old file stays whole and the temporary file is
    removed.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(8)}.tmp")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    fd = os.open(str(tmp), flags, 0o600)
    try:
        try:
            view = memoryview(data)
            while view:
                n = os.write(fd, view)
                view = view[n:]
            os.fsync(fd)
        finally:
            os.close(fd)
        if os.name != "nt":
            os.chmod(tmp, 0o600)
        _retry_sharing(os.replace, tmp, path)
    except BaseException:
        _discard(tmp)
        raise
    _fsync_dir(path.parent)


def _read_limited(path: Path, limit: int) -> bytes:
    with open(path, "rb") as fh:
        data = fh.read(limit + 1)
    if len(data) > limit:
        raise ValueError("file too large")
    return data


# ── key derivation ─────────────────────────────────────────────────────────


def _vault_id_bytes(vault_id: str | bytes | bytearray) -> bytes:
    if isinstance(vault_id, str):
        try:
            return _unb64u(vault_id, min_len=VAULT_ID_LEN, max_len=VAULT_ID_LEN)
        except VaultError:
            raise VaultPolicyError("vault_id must be 16 bytes of base64url") from None
    if isinstance(vault_id, (bytes, bytearray)) and len(vault_id) == VAULT_ID_LEN:
        return bytes(vault_id)
    raise VaultPolicyError("vault_id must be 16 bytes")


def derive_device2_kek(app_lock_kek: bytes | bytearray, device_secret: bytes | bytearray,
                       vault_id: str | bytes | bytearray) -> bytearray:
    """KEK for a ``device2`` slot: both the App Lock KEK and the device secret.

    HKDF-SHA-384 over ``app_lock_kek || device_secret`` with the vault id as
    salt and ``proxion-gateway-kek-v1`` as info.
    """
    _check_key(app_lock_kek, "app_lock_kek")
    _check_key(device_secret, "device_secret")
    ikm = bytearray(app_lock_kek) + bytearray(device_secret)
    try:
        out = HKDF(algorithm=hashes.SHA384(), length=KEY_LEN,
                   salt=_vault_id_bytes(vault_id), info=DEVICE2_KEK_INFO).derive(ikm)
        return bytearray(out)
    finally:
        zeroize(ikm)


def transfer_kek(hmac_out: bytes | bytearray, vault_id: str | bytes | bytearray,
                 bundle_id: bytes | bytearray) -> bytearray:
    """KEK for a moved data dir bundle, from a security key's hmac-secret output.

    HKDF-SHA-384 over the 32-byte hmac-secret output with
    ``vault_id (16 bytes) || bundle_id (16 bytes)`` as salt and
    ``proxion-transfer-kek-v1`` as info. The desktop app computes the same
    value in Rust (``transfer.rs``); ``tests/vectors/transfer_kek.json``
    holds the shared vectors.
    """
    _check_key(hmac_out, "hmac_out")
    if not isinstance(bundle_id, (bytes, bytearray)) or len(bundle_id) != BUNDLE_ID_LEN:
        raise VaultPolicyError("bundle_id must be 16 bytes")
    salt = _vault_id_bytes(vault_id) + bytes(bundle_id)
    ikm = bytearray(hmac_out)
    try:
        out = HKDF(algorithm=hashes.SHA384(), length=KEY_LEN, salt=salt,
                   info=TRANSFER_KEK_INFO).derive(bytes(ikm))
        return bytearray(out)
    finally:
        zeroize(ikm)


def subkey(dek: bytes | bytearray, label: str) -> bytearray:
    """A 32-byte subkey of the DEK for one purpose (HKDF-SHA-384)."""
    _check_key(dek, "dek")
    lab = _label_bytes(label)
    out = HKDF(algorithm=hashes.SHA384(), length=KEY_LEN, salt=None,
               info=SUBKEY_INFO_PREFIX + lab).derive(dek)
    return bytearray(out)


def _label_bytes(label: str) -> bytes:
    if type(label) is not str or not (1 <= len(label) <= MAX_LABEL_LEN) or not _LABEL_RE.match(label):
        raise VaultPolicyError("label must be 1-128 printable ASCII characters without spaces")
    return label.encode("ascii")


def _passphrase_bytes(passphrase: str | bytes | bytearray) -> bytearray:
    if isinstance(passphrase, str):
        raw = bytearray(unicodedata.normalize("NFC", passphrase).encode("utf-8"))
    elif isinstance(passphrase, (bytes, bytearray)):
        raw = bytearray(passphrase)
    else:
        raise VaultPolicyError("passphrase must be str or bytes")
    if not (1 <= len(raw) <= MAX_PASSPHRASE_BYTES):
        zeroize(raw)
        raise VaultPolicyError("passphrase is empty or too long")
    return raw


def _argon2_kek(passphrase: bytearray, salt: bytes, m: int, t: int, p: int) -> bytearray:
    kdf = Argon2id(salt=salt, length=KEY_LEN, iterations=t, lanes=p, memory_cost=m)
    return bytearray(kdf.derive(bytes(passphrase)))


# ── data model ─────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Slot:
    """One parsed slot. ``ct`` is the wrapped DEK (ciphertext plus tag)."""

    kind: str
    id: str
    nonce: bytes
    ct: bytes
    salt: bytes | None = None
    m: int | None = None
    t: int | None = None
    p: int | None = None
    cred: bytes | None = None
    exp: int | None = None

    def params(self) -> dict:
        if self.kind == KIND_PASSPHRASE:
            return {"alg": "argon2id", "m": self.m, "t": self.t, "p": self.p,
                    "salt": _b64u(self.salt or b"")}
        if self.kind == KIND_TRANSFER:
            return {"cred": _b64u(self.cred or b""), "exp": self.exp}
        return {}

    def to_json(self) -> dict:
        out: dict = {"kind": self.kind, "id": self.id, "nonce": _b64u(self.nonce),
                     "ct": _b64u(self.ct)}
        if self.kind == KIND_PASSPHRASE:
            out.update({"salt": _b64u(self.salt or b""), "m": self.m, "t": self.t, "p": self.p})
        elif self.kind == KIND_TRANSFER:
            out["cred"] = _b64u(self.cred or b"")
            if self.exp is not None:
                out["exp"] = self.exp
        return out


@dataclass(frozen=True)
class SpoolBinding:
    """The locked-delivery spool public key and its MAC under the DEK."""

    pub: bytes
    mac: bytes
    alg: str = SPOOL_ALG

    def to_json(self) -> dict:
        return {"alg": self.alg, "pub": _b64u(self.pub), "mac": _b64u(self.mac)}


@dataclass(frozen=True)
class Vault:
    vault_id: str
    slots: tuple[Slot, ...]
    spool: SpoolBinding | None = None

    def to_bytes(self) -> bytes:
        doc = {"@type": VAULT_TYPE, "v": VAULT_VERSION, "vault_id": self.vault_id,
               "slots": [s.to_json() for s in self.slots]}
        if self.spool is not None:
            doc["spool"] = self.spool.to_json()
        return json.dumps(doc, sort_keys=True, indent=1, ensure_ascii=True,
                          allow_nan=False).encode("ascii") + b"\n"

    def slot(self, slot_id: str) -> Slot | None:
        for s in self.slots:
            if s.id == slot_id:
                return s
        return None

    def transfer_credentials(self) -> list[tuple[str, bytes, int | None]]:
        """``(slot_id, credential_id, expiry)`` for every transfer slot."""
        return [(s.id, s.cred or b"", s.exp) for s in self.slots if s.kind == KIND_TRANSFER]


@dataclass(frozen=True)
class SlotSpec:
    """The secret and public parameters for a slot to be created.

    Build one with :func:`device2_slot`, :func:`passphrase_slot` or
    :func:`transfer_slot`.
    """

    kind: str
    kek: bytes | bytearray | None = None
    passphrase: str | bytes | bytearray | None = None
    credential_id: bytes | None = None
    expires: int | None = None

    def __repr__(self) -> str:  # never print secrets
        return f"SlotSpec(kind={self.kind!r})"


def device2_slot(kek: bytes | bytearray) -> SlotSpec:
    _check_key(kek, "kek")
    return SlotSpec(kind=KIND_DEVICE2, kek=kek)


def passphrase_slot(passphrase: str | bytes | bytearray) -> SlotSpec:
    zeroize(_passphrase_bytes(passphrase))  # validate now, derive at wrap time
    return SlotSpec(kind=KIND_PASSPHRASE, passphrase=passphrase)


def transfer_slot(kek: bytes | bytearray, credential_id: bytes, expires: int | None = None) -> SlotSpec:
    _check_key(kek, "kek")
    if not isinstance(credential_id, (bytes, bytearray)) or not (1 <= len(credential_id) <= MAX_CRED_ID_LEN):
        raise VaultPolicyError("credential_id must be 1-1023 bytes")
    if expires is not None and (type(expires) is not int or not (0 <= expires <= MAX_EXPIRY)):
        raise VaultPolicyError("expires must be a unix time in seconds")
    return SlotSpec(kind=KIND_TRANSFER, kek=kek, credential_id=bytes(credential_id), expires=expires)


# ── parsing ────────────────────────────────────────────────────────────────


def _no_dupes(pairs: list) -> dict:
    out: dict = {}
    for k, v in pairs:
        if k in out:
            raise ValueError("duplicate key")
        out[k] = v
    return out


def _reject_constant(_name: str) -> None:
    raise ValueError("non-finite number")


_SLOT_FIELDS = {
    KIND_DEVICE2: ({"kind", "id", "nonce", "ct"}, set()),
    KIND_PASSPHRASE: ({"kind", "id", "nonce", "ct", "salt", "m", "t", "p"}, set()),
    KIND_TRANSFER: ({"kind", "id", "nonce", "ct", "cred"}, {"exp"}),
}


def _parse_slot(obj: object) -> Slot:
    if type(obj) is not dict:
        raise VaultError(_OPEN_FAILED)
    kind = obj.get("kind")
    if type(kind) is not str or kind not in _SLOT_FIELDS:
        raise VaultError(_OPEN_FAILED)
    required, optional = _SLOT_FIELDS[kind]
    keys = set(obj)
    if not required <= keys or keys - required - optional:
        raise VaultError(_OPEN_FAILED)
    sid = obj["id"]
    _unb64u(sid, min_len=SLOT_ID_LEN, max_len=SLOT_ID_LEN)
    nonce = _unb64u(obj["nonce"], min_len=NONCE_LEN, max_len=NONCE_LEN)
    ct = _unb64u(obj["ct"], min_len=KEY_LEN + TAG_LEN, max_len=KEY_LEN + TAG_LEN)
    if kind == KIND_PASSPHRASE:
        salt = _unb64u(obj["salt"], min_len=SALT_LEN, max_len=SALT_LEN)
        m = _strict_int(obj["m"], MIN_ARGON2_MEMORY_KIB, MAX_ARGON2_MEMORY_KIB)
        t = _strict_int(obj["t"], MIN_ARGON2_ITERATIONS, MAX_ARGON2_ITERATIONS)
        p = _strict_int(obj["p"], MIN_ARGON2_LANES, MAX_ARGON2_LANES)
        if m < 8 * p:
            raise VaultError(_OPEN_FAILED)
        return Slot(kind, sid, nonce, ct, salt=salt, m=m, t=t, p=p)
    if kind == KIND_TRANSFER:
        cred = _unb64u(obj["cred"], min_len=1, max_len=MAX_CRED_ID_LEN)
        exp = _strict_int(obj["exp"], 0, MAX_EXPIRY) if "exp" in obj else None
        return Slot(kind, sid, nonce, ct, cred=cred, exp=exp)
    return Slot(kind, sid, nonce, ct)


def parse_vault(data: bytes, *, allow_transfer_only: bool = False) -> Vault:
    """Strictly parse vault bytes. Any deviation raises :class:`VaultError`.

    A vault needs a slot that is not a transfer slot. ``allow_transfer_only``
    also accepts the vault of an opened moved data dir bundle (transfer slots
    only, no spool binding), which only a data key rotation reads.
    """
    try:
        if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_VAULT_BYTES:
            raise ValueError("bad size")
        doc = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=_no_dupes,
                         parse_constant=_reject_constant)
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise VaultError(_OPEN_FAILED) from None
    if type(doc) is not dict or not ({"@type", "v", "vault_id", "slots"} <= set(doc)
                                      <= {"@type", "v", "vault_id", "slots", "spool"}):
        raise VaultError(_OPEN_FAILED)
    if doc["@type"] != VAULT_TYPE or type(doc["v"]) is not int or doc["v"] != VAULT_VERSION:
        raise VaultError(_OPEN_FAILED)
    vault_id = doc["vault_id"]
    _unb64u(vault_id, min_len=VAULT_ID_LEN, max_len=VAULT_ID_LEN)
    raw_slots = doc["slots"]
    if type(raw_slots) is not list or not (1 <= len(raw_slots) <= MAX_SLOTS):
        raise VaultError(_OPEN_FAILED)
    slots = tuple(_parse_slot(s) for s in raw_slots)
    if len({s.id for s in slots}) != len(slots):
        raise VaultError(_OPEN_FAILED)
    transfer_only = not any(s.kind != KIND_TRANSFER for s in slots)
    if transfer_only and (not allow_transfer_only or "spool" in doc):
        raise VaultError(_OPEN_FAILED)
    spool = _parse_spool(doc["spool"]) if "spool" in doc else None
    return Vault(vault_id=vault_id, slots=slots, spool=spool)


def _parse_spool(obj: object) -> SpoolBinding:
    if type(obj) is not dict or set(obj) != {"alg", "pub", "mac"} or obj["alg"] != SPOOL_ALG:
        raise VaultError(_OPEN_FAILED)
    pub = _unb64u(obj["pub"], min_len=SPOOL_PUB_LEN, max_len=SPOOL_PUB_LEN)
    mac = _unb64u(obj["mac"], min_len=SPOOL_MAC_LEN, max_len=SPOOL_MAC_LEN)
    return SpoolBinding(pub=pub, mac=mac)


def read_vault(path: str | os.PathLike, *, allow_transfer_only: bool = False) -> Vault:
    """Read and strictly parse the vault file (public metadata only)."""
    try:
        data = _read_limited(Path(path), MAX_VAULT_BYTES)
    except (OSError, ValueError):
        raise VaultError(_OPEN_FAILED) from None
    return parse_vault(data, allow_transfer_only=allow_transfer_only)


# ── wrapping ───────────────────────────────────────────────────────────────


def _aad(vault_id: str, slot: Slot) -> bytes:
    return _canonical([AAD_DOMAIN, vault_id, slot.kind, slot.id, slot.params()])


def _wrap(vault_id: str, spec: SlotSpec, dek: bytes | bytearray) -> Slot:
    if not isinstance(spec, SlotSpec) or spec.kind not in KINDS:
        raise VaultPolicyError("unknown slot spec")
    sid = _b64u(secrets.token_bytes(SLOT_ID_LEN))
    nonce = secrets.token_bytes(NONCE_LEN)
    kek: bytearray
    if spec.kind == KIND_PASSPHRASE:
        if spec.passphrase is None:
            raise VaultPolicyError("passphrase slot needs a passphrase")
        m, t, p = ARGON2_MEMORY_KIB, ARGON2_ITERATIONS, ARGON2_LANES
        if m < MIN_ARGON2_MEMORY_KIB or t < MIN_ARGON2_ITERATIONS or p < MIN_ARGON2_LANES:
            raise VaultPolicyError("Argon2id creation cost is below the minimum")
        salt = secrets.token_bytes(SALT_LEN)
        pw = _passphrase_bytes(spec.passphrase)
        try:
            kek = _argon2_kek(pw, salt, m, t, p)
        finally:
            zeroize(pw)
        shell = Slot(KIND_PASSPHRASE, sid, nonce, b"", salt=salt, m=m, t=t, p=p)
    else:
        _check_key(spec.kek, "kek")
        kek = bytearray(spec.kek)  # type: ignore[arg-type]
        if spec.kind == KIND_TRANSFER:
            if not spec.credential_id:
                raise VaultPolicyError("transfer slot needs a credential id")
            shell = Slot(KIND_TRANSFER, sid, nonce, b"", cred=bytes(spec.credential_id), exp=spec.expires)
        else:
            shell = Slot(KIND_DEVICE2, sid, nonce, b"")
    try:
        ct = AESGCM(kek).encrypt(nonce, bytes(dek), _aad(vault_id, shell))
    finally:
        zeroize(kek)
    return replace(shell, ct=ct)


def _unwrap(vault_id: str, slot: Slot, kek: bytes | bytearray) -> bytearray | None:
    try:
        out = AESGCM(bytes(kek)).decrypt(slot.nonce, slot.ct, _aad(vault_id, slot))
    except (InvalidTag, ValueError, TypeError):
        return None
    if len(out) != KEY_LEN:
        return None
    return bytearray(out)


def _try_open(vault: Vault, *, kek, passphrase, kind, now: float | None) -> tuple[bytearray, str]:
    if kind is not None and kind not in KINDS:
        raise VaultError(_OPEN_FAILED)
    if kek is not None and (not isinstance(kek, (bytes, bytearray, memoryview)) or len(kek) != KEY_LEN):
        raise VaultError(_OPEN_FAILED)
    pw: bytearray | None = None
    if passphrase is not None:
        try:
            pw = _passphrase_bytes(passphrase)
        except VaultPolicyError:
            raise VaultError(_OPEN_FAILED) from None
    current = time.time() if now is None else now
    try:
        for slot in vault.slots:
            if kind is not None and slot.kind != kind:
                continue
            if slot.kind == KIND_PASSPHRASE:
                if pw is None:
                    continue
                try:
                    slot_kek = _argon2_kek(pw, slot.salt or b"", slot.m or 0, slot.t or 0, slot.p or 0)
                except (ValueError, MemoryError):
                    continue
                try:
                    dek = _unwrap(vault.vault_id, slot, slot_kek)
                finally:
                    zeroize(slot_kek)
            elif slot.kind == KIND_TRANSFER:
                # Transfer slots open only when asked for by kind.
                if kek is None or kind != KIND_TRANSFER:
                    continue
                if slot.exp is not None and current >= slot.exp:
                    continue
                dek = _unwrap(vault.vault_id, slot, kek)
            else:
                if kek is None:
                    continue
                dek = _unwrap(vault.vault_id, slot, kek)
            if dek is not None:
                return dek, slot.id
    finally:
        zeroize(pw)
    raise VaultError(_OPEN_FAILED)


# ── public vault API ───────────────────────────────────────────────────────


def _fresh_dek() -> bytearray:
    return bytearray(secrets.token_bytes(KEY_LEN))


def new_dek() -> bytearray:
    """A fresh random 256-bit data key."""
    return _fresh_dek()


def _as_specs(slot_spec: SlotSpec | Iterable[SlotSpec]) -> list[SlotSpec]:
    specs = [slot_spec] if isinstance(slot_spec, SlotSpec) else list(slot_spec)
    if not specs or len(specs) > MAX_SLOTS:
        raise VaultPolicyError(f"need 1-{MAX_SLOTS} slots")
    if not any(s.kind != KIND_TRANSFER for s in specs):
        raise VaultPolicyError("a vault needs at least one non-transfer slot")
    return specs


def _build(vault_id: str, specs: Sequence[SlotSpec], dek: bytes | bytearray) -> Vault:
    return Vault(vault_id=vault_id, slots=tuple(_wrap(vault_id, s, dek) for s in specs))


def new_vault_id() -> bytes:
    """A fresh random vault id (16 bytes)."""
    return secrets.token_bytes(VAULT_ID_LEN)


def create_vault(path: str | os.PathLike, slot_spec: SlotSpec | Iterable[SlotSpec], *,
                 vault_id: str | bytes | bytearray | None = None) -> tuple[Vault, bytearray]:
    """Create a new vault with a fresh DEK. Refuses to overwrite a file.

    *vault_id* (16 bytes, or their base64url) is used when given, so a caller
    that announced the id beforehand (the locked launcher) gets slots bound to
    it: a ``device2`` KEK is salted with the vault id and is derived by the
    desktop app before the vault exists. Otherwise a random id is chosen.
    """
    path = Path(path)
    if path.exists():
        raise VaultPolicyError("a vault already exists at this path")
    specs = _as_specs(slot_spec)
    vault_id = _b64u(_vault_id_bytes(vault_id) if vault_id is not None else new_vault_id())
    dek = _fresh_dek()
    try:
        vault = _build(vault_id, specs, dek)
        _atomic_write(path, vault.to_bytes())
    except BaseException:
        zeroize(dek)
        raise
    return vault, dek


def open_vault_slot(path: str | os.PathLike, kek: bytes | bytearray | None = None,
                    passphrase: str | bytes | bytearray | None = None, kind: str | None = None,
                    *, now: float | None = None) -> tuple[bytearray, str]:
    """Like :func:`open_vault` but also returns the id of the slot that opened."""
    if kek is None and passphrase is None:
        raise VaultError(_OPEN_FAILED)
    vault = read_vault(path)
    return _try_open(vault, kek=kek, passphrase=passphrase, kind=kind, now=now)


def open_vault(path: str | os.PathLike, kek: bytes | bytearray | None = None,
               passphrase: str | bytes | bytearray | None = None, kind: str | None = None,
               *, now: float | None = None) -> bytearray:
    """Return the DEK, or raise :class:`VaultError`.

    A ``kek`` tries ``device2`` slots, a ``passphrase`` tries passphrase
    slots. Transfer slots are tried only with ``kind="transfer"``; expired
    transfer slots never open. ``kind`` restricts the attempt to one kind.
    """
    dek, _sid = open_vault_slot(path, kek=kek, passphrase=passphrase, kind=kind, now=now)
    return dek


def add_slot(path: str | os.PathLike, spec: SlotSpec, *, kek: bytes | bytearray | None = None,
             passphrase: str | bytes | bytearray | None = None, kind: str | None = None) -> str:
    """Add a slot. The caller proves access with an existing slot's secret.

    Returns the new slot id.
    """
    vault = read_vault(path)
    if len(vault.slots) >= MAX_SLOTS:
        raise VaultPolicyError("vault has the maximum number of slots")
    dek, _sid = _try_open(vault, kek=kek, passphrase=passphrase, kind=kind, now=None)
    try:
        slot = _wrap(vault.vault_id, spec, dek)
    finally:
        zeroize(dek)
    _atomic_write(Path(path), replace(vault, slots=vault.slots + (slot,)).to_bytes())
    return slot.id


def _remove(path: Path, slot_id: str, *, require_kind: str | None) -> None:
    vault = read_vault(path)
    target = vault.slot(slot_id) if type(slot_id) is str else None
    if target is None or (require_kind is not None and target.kind != require_kind):
        raise VaultPolicyError("no such slot")
    remaining = tuple(s for s in vault.slots if s.id != slot_id)
    if not any(s.kind != KIND_TRANSFER for s in remaining):
        raise VaultPolicyError("refusing to remove the last non-transfer slot")
    _atomic_write(path, replace(vault, slots=remaining).to_bytes())


def remove_slot(path: str | os.PathLike, slot_id: str) -> None:
    """Remove a slot. Never removes the last non-transfer slot."""
    _remove(Path(path), slot_id, require_kind=None)


def consume_transfer_slot(path: str | os.PathLike, slot_id: str) -> None:
    """Remove a transfer slot after a successful import, atomically.

    Call this right after ``open_vault(..., kind="transfer")`` succeeds, and
    delete the fob credential, so a copy of the bundle cannot be opened again.
    """
    _remove(Path(path), slot_id, require_kind=KIND_TRANSFER)


def transfer_vault_bytes(vault_id: str | bytes | bytearray, spec: SlotSpec,
                         dek: bytes | bytearray) -> bytes:
    """The vault of a moved data dir bundle: one transfer slot, nothing else.

    No ``device2`` or passphrase slot ever goes into a bundle, so the bundle
    opens only with the security key that made ``spec``'s KEK.
    """
    if not isinstance(spec, SlotSpec) or spec.kind != KIND_TRANSFER:
        raise VaultPolicyError("a bundle vault holds one transfer slot")
    _check_key(dek, "dek")
    vid = _b64u(_vault_id_bytes(vault_id))
    return Vault(vault_id=vid, slots=(_wrap(vid, spec, dek),)).to_bytes()


def open_transfer_vault(data: bytes, kek: bytes | bytearray, *,
                        now: float | None = None) -> tuple[bytearray, Vault]:
    """Open a bundle vault (exactly one transfer slot, no spool) with its KEK.

    Returns the DEK and the parsed vault. Anything else, an expired slot or
    a wrong KEK raises :class:`VaultError`.
    """
    vault = parse_vault(data, allow_transfer_only=True)
    if len(vault.slots) != 1 or vault.slots[0].kind != KIND_TRANSFER or vault.spool is not None:
        raise VaultError(_OPEN_FAILED)
    dek, _sid = _try_open(vault, kek=kek, passphrase=None, kind=KIND_TRANSFER, now=now)
    return dek, vault


def rekey(path: str | os.PathLike, old_dek: bytes | bytearray,
          slot_secrets: SlotSpec | Iterable[SlotSpec], *,
          new_dek: bytes | bytearray | None = None) -> bytearray:
    """Replace the DEK and every slot; return the new DEK.

    ``slot_secrets`` lists the slots of the new vault. At least one of them
    must open an existing slot to exactly ``old_dek``, which both proves
    access and confirms ``old_dek``. Old transfer slots are dropped unless
    listed again. The vault id is kept, so ``derive_device2_kek`` outputs
    stay valid.

    To avoid losing data on a crash, a caller may pass ``new_dek`` (from
    :func:`new_dek`), reseal its files under it to temporary paths, then call
    this to commit the vault, then move the resealed files into place.
    """
    _check_key(old_dek, "old_dek")
    specs = _as_specs(slot_secrets)
    vault = read_vault(path)
    confirmed = False
    for spec in specs:
        try:
            got, _sid = _try_open(vault, kek=spec.kek, passphrase=spec.passphrase,
                                  kind=spec.kind, now=None)
        except VaultError:
            continue
        try:
            if hmac.compare_digest(bytes(got), bytes(old_dek)):
                confirmed = True
                break
        finally:
            zeroize(got)
    if not confirmed:
        raise VaultError(_OPEN_FAILED)
    if new_dek is not None:
        _check_key(new_dek, "new_dek")
        dek = bytearray(new_dek)
    else:
        dek = _fresh_dek()
    try:
        new_vault = _build(vault.vault_id, specs, dek)
        if vault.spool is not None and spool_binding_ok(vault, old_dek):
            # Carried over, re-bound to the new DEK. A binding whose MAC does
            # not hold under the old DEK is dropped, never re-blessed.
            new_vault = replace(new_vault, spool=_bind_spool(vault.vault_id, vault.spool.pub, dek))
        _atomic_write(Path(path), new_vault.to_bytes())
    except BaseException:
        zeroize(dek)
        raise
    return dek


# ── spool public key binding ───────────────────────────────────────────────


def _spool_mac(vault_id: str, pub: bytes, dek: bytes | bytearray) -> bytes:
    key = subkey(dek, SPOOL_MAC_SUBKEY)
    try:
        msg = _canonical([SPOOL_MAC_DOMAIN, vault_id, SPOOL_ALG, _b64u(pub)])
        return hmac.new(bytes(key), msg, "sha384").digest()
    finally:
        zeroize(key)


def _bind_spool(vault_id: str, pub: bytes, dek: bytes | bytearray) -> SpoolBinding:
    if not isinstance(pub, (bytes, bytearray)) or len(pub) != SPOOL_PUB_LEN:
        raise VaultPolicyError(f"spool public key must be {SPOOL_PUB_LEN} bytes")
    return SpoolBinding(pub=bytes(pub), mac=_spool_mac(vault_id, bytes(pub), dek))


def spool_binding_ok(vault: Vault, dek: bytes | bytearray) -> bool:
    """Whether the vault's spool key carries a valid MAC under ``dek``."""
    _check_key(dek, "dek")
    if vault.spool is None:
        return False
    want = _spool_mac(vault.vault_id, vault.spool.pub, dek)
    return hmac.compare_digest(want, vault.spool.mac)


def verified_spool_public_key(path: str | os.PathLike, dek: bytes | bytearray) -> bytes | None:
    """The spool public key after checking its MAC under ``dek``.

    Returns None when the vault has no spool key. Raises :class:`VaultError`
    when the key or its MAC was changed (or ``dek`` is not this vault's DEK).
    """
    vault = read_vault(path)
    if vault.spool is None:
        return None
    if not spool_binding_ok(vault, dek):
        raise VaultError(_OPEN_FAILED)
    return vault.spool.pub


def set_spool_public_key(path: str | os.PathLike, dek: bytes | bytearray,
                         pub: bytes | None) -> None:
    """Bind ``pub`` (or remove the binding with None) under ``dek``. Atomic.

    The caller must hold this vault's DEK: a binding made with another key
    fails :func:`verified_spool_public_key` at the next unlock.
    """
    _check_key(dek, "dek")
    vault = read_vault(path)
    spool = None if pub is None else _bind_spool(vault.vault_id, pub, dek)
    _atomic_write(Path(path), replace(vault, spool=spool).to_bytes())


# ── sealed files ───────────────────────────────────────────────────────────


def seal_bytes(data: bytes, dek: bytes | bytearray, label: str) -> bytes:
    """``PXS1 || nonce || AES-256-GCM(subkey(dek, "file:"+label))``."""
    lab = _label_bytes(label)
    key = subkey(dek, "file:" + label)
    try:
        nonce = secrets.token_bytes(NONCE_LEN)
        ct = AESGCM(key).encrypt(nonce, bytes(data), SEALED_MAGIC + lab)
    finally:
        zeroize(key)
    return SEALED_MAGIC + nonce + ct


def open_bytes(blob: bytes, dek: bytes | bytearray, label: str) -> bytes:
    lab = _label_bytes(label)
    if (not isinstance(blob, (bytes, bytearray)) or len(blob) < len(SEALED_MAGIC) + NONCE_LEN + TAG_LEN
            or bytes(blob[:4]) != SEALED_MAGIC):
        raise VaultError(_SEALED_FAILED)
    key = subkey(dek, "file:" + label)
    try:
        nonce = bytes(blob[4:4 + NONCE_LEN])
        return AESGCM(key).decrypt(nonce, bytes(blob[4 + NONCE_LEN:]), SEALED_MAGIC + lab)
    except (InvalidTag, ValueError):
        raise VaultError(_SEALED_FAILED) from None
    finally:
        zeroize(key)


def seal_file(path: str | os.PathLike, data: bytes, dek: bytes | bytearray, label: str) -> None:
    """Seal ``data`` to ``path`` (atomic, 0600)."""
    _atomic_write(Path(path), seal_bytes(data, dek, label))


def open_file(path: str | os.PathLike, dek: bytes | bytearray, label: str) -> bytes:
    """Open a sealed file. Wrong label, truncation or tampering: VaultError."""
    _label_bytes(label)
    try:
        with open(path, "rb") as fh:
            blob = fh.read()
    except OSError:
        raise VaultError(_SEALED_FAILED) from None
    return open_bytes(blob, dek, label)


__all__ = [
    "VAULT_FILE", "VaultError", "VaultPolicyError", "Vault", "Slot", "SlotSpec",
    "device2_slot", "passphrase_slot", "transfer_slot", "derive_device2_kek", "subkey",
    "transfer_kek", "transfer_vault_bytes", "open_transfer_vault",
    "new_dek", "new_vault_id", "create_vault", "open_vault", "open_vault_slot", "read_vault", "parse_vault",
    "add_slot", "remove_slot", "consume_transfer_slot", "rekey", "seal_bytes", "open_bytes",
    "seal_file", "open_file", "zeroize", "SpoolBinding", "spool_binding_ok",
    "verified_spool_public_key", "set_spool_public_key", "remove_stale_temps",
]
