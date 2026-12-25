"""Owner-only permissions for the gateway data directory.

On POSIX the data dir is 0700 and every file under it 0600. The launcher
sets the process umask to 0o077 before anything is created, so files made by
any library (SQLite's database, -wal and -shm files, logs, downloads, the TLS
key) start owner-only whatever the caller's umask was. :func:`tighten_tree`
repairs what an older version or another tool left looser, and is run again
after the database is open.

Windows has no POSIX modes. The data dir inherits the ACL of the user profile
folder it lives in, so nothing is changed there.
"""
from __future__ import annotations

import os
import stat

DIR_MODE = 0o700
FILE_MODE = 0o600
UMASK = 0o077

_POSIX = os.name == "posix"


def harden_process() -> None:
    """Set the process umask so new files are 0600 and new dirs 0700."""
    if _POSIX:
        os.umask(UMASK)


def _chmod_nofollow(path: str, mode: int) -> None:
    try:
        if os.chmod in os.supports_follow_symlinks:
            os.chmod(path, mode, follow_symlinks=False)
        else:
            if not os.path.islink(path):
                os.chmod(path, mode)
    except (NotImplementedError, OSError):
        pass


def tighten_tree(root) -> int:
    """Make ``root`` and everything under it owner-only. Returns the count changed.

    Symlinks are never followed and never chmodded (their target may live
    outside the data dir). Other special files are left alone.
    """
    if not _POSIX:
        return 0
    root = str(root)
    changed = 0
    try:
        st = os.lstat(root)
    except OSError:
        return 0
    if not stat.S_ISDIR(st.st_mode):
        return 0

    def fix(path: str, st_mode: int, want: int) -> None:
        nonlocal changed
        if stat.S_IMODE(st_mode) != want:
            _chmod_nofollow(path, want)
            changed += 1

    fix(root, st.st_mode, DIR_MODE)
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        for name in dirnames:
            p = os.path.join(dirpath, name)
            try:
                s = os.lstat(p)
            except OSError:
                continue
            if stat.S_ISDIR(s.st_mode):
                fix(p, s.st_mode, DIR_MODE)
        for name in filenames:
            p = os.path.join(dirpath, name)
            try:
                s = os.lstat(p)
            except OSError:
                continue
            if stat.S_ISREG(s.st_mode):
                fix(p, s.st_mode, FILE_MODE)
    return changed

