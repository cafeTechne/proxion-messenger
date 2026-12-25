"""Admission tags and quotas for PXE1 envelopes (docs/RELAY_ENVELOPE.md "Admission").

Each contact gets a random 32-byte admission key from this gateway and tags
the envelopes it sends here with it (:func:`relay_envelope.admission_tag`).
A gateway, locked or not, tries every key it holds on every envelope, charges
the matching key's quota (or the shared stranger quota when nothing matches)
and then drops the tag, so nothing stored says which key admitted an item.

The keys live in two places. The unlocked gateway keeps them in its database
(which peer has which key). The locked gateway cannot open the database, so
the unlocked one also writes ``admission.keys``: a list of slots, the issued
keys and random decoys, with no names or dids, in a new random order at each
write. The slot count is a power of two (at least :data:`MIN_SLOTS`) and only
changes when the issued keys outgrow it. An issued key replaces a decoy, a
withdrawn key is replaced by a fresh decoy, so between two copies of the file
a reader sees one key leave and one arrive whether a contact was added or
removed.

Quotas count durable envelopes (``eph`` 0) per window. The window is the
clock's day (the inbound key epoch), the same in both phases, and the
counters move from the locked face into the unlocked gateway at unlock, so
the moment of an unlock or a lock changes nothing a sender can count. See
the module docs in ``docs/RELAY_ENVELOPE.md`` for the reasoning.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import struct
from pathlib import Path
from typing import Iterable, Optional

from . import gateway_vault as gv
from . import inbound_keys
from . import relay_envelope as re_

FILE_NAME = "admission.keys"
MAGIC = b"PXA1"
KEY_BYTES = re_.ADM_KEY_BYTES
MIN_SLOTS = 16
MAX_SLOTS = 4096

# Quotas per window (the clock's day), for durable envelopes only.
PER_KEY_ITEMS = 1000  # half of locked_spool.MAX_ITEMS: no single contact can fill the spool
STRANGER_ITEMS = 100
STRANGER_BYTES = 8 * 1024 * 1024
_MAX_COUNTED_KEYS = 2 * MAX_SLOTS

_NO_TAG = bytes(re_.ADM_BYTES)


def _tag(key: bytes, epoch: int, box_digest: bytes) -> bytes:
    return re_.admission_tag(key, epoch, b"", box_digest=box_digest)


def new_key() -> bytes:
    return secrets.token_bytes(KEY_BYTES)


# ── the slot list ──────────────────────────────────────────────────────────


def _slot_count(n_real: int) -> int:
    size = MIN_SLOTS
    while size < n_real:
        size *= 2
    return size


def update_slots(slots: Iterable[bytes], real: Iterable[bytes]) -> list[bytes]:
    """The slot list for the issued keys *real*, changed as little as possible.

    A slot that is not an issued key is a decoy (a withdrawn key has already
    been replaced, see :func:`withdraw`). A new key takes the place of a random
    decoy; when none is left the list doubles with fresh decoys. The list never
    shrinks, so its size only says how many keys were issued at most.
    """
    real_set = {bytes(k) for k in real if len(k) == KEY_BYTES}
    seen: set = set()
    out = []
    for k in slots:
        k = bytes(k)
        if len(k) == KEY_BYTES and k not in seen:
            seen.add(k)
            out.append(k)
    decoys = [i for i, k in enumerate(out) if k not in real_set]
    for k in sorted(real_set - seen):
        if decoys:
            out[decoys.pop(secrets.randbelow(len(decoys)))] = k
        else:
            out.append(k)
    want = _slot_count(len(out))
    while len(out) < want:
        out.append(new_key())
    secrets.SystemRandom().shuffle(out)
    return out[:MAX_SLOTS]


def withdraw(slots: Iterable[bytes], key: bytes) -> list[bytes]:
    """Replace the issued *key* by a fresh decoy (a withdrawn key never stays
    in the list, not even as a decoy)."""
    return [new_key() if bytes(k) == bytes(key) else bytes(k) for k in slots]


def encode_file(slots: list[bytes]) -> bytes:
    if len(slots) > MAX_SLOTS or any(len(k) != KEY_BYTES for k in slots):
        raise ValueError("bad admission slots")
    order = list(slots)
    secrets.SystemRandom().shuffle(order)
    return MAGIC + struct.pack(">H", len(order) % 65536) + b"".join(order)


def decode_file(blob: bytes) -> list[bytes]:
    if len(blob) < 6 or blob[:4] != MAGIC:
        raise ValueError("not an admission key file")
    n = struct.unpack(">H", blob[4:6])[0]
    if n > MAX_SLOTS or len(blob) != 6 + n * KEY_BYTES:
        raise ValueError("bad admission key file")
    return [bytes(blob[6 + i * KEY_BYTES:6 + (i + 1) * KEY_BYTES]) for i in range(n)]


def file_path(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / FILE_NAME


def write_file(data_dir: os.PathLike | str, slots: list[bytes]) -> None:
    gv._atomic_write(file_path(data_dir), encode_file(slots))


def read_file(data_dir: os.PathLike | str) -> list[bytes]:
    """The slots in ``admission.keys``, or ``[]`` when it is missing or malformed."""
    p = file_path(data_dir)
    try:
        if p.stat().st_size > 6 + MAX_SLOTS * KEY_BYTES:
            return []
        return decode_file(p.read_bytes())
    except (OSError, ValueError):
        return []


def remove_file(data_dir: os.PathLike | str) -> None:
    try:
        os.unlink(file_path(data_dir))
    except FileNotFoundError:
        pass


# ── matching and quotas ────────────────────────────────────────────────────


class AdmissionKeys:
    """The slots one phase tries on every envelope."""

    def __init__(self, slots: Iterable[bytes] = ()):
        self.slots = [bytes(k) for k in slots if len(k) == KEY_BYTES][:MAX_SLOTS]

    def match(self, epoch: int, box: bytes, adm: Optional[bytes]) -> Optional[bytes]:
        """The slot whose tag is *adm*, else None.

        Every slot is tried, with no early exit, and an absent tag is compared
        like a present one, so the work does not depend on whether or where a
        key matched.
        """
        digest = hashlib.sha384(box).digest()
        probe = adm if isinstance(adm, (bytes, bytearray)) and len(adm) == re_.ADM_BYTES else _NO_TAG
        found = None
        for k in self.slots:
            ok = hmac.compare_digest(_tag(k, epoch, digest), probe)
            found = k if ok else found
        return found if adm is not None else None


class AdmissionQuota:
    """Counts of durable envelopes taken in the current window."""

    def __init__(self):
        self._window: Optional[int] = None
        self._per_key: dict[bytes, int] = {}
        self._stranger_items = 0
        self._stranger_bytes = 0

    def _roll(self) -> None:
        w = inbound_keys.epoch_at(inbound_keys.now())
        if w != self._window:
            self._window = w
            self._per_key = {}
            self._stranger_items = 0
            self._stranger_bytes = 0

    @staticmethod
    def _kid(key: bytes) -> bytes:
        return hashlib.sha256(b"proxion-adm-quota|" + key).digest()

    def reserve(self, key: Optional[bytes], nbytes: int) -> bool:
        """Charge one item (and *nbytes* for a stranger). False: over quota."""
        self._roll()
        if key is not None:
            kid = self._kid(key)
            n = self._per_key.get(kid, 0)
            if n >= PER_KEY_ITEMS:
                return False
            if kid not in self._per_key and len(self._per_key) >= _MAX_COUNTED_KEYS:
                return False
            self._per_key[kid] = n + 1
            return True
        if self._stranger_items >= STRANGER_ITEMS or self._stranger_bytes + nbytes > STRANGER_BYTES:
            return False
        self._stranger_items += 1
        self._stranger_bytes += nbytes
        return True

    def release(self, key: Optional[bytes], nbytes: int) -> None:
        """Give back a reservation the envelope did not use (it was not taken)."""
        if key is not None:
            kid = self._kid(key)
            if self._per_key.get(kid, 0) > 0:
                self._per_key[kid] -= 1
            return
        self._stranger_items = max(0, self._stranger_items - 1)
        self._stranger_bytes = max(0, self._stranger_bytes - nbytes)


__all__ = [
    "AdmissionKeys", "AdmissionQuota", "FILE_NAME", "PER_KEY_ITEMS", "STRANGER_ITEMS",
    "STRANGER_BYTES", "update_slots", "withdraw", "read_file", "write_file", "remove_file",
    "encode_file", "decode_file", "new_key",
]
