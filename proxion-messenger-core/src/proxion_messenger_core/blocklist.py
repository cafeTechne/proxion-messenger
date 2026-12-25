"""Blocklist management for filtering unwanted WebIDs."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Set

class Blocklist:
    """Manages a persistent list of blocked WebIDs."""
    
    LABEL = "blocklist"

    def __init__(self, storage_path: str, sealer=None):
        self.storage_path = Path(storage_path)
        self.blocked_webids: Set[str] = set()
        # With a DataSealer the file is sealed. A plaintext file found then is
        # still honoured (extra blocks only make the gateway stricter), then
        # rewritten sealed.
        self._sealer = sealer
        self.load()

    def _write_atomic(self, data: list[str]):
        """Write blocklist atomically."""
        tmp = self.storage_path.with_suffix(".tmp")
        bak = self.storage_path.with_suffix(".bak")

        if self._sealer is not None:
            if self.storage_path.exists():
                import shutil
                shutil.copy2(self.storage_path, bak)
            self._sealer.write(self.storage_path, json.dumps(data).encode("utf-8"), self.LABEL)
            return

        with open(tmp, "w") as f:
            json.dump(data, f, indent=2)
            
        if self.storage_path.exists():
            import shutil
            shutil.copy2(self.storage_path, bak)
            
        tmp.replace(self.storage_path)

    def load(self):
        """Load blocked WebIDs from disk."""
        if not self.storage_path.exists():
            return
        if self._sealer is not None:
            self._load_sealed()
            return
        try:
            with open(self.storage_path, "r") as f:
                data = json.load(f)
                self.blocked_webids = set(data)
        except Exception:
            self.blocked_webids = set()

    def _load_sealed(self):
        from .data_seal import is_sealed_file
        if is_sealed_file(self.storage_path):
            try:
                self.blocked_webids = set(json.loads(self._sealer.read(self.storage_path, self.LABEL)))
            except Exception:
                import logging
                logging.getLogger(__name__).error(
                    "Sealed blocklist cannot be opened; moved aside as .unreadable")
                self.blocked_webids = set()
                try:
                    self.storage_path.replace(self.storage_path.with_suffix(".unreadable"))
                except OSError:
                    pass
            return
        try:
            with open(self.storage_path, "r") as f:
                self.blocked_webids = set(json.load(f))
        except Exception:
            self.blocked_webids = set()
        self.save()
        bak = self.storage_path.with_suffix(".bak")
        if bak.exists() and not is_sealed_file(bak):
            bak.unlink()

    def save(self):
        """Save blocked WebIDs to disk."""
        self._write_atomic(list(self.blocked_webids))

    def block(self, webid: str):
        """Block a WebID."""
        self.blocked_webids.add(webid)
        self.save()

    def unblock(self, webid: str):
        """Unblock a WebID."""
        if webid in self.blocked_webids:
            self.blocked_webids.remove(webid)
            self.save()

    def is_blocked(self, webid: str) -> bool:
        """Check if a WebID is blocked."""
        return webid in self.blocked_webids
