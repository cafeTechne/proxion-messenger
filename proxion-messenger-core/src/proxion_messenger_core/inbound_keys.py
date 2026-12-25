"""The gateway's inbound keys: the MLKEM1024-P384 keys senders seal PXE1 to.

Epochs are one day long and follow the clock: epoch ``n`` covers Unix time
``[n * 86400, (n + 1) * 86400)``. Whenever the gateway has its data key (at
unlock, at the first start of a vaulted gateway, and on a timer while it
runs) it makes sure keys exist for the current epoch and the next
:data:`HORIZON` epochs. Each key's descriptor is signed once, when the key is
made (Ed25519 identity key and ML-DSA-87, :func:`relay_envelope.build_descriptor`),
and stored; nothing is re-signed at a later start.

What discovery shows is :func:`published`, a pure function of the stored
descriptors and the clock: the current epoch's descriptor and the next one.
Topping up only adds far-future epochs, so publishing never changes at the
moment of an unlock, only at epoch boundaries. A locked gateway serves the
same function over the descriptors kept in ``public.json``; past the last
stored epoch the last key stays current.

The private halves (32-byte KEM seeds) are sealed under the data key in one
file, ``inbound.keys`` (label ``inbound-keys``). A key is deleted 2 days after
its epoch ends. The file also keeps the ML-DSA-87 binding of the gateway's
did (``pq_sig_bind``), signed once, so discovery stays byte-identical across
restarts and between the locked and unlocked phases.

A file written before descriptor version 2 and binding version 2 (ML-DSA
signed with a context string) is signed again once at load, over the same
keys, and stored.

See ``docs/RELAY_ENVELOPE.md``.
"""
from __future__ import annotations

import json
import logging
import os
import time
from pathlib import Path
from typing import Callable, Iterable, Optional

from . import gateway_vault as gv
from . import relay_envelope as re_
from .pq_kem import MLKEM1024_P384_PUB_BYTES, MLKEM1024_P384_SEED_BYTES, kem1024_keypair

_log = logging.getLogger(__name__)

KEYS_FILE = "inbound.keys"
LABEL = "inbound-keys"
FILE_VERSION = 1
EPOCH_SECONDS = 86400
HORIZON = 30                      # epochs kept ahead of the current one
KEEP_AFTER_END = 2 * EPOCH_SECONDS
MAX_STORED = HORIZON + 8          # what a well-formed file can hold

# Tests replace this to move the clock.
clock: Callable[[], float] = time.time


def now() -> int:
    return int(clock())


def epoch_at(t: float) -> int:
    return int(t) // EPOCH_SECONDS


def window(epoch: int) -> tuple[int, int]:
    return epoch * EPOCH_SECONDS, (epoch + 1) * EPOCH_SECONDS


def published(descriptors: Iterable[dict], t: float) -> list[dict]:
    """The descriptors discovery shows at time *t*: ``[current, next]``.

    Current is the stored epoch ``<=`` the clock's epoch that is highest (the
    last key stays current past the end of the stored set), else the lowest
    stored epoch. Next is the epoch after current, when stored.
    """
    by_epoch: dict[int, dict] = {}
    for d in descriptors:
        if isinstance(d, dict) and type(d.get("epoch")) is int:
            by_epoch[d["epoch"]] = d
    if not by_epoch:
        return []
    e = epoch_at(t)
    past = [x for x in by_epoch if x <= e]
    cur = max(past) if past else min(by_epoch)
    out = [by_epoch[cur]]
    if cur + 1 in by_epoch:
        out.append(by_epoch[cur + 1])
    return out


class InboundKeys:
    """The stored inbound keys of one gateway identity. Holds the seeds in memory."""

    def __init__(self, path: Path, sealer, did: str, ed_priv, pq_priv):
        self.path = Path(path)
        self._sealer = sealer
        self.did = did
        self._ed = ed_priv
        self._pq = pq_priv
        self._pq_pub_b64 = re_.b64u(pq_priv.public_key().public_bytes_raw())
        self._keys: dict[int, tuple[bytearray, dict]] = {}
        self.bind: Optional[dict] = None
        self.reset = False  # the file was missing, unreadable or for another identity

    # ── load and save ──────────────────────────────────────────────────────

    @classmethod
    def open(cls, data_dir: os.PathLike | str, sealer, did: str, ed_priv, pq_priv) -> "InboundKeys":
        ks = cls(Path(data_dir) / KEYS_FILE, sealer, did, ed_priv, pq_priv)
        ks._load()
        changed = ks._resign_old()
        if ks.bind is None:
            # ML-DSA signing is randomised: sign once, keep it, so discovery
            # does not change at a restart.
            ks.bind = re_.build_pq_sig_binding(did, ed_priv, pq_priv)
            changed = True
        if changed:
            ks._save()
        return ks

    def _load(self) -> None:
        if not self.path.exists():
            self.reset = True
            return
        try:
            doc = json.loads(self._sealer.read(self.path, LABEL))
        except Exception:
            _log.warning("the inbound keys did not open; new ones are made")
            self.reset = True
            return
        if (not isinstance(doc, dict) or doc.get("v") != FILE_VERSION or doc.get("did") != self.did
                or doc.get("pq_sig_pub") != self._pq_pub_b64):
            self.reset = True  # another identity (restored), or not ours
            return
        bind = doc.get("bind")
        if re_.is_current_binding(bind):
            self.bind = {k: bind[k] for k in ("v", "ed25519", "mldsa87")}
        elif bind is not None:
            _log.info("the stored pq_sig_bind is an older version; it is signed again")
        keys = doc.get("keys")
        if not isinstance(keys, list):
            return
        for k in keys[:MAX_STORED]:
            try:
                epoch, seed, desc = k["epoch"], re_.unb64u(k["seed"], 64), k["desc"]
                if (type(epoch) is int and len(seed) == MLKEM1024_P384_SEED_BYTES
                        and isinstance(desc, dict) and desc.get("epoch") == epoch
                        and desc.get("did") == self.did):
                    self._keys[epoch] = (bytearray(seed), desc)
            except (KeyError, TypeError, re_.EnvelopeError):
                continue

    def _resign_old(self) -> bool:
        """Sign again, over the same key and window, every stored descriptor of
        an older version. Keeping the keys lets envelopes already sealed to
        them still open. True when anything was signed again."""
        old = [e for e, (_s, d) in self._keys.items() if d.get("v") != re_.DESCRIPTOR_VERSION]
        if not old:
            return False
        keys = dict(self._keys)
        for e in old:
            seed = keys[e][0]
            pub, _seed = kem1024_keypair(bytes(seed))
            nb, na = window(e)
            try:
                desc = re_.build_descriptor(self.did, e, nb, na, pub, self._ed, self._pq)
            except re_.EnvelopeError:
                gv.zeroize(keys.pop(e)[0])  # not a well-formed epoch: drop it
                continue
            keys[e] = (seed, {k: desc[k] for k in sorted(desc)})
        self._keys = keys
        _log.info("signed %d inbound key descriptors of an older version again", len(old))
        return True

    def _save(self) -> None:
        doc = {
            "v": FILE_VERSION, "did": self.did, "pq_sig_pub": self._pq_pub_b64, "bind": self.bind,
            "keys": [{"epoch": e, "seed": re_.b64u(bytes(s)), "desc": d}
                     for e, (s, d) in sorted(self._keys.items())],
        }
        self._sealer.write(self.path, json.dumps(doc, sort_keys=True, separators=(",", ":")).encode(), LABEL)

    # ── the schedule ───────────────────────────────────────────────────────

    def ensure(self, t: Optional[float] = None) -> bool:
        """Prune keys past their keep time and make the missing ones from the
        current epoch to the horizon. Saves and returns True when anything changed.

        The new set is built aside and swapped in whole, so readers on other
        threads (discovery, the snapshot) never see it half changed.
        """
        t = now() if t is None else t
        keys = dict(self._keys)
        gone = [keys.pop(e) for e in list(keys) if t >= window(e)[1] + KEEP_AFTER_END]
        e0 = epoch_at(t)
        added = False
        for e in range(e0, e0 + HORIZON + 1):
            if e in keys:
                continue
            pub, seed = kem1024_keypair()
            nb, na = window(e)
            desc = re_.build_descriptor(self.did, e, nb, na, pub, self._ed, self._pq)
            # Members in sorted order, as they come back from the file, so a
            # restart serves the same bytes.
            desc = {k: desc[k] for k in sorted(desc)}
            keys[e] = (bytearray(seed), desc)
            added = True
        if not gone and not added:
            return False
        self._keys = keys
        self._save()
        for seed, _d in gone:
            gv.zeroize(seed)
        return True

    # ── what others read ───────────────────────────────────────────────────

    def descriptors(self) -> list[dict]:
        """Every stored descriptor, by epoch (public data)."""
        return [d for _e, (_s, d) in sorted(self._keys.items())]

    def published(self, t: Optional[float] = None) -> list[dict]:
        return published(self.descriptors(), now() if t is None else t)

    def keys_by_epoch(self) -> dict[int, tuple[bytes, bytes]]:
        """``{epoch: (seed, pub)}`` for :func:`relay_envelope.open_envelope`."""
        out = {}
        for e, (s, d) in self._keys.items():
            out[e] = (bytes(s), re_.unb64u(d["pub"], 4 * MLKEM1024_P384_PUB_BYTES))
        return out

    def key_for(self, epoch: int) -> dict[int, tuple[bytes, bytes]]:
        """``{epoch: (seed, pub)}`` for one epoch, or ``{}``: what opening one box needs."""
        got = self._keys.get(epoch) if type(epoch) is int else None
        if got is None:
            return {}
        s, d = got
        return {epoch: (bytes(s), re_.unb64u(d["pub"], 4 * MLKEM1024_P384_PUB_BYTES))}

    def epochs(self) -> list[int]:
        return sorted(self._keys)

    def close(self) -> None:
        for seed, _d in self._keys.values():
            gv.zeroize(seed)
        self._keys.clear()


__all__ = [
    "InboundKeys", "published", "epoch_at", "window", "now",
    "KEYS_FILE", "LABEL", "EPOCH_SECONDS", "HORIZON", "KEEP_AFTER_END",
]
