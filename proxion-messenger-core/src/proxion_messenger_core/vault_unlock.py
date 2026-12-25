"""Two-phase gateway start: stay locked until the vault secret is supplied.

When the data dir holds ``gateway-vault.json`` (or ``PROXION_REQUIRE_VAULT=1``)
the launcher reads only the vault file, prints ``PROXION_GATEWAY_LOCKED`` and
waits. Until unlock it opens no database and writes no log file (log records
are kept in memory and go to the sealed log afterwards). It binds no port,
except that a vault with a spool key gets a listener that answers like the
unlocked gateway and seals deliveries to that key (:class:`LockedDeliverySpool`,
``docs/AT_REST_SPOOL.md``).

Unlock protocol, one command per line on stdin (or one line from
``--unlock-fd N``, POSIX only)::

    unlock-kek <b64u 32 bytes>         open a device2 slot (desktop app)
    unlock-passphrase <b64u utf-8>     open a passphrase slot
    init-kek <b64u 32 bytes>           first run: create a vault with a device2 slot
    init-passphrase <b64u utf-8>       first run: create a vault with a passphrase slot
    pod-password <b64u utf-8>          Solid pod password for the unlocked gateway
                                       (instead of PROXION_CSS_PASSWORD); not an attempt
    import-transfer <path> <tk> <kek>  first run: import a moved data dir instead of an
                                       init (``vault_transfer``)
    shutdown                           stop without unlocking

After unlock the only commands are ``export-transfer`` and, while an
imported data dir waits for its security key credential to be deleted,
``transfer-confirm-deleted`` (see :mod:`vault_transfer`).

Status lines on stdout:

``PROXION_GATEWAY_LOCKED``
    a vault exists; send an ``unlock-*`` command.
``PROXION_GATEWAY_LOCKED init <b64u vault_id>``
    no vault yet and one is required; send an ``init-*`` command. The vault
    created will have this 16-byte id, so the desktop app can derive the
    ``device2`` KEK (salted with the vault id) before the vault exists. The
    id stays the same for the life of the process, also after a failed init.
``PROXION_UNLOCK_FAILED``
    the attempt did not open the vault. No reason is given. The next
    attempt is accepted only after a delay of 1, 2, 4 ... seconds (capped at
    60) that doubles with each consecutive failure.
``PROXION_MIGRATING``
    an ``init-*`` command found an unvaulted data dir and is converting it
    (``vault_migrate``). This can take a while for a large database.
``PROXION_MIGRATED``
    the conversion finished and the plaintext copies were wiped; it is
    preceded by ``PROXION_FDE_OFF`` when full-disk encryption is clearly off.
``PROXION_GATEWAY_READY``
    printed by the launcher once the unlocked gateway listens, as before.
``PROXION_SPOOL_TAMPERED <count>``
    after unlock: the locked-delivery key on disk had been changed, so the
    deliveries received while locked (*count*, possibly 0) were set aside
    unread in ``spool.tampered/``. Printed before ``PROXION_SPOOL_DRAINED``.
``PROXION_SPOOL_DRAINED <count>``
    after unlock: *count* deliveries received while locked were handed in.

On a terminal the launcher prompts for the passphrase instead. No
environment variable or file carries the secret.

Zeroing secrets in Python is best effort: decoded secrets are kept in
``bytearray`` objects and wiped after use, but the interpreter, the
``cryptography`` backend and the input line strings may keep copies.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import logging
import os
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional

from . import gateway_vault as gv

_log = logging.getLogger(__name__)

LOCKED_LINE = "PROXION_GATEWAY_LOCKED"
LOCKED_INIT_LINE = "PROXION_GATEWAY_LOCKED init"  # followed by " <b64u vault_id>"
UNLOCK_FAILED_LINE = "PROXION_UNLOCK_FAILED"
REQUIRE_VAULT_ENV = "PROXION_REQUIRE_VAULT"
BACKOFF_CAP_S = 60.0

VERB_UNLOCK_KEK = "unlock-kek"
VERB_UNLOCK_PASSPHRASE = "unlock-passphrase"
VERB_INIT_KEK = "init-kek"
VERB_INIT_PASSPHRASE = "init-passphrase"
VERBS = (VERB_UNLOCK_KEK, VERB_UNLOCK_PASSPHRASE, VERB_INIT_KEK, VERB_INIT_PASSPHRASE)
VERB_POD_PASSWORD = "pod-password"
MAX_POD_PASSWORD_BYTES = 4096

# Files and folders an unvaulted gateway leaves behind. Any of them means the
# data dir is not fresh: an init command then converts it (vault_migrate)
# instead of creating a vault next to the plaintext.
PLAINTEXT_ENTRIES = (
    "identity.key", "store.key", "identity.key.restore", "store.key.restore",
    "proxion.db", "proxion.db-wal", "proxion.db-shm", "proxion.db-journal",
    "outbox", "stash", "blocklist.json", "pod_creds.json", "readstate.json",
    "revocation.json", "logs/proxion.log",
)

# Longest accepted command line: a 4096-byte passphrase in b64u plus the verb.
_MAX_LINE = 6000


def vault_path(data_dir: os.PathLike | str) -> Path:
    return Path(data_dir) / gv.VAULT_FILE


def vault_required(environ=None) -> bool:
    env = os.environ if environ is None else environ
    return (env.get(REQUIRE_VAULT_ENV) or "").strip() == "1"


def vault_mode(data_dir: os.PathLike | str, environ=None) -> bool:
    """Whether the launcher must start locked."""
    return vault_path(data_dir).exists() or vault_required(environ)


def plaintext_leftovers(data_dir: os.PathLike | str) -> list[str]:
    """Names of unvaulted gateway files present in *data_dir*."""
    d = Path(data_dir)
    return [name for name in PLAINTEXT_ENTRIES if (d / name).exists()]


def backoff_delay(failures: int) -> float:
    """Seconds to wait after *failures* consecutive failed attempts."""
    if failures <= 0:
        return 0.0
    return min(BACKOFF_CAP_S, float(2 ** min(failures - 1, 16)))


# ── commands ───────────────────────────────────────────────────────────────


@dataclass
class UnlockCommand:
    verb: str
    secret: bytearray = field(repr=False)

    @property
    def is_init(self) -> bool:
        return self.verb.startswith("init-")

    @property
    def is_kek(self) -> bool:
        return self.verb.endswith("-kek")

    def wipe(self) -> None:
        gv.zeroize(self.secret)


def _b64u_decode(text: str) -> bytearray | None:
    if not text or len(text) > _MAX_LINE:
        return None
    pad = "=" * (-len(text) % 4)
    try:
        return bytearray(base64.urlsafe_b64decode(text + pad))
    except (binascii.Error, ValueError):
        return None


def parse_command(line: str) -> UnlockCommand | None:
    """Parse one unlock or init line; None when it is not a valid command."""
    if not isinstance(line, str) or len(line) > _MAX_LINE:
        return None
    parts = line.strip().split()
    if len(parts) != 2 or parts[0] not in VERBS:
        return None
    verb, arg = parts
    secret = _b64u_decode(arg)
    if secret is None:
        return None
    if verb.endswith("-kek"):
        ok = len(secret) == gv.KEY_LEN
    else:
        ok = 1 <= len(secret) <= gv.MAX_PASSPHRASE_BYTES
        if ok:
            try:
                bytes(secret).decode("utf-8")
            except UnicodeDecodeError:
                ok = False
    if not ok:
        gv.zeroize(secret)
        return None
    return UnlockCommand(verb, secret)


def parse_pod_password(line: str) -> str | None:
    """The password of a ``pod-password <b64u utf-8>`` line, else None.

    Not an unlock attempt: it never counts as a failure and never prints a
    status line. The value is never logged.
    """
    if not isinstance(line, str) or len(line) > _MAX_LINE:
        return None
    parts = line.strip().split()
    if len(parts) != 2 or parts[0] != VERB_POD_PASSWORD:
        return None
    raw = _b64u_decode(parts[1])
    if raw is None:
        return None
    try:
        if not 1 <= len(raw) <= MAX_POD_PASSWORD_BYTES:
            return None
        return bytes(raw).decode("utf-8")
    except UnicodeDecodeError:
        return None
    finally:
        gv.zeroize(raw)


def is_pod_password_line(line: str) -> bool:
    return isinstance(line, str) and line.strip().startswith(VERB_POD_PASSWORD + " ")


def _passphrase_arg(secret: bytearray):
    """The passphrase as the vault expects it.

    The vault NFC-normalises ``str`` passphrases but not bytes, so a typed
    passphrase and a b64u one must meet in the same form. ASCII is already
    NFC and is passed as the wipeable buffer; anything else goes as ``str``.
    """
    if all(b < 0x80 for b in secret):
        return secret
    return bytes(secret).decode("utf-8")


def try_command(data_dir: os.PathLike | str, cmd: UnlockCommand, *,
                vault_id: bytes | None = None) -> bytearray | None:
    """Run one command. Returns the DEK, or None on any failure. Wipes the secret.

    An init creates the vault with *vault_id* (the one announced on the
    ``LOCKED init`` line) when given, else with a random id.
    """
    path = vault_path(data_dir)
    try:
        if cmd.is_init:
            if path.exists():
                return None
            spec = gv.device2_slot(cmd.secret) if cmd.is_kek else gv.passphrase_slot(_passphrase_arg(cmd.secret))
            Path(data_dir).mkdir(parents=True, exist_ok=True)
            try:
                os.chmod(data_dir, 0o700)
            except OSError:
                pass
            from . import vault_migrate
            if plaintext_leftovers(data_dir):
                # An unvaulted data dir: convert it under the new vault. The
                # launcher finishes the conversion (vault_migrate.complete_pending).
                try:
                    return vault_migrate.migrate(data_dir, spec, vault_id=vault_id)
                except vault_migrate.MigrationError as exc:
                    _log.error("data folder conversion failed: %s", exc)
                    import sys
                    print(f"Proxion: the data folder could not be converted ({exc}). Nothing was"
                          " changed.", file=sys.stderr, flush=True)
                    return None
            vault_migrate.discard_unfinished(data_dir)
            _vault, dek = gv.create_vault(path, spec, vault_id=vault_id)
            _log.info("gateway vault created")
            return dek
        if cmd.is_kek:
            return gv.open_vault(path, kek=cmd.secret, kind=gv.KIND_DEVICE2)
        return gv.open_vault(path, passphrase=_passphrase_arg(cmd.secret), kind=gv.KIND_PASSPHRASE)
    except (gv.VaultError, gv.VaultPolicyError, OSError, ValueError):
        return None
    finally:
        cmd.wipe()


# ── stdin channel ──────────────────────────────────────────────────────────


class StdinCommands:
    """One reader of the launcher's stdin for both phases.

    While locked, commands, ``shutdown`` and EOF go to :attr:`queue`. After
    :meth:`unlocked`, ``shutdown`` stops the gateway, EOF stops it only when
    asked to (the desktop app sets ``PROXION_SHUTDOWN_ON_STDIN_EOF=1``), and
    further commands go to the ``command_cb`` given there (the launcher
    accepts ``export-transfer`` only), or are ignored.
    """

    STOP = ("stop", None)

    def __init__(self, loop: asyncio.AbstractEventLoop):
        self._loop = loop
        self.queue: asyncio.Queue = asyncio.Queue()
        self._lock = threading.Lock()
        self._locked = True
        self._stop_cb: Optional[Callable[[], None]] = None
        self._eof_stops = False
        self._pending_stop = False  # stop seen while switching phases
        self._command_cb: Optional[Callable[[str], None]] = None

    def start(self, stream) -> threading.Thread:
        from .lifecycle import watch_stdin_commands
        return watch_stdin_commands(stream, on_shutdown=self._on_shutdown,
                                    on_command=self._on_command, on_eof=self._on_eof)

    def _put(self, item) -> None:
        try:
            self._loop.call_soon_threadsafe(self.queue.put_nowait, item)
        except RuntimeError:
            pass  # loop closed: the process is exiting

    def _on_command(self, line: str) -> None:
        with self._lock:
            if self._locked:
                self._put(("cmd", line))
                return
            cb = self._command_cb
        if cb is not None:
            cb(line)

    def _stop_after_unlock(self, *, eof: bool) -> None:
        with self._lock:
            if self._locked:
                self._pending_stop = True
                self._put(self.STOP)
                return
            cb = self._stop_cb if (not eof or self._eof_stops) else None
        if cb is not None:
            cb()

    def _on_shutdown(self) -> None:
        self._stop_after_unlock(eof=False)

    def _on_eof(self) -> None:
        self._stop_after_unlock(eof=True)

    def unlocked(self, stop_cb: Callable[[], None], *, eof_stops: bool,
                 command_cb: Optional[Callable[[str], None]] = None) -> None:
        """Switch to the running phase. A stop that raced the switch is honoured.

        Lines still queued from the locked phase go to ``command_cb``.
        """
        with self._lock:
            self._locked = False
            self._stop_cb = stop_cb
            self._eof_stops = eof_stops
            self._command_cb = command_cb
            pending = self._pending_stop
            queued = []
            while True:
                try:
                    kind, line = self.queue.get_nowait()
                except asyncio.QueueEmpty:
                    break
                if kind == "cmd":
                    queued.append(line)
        if command_cb is not None:
            for line in queued:
                command_cb(line)
        if pending:
            stop_cb()


# ── the locked phase ───────────────────────────────────────────────────────


def _emit(line: str) -> None:
    print(line, flush=True)


async def _read_fd_line(fd: int) -> str:
    def _read() -> str:
        try:
            with os.fdopen(fd, "rb", closefd=True) as fh:
                raw = fh.readline(_MAX_LINE + 2)
        except OSError:
            return ""
        try:
            return raw.decode("utf-8", "replace")
        finally:
            del raw
    return await asyncio.to_thread(_read)


class LockedGate:
    """Waits for a secret that opens (or, on first run, creates) the vault."""

    def __init__(self, data_dir: os.PathLike | str, *, emit: Callable[[str], None] = _emit,
                 sleep=asyncio.sleep, getpass_fn=None, tty_out=None):
        self.data_dir = Path(data_dir)
        self.failures = 0
        self._emit = emit
        self._sleep = sleep
        self._getpass = getpass_fn
        self._tty_out = tty_out
        # Chosen once: an init after a failed one must use the id announced.
        self.init_vault_id: bytes = gv.new_vault_id()
        self.pod_password: str | None = None
        self.imported: str | None = None  # bundle id of an import done here

    @property
    def needs_init(self) -> bool:
        return not vault_path(self.data_dir).exists()

    def announce(self) -> None:
        if self.needs_init:
            self._emit(f"{LOCKED_INIT_LINE} {gv._b64u(self.init_vault_id)}")
        else:
            self._emit(LOCKED_LINE)

    def take_pod_password(self, line: str) -> bool:
        """Keep the password of a ``pod-password`` line. True if it was one."""
        if not is_pod_password_line(line):
            return False
        pw = parse_pod_password(line)
        if pw is not None:
            self.pod_password = pw
        else:
            _log.warning("ignored a malformed pod-password command")
        return True

    def drain_queued(self, channel: "StdinCommands") -> None:
        """Take pod passwords still queued after the unlock; keep other lines queued.

        Other lines (a transfer confirmation, an export) and a stop are put
        back in order for whoever reads the channel next.
        """
        keep = []
        while True:
            try:
                item = channel.queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            kind, line = item
            if kind == "cmd" and self.take_pod_password(line):
                continue
            keep.append(item)
            del line
        for item in keep:
            channel.queue.put_nowait(item)

    async def _attempt(self, cmd: UnlockCommand | None) -> bytearray | None:
        dek = None
        if cmd is not None:
            # Argon2id takes a moment and lots of memory: keep the loop free.
            dek = await asyncio.to_thread(try_command, self.data_dir, cmd,
                                          vault_id=self.init_vault_id)
        if dek is not None:
            self.failures = 0
            return dek
        self.failures += 1
        self._emit(UNLOCK_FAILED_LINE)
        await self._sleep(backoff_delay(self.failures))
        return None

    async def attempt_line(self, line: str) -> bytearray | None:
        return await self._attempt(parse_command(line))

    async def import_line(self, line: str) -> bytearray | None:
        """An ``import-transfer`` line: import a moved data dir into this fresh one.

        Prints ``PROXION_IMPORTING``, then ``PROXION_IMPORTED <bundle_id>`` or
        ``PROXION_IMPORT_FAILED <reason>``. A failure counts like a failed
        unlock (the next attempt waits). Returns the new DEK.
        """
        from . import vault_transfer as vt
        if not self.needs_init:
            self._emit(f"{vt.IMPORT_FAILED_LINE} not_fresh")
            return None
        cmd = vt.parse_import(line)
        if cmd is None:
            self._emit(f"{vt.IMPORT_FAILED_LINE} bad_command")
            return None
        self._emit(vt.IMPORTING_LINE)
        try:
            result = await asyncio.to_thread(vt.import_bundle, self.data_dir, cmd,
                                             vault_id=self.init_vault_id)
        except vt.TransferRefused as exc:
            _log.warning("import refused: %s", exc.reason)
            self.failures += 1
            self._emit(f"{vt.IMPORT_FAILED_LINE} {exc.reason}")
            await self._sleep(backoff_delay(self.failures))
            return None
        finally:
            cmd.wipe()
        self.failures = 0
        self.imported = result.bundle_id
        _log.info("imported a moved data folder: %d files", result.files)
        self._emit(f"{vt.IMPORTED_LINE} {result.bundle_id}")
        return result.dek

    async def from_fd(self, fd: int) -> bytearray | None:
        """One attempt from an inherited fd (``--unlock-fd N``)."""
        line = await _read_fd_line(fd)
        try:
            return await self.attempt_line(line.strip())
        finally:
            del line

    async def from_stdin(self, channel: StdinCommands) -> bytearray | None:
        """Process commands from the stdin channel until one opens the vault.

        Returns None on ``shutdown`` or EOF. Attempts are handled one at a
        time and each failure delays the next, so queued lines cannot get
        around the backoff.
        """
        while True:
            kind, line = await channel.queue.get()
            if kind == "stop":
                return None
            if self.take_pod_password(line):
                del line
                continue
            from .vault_transfer import is_import_line
            try:
                if is_import_line(line):
                    dek = await self.import_line(line)
                else:
                    dek = await self.attempt_line(line)
            finally:
                del line
            if dek is not None:
                return dek

    async def from_tty(self) -> bytearray | None:
        """Prompt on the terminal. Returns None when the terminal sends EOF."""
        import getpass as _gp
        ask = self._getpass or _gp.getpass

        def _prompt(text: str):
            try:
                return ask(text) if self._tty_out is None else ask(text, stream=self._tty_out)
            except EOFError:
                return None

        while True:
            if self.needs_init:
                first = await asyncio.to_thread(_prompt, "New gateway passphrase: ")
                if first is None:
                    return None
                second = await asyncio.to_thread(_prompt, "Repeat the passphrase: ")
                if second is None:
                    return None
                if not first or first != second:
                    print("The passphrases are empty or do not match. Try again.", flush=True)
                    continue
                verb = VERB_INIT_PASSPHRASE
                pw = first
                del second
            else:
                pw = await asyncio.to_thread(_prompt, "Gateway passphrase: ")
                if pw is None:
                    return None
                verb = VERB_UNLOCK_PASSPHRASE
            import unicodedata
            raw = bytearray(unicodedata.normalize("NFC", pw).encode("utf-8"))
            del pw
            cmd = (UnlockCommand(verb, raw)
                   if 1 <= len(raw) <= gv.MAX_PASSPHRASE_BYTES else None)
            if cmd is None:
                gv.zeroize(raw)
            dek = await self._attempt(cmd)
            if dek is not None:
                return dek


# ── receiving while locked (D11) ───────────────────────────────────────────


class LockedDeliverySpool:
    """Accept peer deliveries while locked; feed them in after unlock.

    :meth:`start` binds the gateway's HTTP port (and its WebSocket port) when
    the vault carries a spool public key and a listen address was given. The
    locked gateway answers like an unlocked one (``locked_front``); each
    accepted delivery is sealed to the spool key (``locked_spool``). After
    unlock :meth:`prepare` checks the key's MAC under the DEK (and creates a
    key for a vault that has none), and :meth:`drain` hands the items to the
    unlocked gateway. See ``docs/AT_REST_SPOOL.md``.
    """

    def __init__(self, data_dir: os.PathLike | str, *, host: Optional[str] = None,
                 port: Optional[int] = None, ssl_context=None, limits: Optional[dict] = None,
                 ws_port: Optional[int] = None, web_dir: Optional[str] = None,
                 tls_files: Optional[tuple[str, str]] = None):
        self.data_dir = Path(data_dir)
        self.host = host
        self.port = port
        self.ws_port = ws_port
        self.web_dir = web_dir
        self.ssl_context = ssl_context
        self.tls_files = tls_files
        self.limits = dict(limits or {})
        self.enabled = False
        self.listener = None
        self.face = None
        self.keys = None

    def _config(self):
        from .gateway import GatewayConfig
        cert, key = self.tls_files or (None, None)
        cfg = GatewayConfig(host=self.host, http_port=self.port, web_dir=self.web_dir,
                            ssl_certfile=cert, ssl_keyfile=key)
        if self.ws_port is not None:
            cfg.port = self.ws_port
        return cfg

    async def start(self) -> None:
        """Begin accepting sealed deliveries while locked (if the vault allows)."""
        from . import locked_spool as ls
        from . import locked_front as lf
        if self.host is None or self.port is None or not ls.spool_enabled():
            return
        try:
            vault = gv.read_vault(vault_path(self.data_dir))
        except gv.VaultError:
            return
        if vault.spool is None:
            return
        writer = ls.SpoolWriter(self.data_dir, vault.spool.pub, **self.limits)
        cfg = self._config()
        snap = lf.read_snapshot(self.data_dir)
        if snap is not None:
            cfg.public_url = snap.get("public_url") or None
            cfg.http_public_url = snap.get("http_public_url") or None
            cfg.upnp_mapped = bool(snap.get("upnp_mapped"))
        face = lf.LockedGatewayFace(writer, cfg, snap)
        listener = lf.LockedFrontend(face, host=self.host, http_port=self.port,
                                     ws_port=self.ws_port, ssl_context=self.ssl_context,
                                     web_dir=self.web_dir)
        try:
            await listener.start()
        except OSError:
            _log.warning("locked delivery listener could not bind its port; not receiving until unlock")
            await listener.stop()
            return
        self.port = listener.http_port
        self.listener = listener
        self.face = face
        self.enabled = True
        _log.info("receiving sealed deliveries while locked")

    @property
    def writer(self):
        return self.face._spool if self.face is not None else None

    async def stop(self) -> None:
        """Stop accepting deliveries (just before the unlocked gateway binds its ports)."""
        if self.listener is None:
            return
        await self.listener.stop()
        w = self.writer
        if w is not None:
            _log.info("locked delivery listener stopped: %d accepted, %d refused", w.accepted, w.refused)
        self.listener = None

    def hand_over(self, gateway) -> None:
        """Carry per-process values a prober can see into the unlocked gateway."""
        if self.face is not None:
            self.face.hand_over(gateway)

    def prepare(self, dek: bytearray) -> None:
        """After unlock: verify (or create) the spool key under the DEK."""
        from . import locked_spool as ls
        if self.keys is not None:
            return
        try:
            self.keys = ls.prepare_keys(self.data_dir, dek)
        except (gv.VaultError, gv.VaultPolicyError, OSError, ValueError):
            _log.warning("locked delivery key could not be prepared; spooled deliveries wait")
            self.keys = ls.SpoolKeys(seed=None, pub=None)

    @property
    def set_aside(self) -> int:
        """Deliveries moved to ``spool.tampered/`` at this unlock (0 when none)."""
        keys = self.keys
        return keys.set_aside if keys is not None and keys.tampered else 0

    async def drain(self, gateway, dek: bytearray) -> int:
        """Hand spooled deliveries to the unlocked gateway. Returns the count delivered."""
        from . import locked_spool as ls
        self.prepare(dek)
        keys = self.keys
        if keys is not None and keys.tampered:
            gateway._spool_tampered = keys.set_aside
            if getattr(gateway, "_store", None) is not None:
                try:
                    gateway._store.save_security_event(
                        "spool_key_tampered", "critical", details=f"set_aside={keys.set_aside}")
                except Exception:
                    pass
        if keys is None or keys.seed is None:
            return 0
        result = await ls.drain(gateway, self.data_dir, keys.seed)
        if result.delivered or result.dropped or result.duplicates:
            _log.info("spool drained: %d delivered, %d duplicate, %d dropped, %d kept",
                      result.delivered, result.duplicates, result.dropped, result.kept)
        if result.empty:
            try:
                await asyncio.to_thread(ls.rotate_keys, self.data_dir, dek, keys)
            except (gv.VaultError, gv.VaultPolicyError, OSError):
                _log.warning("spool key was not rotated")
        return result.delivered

    def close(self) -> None:
        if self.keys is not None:
            self.keys.wipe()


__all__ = [
    "LOCKED_LINE", "LOCKED_INIT_LINE", "UNLOCK_FAILED_LINE", "REQUIRE_VAULT_ENV",
    "UnlockCommand", "parse_command", "parse_pod_password", "try_command", "backoff_delay",
    "vault_path", "vault_required", "vault_mode", "plaintext_leftovers",
    "StdinCommands", "LockedGate", "LockedDeliverySpool",
]
