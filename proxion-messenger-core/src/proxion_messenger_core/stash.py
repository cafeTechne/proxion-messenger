"""A directory-backed key-value store (the gateway's and CLI's local stash)."""

from __future__ import annotations

from pathlib import Path


STASH_LABEL = "stash"


def _bind(key: str) -> str:
    return key.replace("\\", "/")


class SimpleStash:
    """A simple key-value store for storing data in a directory.

    With a ``sealer`` (a :class:`DataSealer`) every value is sealed and bound
    to its key; a value that is plaintext, tampered or moved to another key
    reads as missing.
    """

    def __init__(self, stash_dir: Path, sealer=None):
        self.dir = stash_dir
        self._sealer = sealer
        self.dir.mkdir(parents=True, exist_ok=True)

    def get_sync(self, key: str):
        """Get a value by key synchronously. Returns None if not found."""
        path = self.dir / key
        if self._sealer is not None:
            if not path.exists():
                return None
            try:
                return self._sealer.read(path, STASH_LABEL, _bind(key))
            except Exception:
                import logging
                logging.getLogger(__name__).warning("Stash entry cannot be opened; ignoring it")
                return None
        try:
            return path.read_bytes()
        except FileNotFoundError:
            return None
    
    async def get(self, key: str):
        """Get a value by key. Returns None if not found."""
        return self.get_sync(key)
    
    async def put(self, key: str, value: bytes):
        """Store a value by key."""
        path = self.dir / key
        path.parent.mkdir(parents=True, exist_ok=True)
        if self._sealer is not None:
            self._sealer.write(path, bytes(value), STASH_LABEL, _bind(key))
            return
        path.write_bytes(value)
    
    async def delete(self, key: str):
        """Delete a key. Does nothing if not found."""
        path = self.dir / key
        try:
            path.unlink()
        except FileNotFoundError:
            pass
    
    async def list(self, prefix: str = ""):
        """List all keys with optional prefix."""
        result = []
        start_dir = self.dir / prefix if prefix else self.dir
        if not start_dir.exists():
            return result
        for path in start_dir.rglob("*"):
            if path.is_file():
                rel_path = path.relative_to(self.dir)
                result.append(str(rel_path).replace("\\", "/"))
        return result


def migrate_plaintext_stash(src_dir: Path, dst_dir: Path, sealer) -> int:
    """Copy a plaintext stash into ``dst_dir`` sealed, then delete the plaintext.

    Used once for the legacy ``~/.proxion/stash``. Returns the entry count.
    """
    import shutil

    src_dir = Path(src_dir)
    dst = SimpleStash(Path(dst_dir), sealer=sealer)
    count = 0
    for path in sorted(src_dir.rglob("*")):
        if path.is_file() and not path.is_symlink():
            key = str(path.relative_to(src_dir)).replace("\\", "/")
            dst.dir.joinpath(key).parent.mkdir(parents=True, exist_ok=True)
            sealer.write(dst.dir / key, path.read_bytes(), STASH_LABEL, _bind(key))
            count += 1
    shutil.rmtree(src_dir)
    return count
