"""The data dir is owner-only on POSIX: 0700 dirs, 0600 files, whatever the umask."""
from __future__ import annotations

import os
import stat
import sys

import pytest

from proxion_messenger_core import fsperm
from proxion_messenger_core import vault_unlock as vu
from test_two_phase_unlock import (  # noqa: F401  (gateways is a fixture)
    PASSPHRASE, _sqlcipher_or_skip, b64u, gateways,
)

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX modes only")


def _modes(root):
    bad = []
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames:
            p = os.path.join(dirpath, name)
            if stat.S_IMODE(os.lstat(p).st_mode) != 0o700:
                bad.append(p)
        for name in filenames:
            p = os.path.join(dirpath, name)
            if stat.S_IMODE(os.lstat(p).st_mode) != 0o600:
                bad.append(p)
    return bad


def test_tighten_tree_fixes_loose_modes_and_skips_symlinks(tmp_path):
    root = tmp_path / "data"
    (root / "logs").mkdir(parents=True)
    (root / "logs").chmod(0o775)
    root.chmod(0o755)
    f = root / "proxion.db"
    f.write_bytes(b"x")
    f.chmod(0o644)
    outside = tmp_path / "outside.txt"
    outside.write_text("keep")
    outside.chmod(0o644)
    (root / "link").symlink_to(outside)
    changed = fsperm.tighten_tree(root)
    assert changed == 3
    assert stat.S_IMODE(root.stat().st_mode) == 0o700
    assert stat.S_IMODE((root / "logs").stat().st_mode) == 0o700
    assert stat.S_IMODE(f.stat().st_mode) == 0o600
    assert stat.S_IMODE(outside.stat().st_mode) == 0o644
    assert fsperm.tighten_tree(root) == 0


def test_tighten_tree_ignores_missing_dir(tmp_path):
    assert fsperm.tighten_tree(tmp_path / "nope") == 0


def test_vaulted_session_leaves_only_owner_files(gateways, tmp_path):
    _sqlcipher_or_skip()
    data = tmp_path / "gw"
    old_umask = os.umask(0o022)  # the launcher must not depend on the caller's umask
    try:
        g = gateways(data, require_vault=True)
        g.wait_line(vu.LOCKED_INIT_LINE)
        g.send("init-passphrase " + b64u(PASSPHRASE))
        g.wait_line("PROXION_GATEWAY_READY")
        assert g.stop() == 0
    finally:
        os.umask(old_umask)
    assert stat.S_IMODE(data.stat().st_mode) == 0o700
    assert (data / "proxion.db").exists()
    assert _modes(data) == []


def test_existing_loose_dir_is_tightened_at_start(gateways, tmp_path):
    _sqlcipher_or_skip()
    data = tmp_path / "gw"
    g = gateways(data, require_vault=True)
    g.wait_line(vu.LOCKED_INIT_LINE)
    g.send("init-passphrase " + b64u(PASSPHRASE))
    g.wait_line("PROXION_GATEWAY_READY")
    assert g.stop() == 0
    data.chmod(0o755)
    (data / "proxion.db").chmod(0o644)
    (data / "logs").chmod(0o775)
    g = gateways(data)
    g.wait_line(vu.LOCKED_LINE)
    g.send("unlock-passphrase " + b64u(PASSPHRASE))
    g.wait_line("PROXION_GATEWAY_READY")
    assert g.stop() == 0
    assert _modes(data) == []
    assert stat.S_IMODE(data.stat().st_mode) == 0o700
