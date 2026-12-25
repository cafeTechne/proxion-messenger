"""Minimal launcher for Proxion gateway — Tauri sidecar, Docker, and direct runs.

Reads all configuration from environment variables. Generates or loads
Ed25519 identity key and X25519 store key from the data directory (raw bytes).

With a gateway vault in the data dir (or PROXION_REQUIRE_VAULT=1) the start
has two phases: the launcher prints PROXION_GATEWAY_LOCKED, opens nothing but
the vault file and waits for the secret on stdin, a terminal prompt or
``--unlock-fd N``. See proxion_messenger_core/vault_unlock.py for the protocol.
A data dir left by an unvaulted gateway is converted by the init command
(proxion_messenger_core/vault_migrate.py). Moving a data dir to a new machine
(export, import, the pending gate) is proxion_messenger_core/vault_transfer.py.
"""
import asyncio
import os
import sys
from pathlib import Path

# Load .env from the project root if python-dotenv is available.
try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent / ".env")
except ImportError:
    pass


def _base_dir() -> Path:
    """Resolve base directory — handles PyInstaller frozen bundles."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS)
    return Path(__file__).resolve().parent


def _default_data_dir() -> Path:
    """Where state lives when PROXION_DATA_DIR is not set.

    A source checkout keeps it in ./data next to this file. A frozen
    (PyInstaller onefile) executable must not: _MEIPASS is a temp dir that is
    deleted on exit, which would throw away the identity and every message.
    """
    if getattr(sys, "frozen", False):
        return Path.home() / ".proxion" / "data"
    return Path(__file__).resolve().parent / "data"


def _data_dir() -> Path:
    return Path(os.environ.get("PROXION_DATA_DIR") or str(_default_data_dir()))


# Exit status when a port cannot be bound (the desktop app reports it).
EXIT_BIND_FAILED = 3
EXIT_BAD_CONFIG = 2
# An export was accepted, the gateway stopped, and writing the bundle failed:
# the data dir is unchanged and the next start runs normally.
EXIT_EXPORT_FAILED = 4


def _parse_unlock_fd(argv) -> int | None:
    """``--unlock-fd N`` or ``--unlock-fd=N``: read one unlock line from fd N (POSIX only)."""
    argv = list(argv)
    for i, arg in enumerate(argv):
        val = None
        if arg == "--unlock-fd" and i + 1 < len(argv):
            val = argv[i + 1]
        elif arg.startswith("--unlock-fd="):
            val = arg.split("=", 1)[1]
        if val is not None:
            if os.name == "nt":
                # Windows has no inheritable numbered descriptors to pass a pipe
                # this way; use stdin or the terminal prompt there.
                raise SystemExit("--unlock-fd is not supported on Windows; send the unlock line on stdin")
            try:
                fd = int(val)
            except ValueError:
                raise SystemExit("--unlock-fd needs a file descriptor number")
            if fd < 0:
                raise SystemExit("--unlock-fd needs a file descriptor number")
            return fd
    return None


def _needs_migration(names) -> None:
    # A vault with plaintext key files and no conversion journal: either the
    # journal was removed or the files were planted. Never adopt them.
    print("Proxion gateway could not start: this data folder has an encrypted vault but also"
          f" unencrypted files ({', '.join(names)}) that no unfinished conversion accounts for."
          " They are not used. Move them out of the data folder to start.", file=sys.stderr, flush=True)
    print("PROXION_GATEWAY_ERROR needs_migration", flush=True)


def _migration_notice(names) -> None:
    print("Proxion: this data folder holds unencrypted data from an earlier version"
          f" ({', '.join(names)}). Creating the gateway vault converts it: everything is"
          " encrypted under the new vault and the unencrypted copies are overwritten and"
          " deleted.", file=sys.stderr, flush=True)


async def _locked_phase(data_dir: Path, unlock_fd, log_fmt: str, log_level: str):
    """Wait, locked, for the vault secret.

    Returns an exit status, or (dek, ring, channel, spool, pod_password) once
    the vault is open. ``pod_password`` is from a ``pod-password`` stdin
    command (the desktop app's way to pass it without the environment), or None.
    Nothing but the vault file is read or written before then: no database,
    no port, no log file (records stay in a memory ring).
    """
    from proxion_messenger_core.logging_config import configure_locked_logging
    from proxion_messenger_core.vault_unlock import (
        LockedDeliverySpool, LockedGate, StdinCommands, plaintext_leftovers, vault_path,
    )
    import logging as _logging

    ring = configure_locked_logging(json_output=(log_fmt.lower() == "json"), log_level=log_level)
    if not vault_path(data_dir).exists():
        leftovers = plaintext_leftovers(data_dir)
        if leftovers:
            # The init command below converts the folder (vault_migrate).
            _migration_notice(leftovers)

    from proxion_messenger_core.vault_transfer import has_pending
    gate = LockedGate(data_dir)
    # A locked gateway still receives: deliveries are sealed to the vault's
    # spool key and drained after unlock (docs/AT_REST_SPOOL.md). Not an
    # imported data dir that waits for its transfer to finish: it stays off
    # the network until then.
    spool = LockedDeliverySpool(data_dir, **_locked_listen_config(data_dir))
    if not has_pending(data_dir):
        await spool.start()
    gate.announce()
    _logging.getLogger("proxion.gateway").info("gateway locked; waiting for the vault secret")

    stdin = sys.stdin
    tty = False
    try:
        tty = stdin is not None and stdin.isatty()
    except (ValueError, OSError):
        stdin = None
    channel = None
    if stdin is not None and not tty:
        channel = StdinCommands(asyncio.get_running_loop())
        channel.start(stdin)

    dek = None
    if unlock_fd is not None:
        dek = await gate.from_fd(unlock_fd)
    if dek is None:
        if tty:
            dek = await gate.from_tty()
        elif channel is not None:
            dek = await gate.from_stdin(channel)
    if channel is not None:
        gate.drain_queued(channel)
    if dek is None:
        await spool.stop()
        _logging.getLogger("proxion.gateway").info("stopped while locked")
        return 0
    return dek, ring, channel, spool, gate.pod_password


def _web_dir() -> str | None:
    """Env var > bundled web/ > None (Tauri serves its own assets in production)."""
    bundled_web = _base_dir() / "web"
    return os.environ.get("PROXION_WEB_DIR") or (str(bundled_web) if bundled_web.exists() else None)


def _locked_listen_config(data_dir: Path) -> dict:
    """Where the locked listener binds: the HTTP and WebSocket ports the
    unlocked gateway will use, with the same TLS files, and only if it serves
    HTTP. It answers like the unlocked gateway (locked_front.py)."""
    port_str = os.environ.get("PROXION_HTTP_PORT", "8080")
    try:
        port = int(port_str) if port_str else 8080
        ws_port = int(os.environ.get("PROXION_WS_PORT") or os.environ.get("PROXION_PORT", "7474"))
    except ValueError:
        return {}
    web_dir = _web_dir()
    if not port or not web_dir:
        return {}
    cert, key = os.environ.get("PROXION_SSL_CERT"), os.environ.get("PROXION_SSL_KEY")
    if not (cert and key) and _auto_tls_enabled():
        tls_dir = data_dir / "tls"
        if (tls_dir / "cert.pem").exists() and (tls_dir / "key.pem").exists():
            cert, key = str(tls_dir / "cert.pem"), str(tls_dir / "key.pem")
        else:
            # The unlocked gateway will make a cert and serve HTTPS: peers would
            # not reach a plain listener anyway.
            return {}
    ssl_context = None
    if cert and key:
        try:
            from proxion_messenger_core.network import make_server_tls_context
            ssl_context = make_server_tls_context(cert, key)
        except Exception:
            return {}
    return {"host": os.environ.get("PROXION_HOST", "0.0.0.0"), "port": port,
            "ws_port": ws_port or None, "web_dir": web_dir, "ssl_context": ssl_context,
            "tls_files": (cert, key) if ssl_context is not None else None}


def _rotate_locked_tls(data_dir: Path) -> None:
    """A vaulted gateway's self-signed TLS key, fresh at every start.

    The locked listener serves TLS before the vault opens, so this key cannot
    be under the data key. It is replaced before the locked listener binds;
    the unlocked gateway of the same run uses the same cert, so the two
    cannot be told apart by certificate. PROXION_TLS_ROTATE=0 keeps the
    cert (and its key on disk) across starts.
    """
    if os.environ.get("PROXION_SSL_CERT") or not _auto_tls_enabled():
        return  # a user-supplied cert is the user's to rotate
    if os.environ.get("PROXION_TLS_ROTATE", "1").strip().lower() in ("0", "false", "no", "off"):
        return
    try:
        from proxion_messenger_core.tls import rotate_self_signed_cert
        rotate_self_signed_cert(data_dir / "tls")
    except Exception as exc:
        print(f"Proxion: the TLS certificate could not be renewed ({exc}).", file=sys.stderr, flush=True)


def _auto_tls_enabled() -> bool:
    return os.environ.get("PROXION_AUTO_TLS", "1").strip().lower() not in ("0", "false", "no", "off")


async def main(argv=()):
    from proxion_messenger_core.lifecycle import check_numeric_env
    _env_problems = check_numeric_env()
    if _env_problems:
        for _p in _env_problems:
            print(f"Proxion gateway could not start: {_p}.", file=sys.stderr, flush=True)
        # Machine-readable line for the desktop app, like the bind failure below.
        print("PROXION_GATEWAY_ERROR bad_config " + _env_problems[0].split()[0], flush=True)
        return EXIT_BAD_CONFIG

    _log_fmt = os.environ.get("PROXION_LOG_FORMAT", "text")
    _log_level = os.environ.get("PROXION_LOG_LEVEL", "INFO")
    data_dir = _data_dir()
    unlock_fd = _parse_unlock_fd(argv)

    # Owner-only files and dirs from the first byte: the umask covers files
    # that SQLite and other libraries create themselves, and anything an older
    # version left looser is tightened. No effect on Windows (profile ACLs).
    from proxion_messenger_core import fsperm
    fsperm.harden_process()
    fsperm.tighten_tree(data_dir)
    # A hard stop (Windows TerminateProcess, power loss) between writing a
    # temporary file and renaming it leaves the temporary behind; the target
    # is intact, so drop the leftovers before anything writes.
    from proxion_messenger_core.gateway_vault import remove_stale_temps
    for _dir in (data_dir, data_dir / "spool", data_dir / "tls"):
        remove_stale_temps(_dir)

    # A data dir import that a crash interrupted: finish a committed one,
    # drop an uncommitted one (the data dir is fresh again).
    from proxion_messenger_core import vault_transfer
    try:
        vault_transfer.recover_import(data_dir)
    except (vault_transfer.ImportIncompleteError, OSError) as exc:
        print(f"Proxion gateway could not start: finishing the data folder import failed ({exc})."
              " It is retried on the next start.", file=sys.stderr, flush=True)
        print("PROXION_GATEWAY_ERROR import_incomplete", flush=True)
        return EXIT_BAD_CONFIG
    if vault_transfer.is_moved_out(data_dir):
        print("Proxion gateway could not start: this data folder was moved to another machine."
              " It is not used here any more.", file=sys.stderr, flush=True)
        print("PROXION_GATEWAY_ERROR moved_out", flush=True)
        return EXIT_BAD_CONFIG

    from proxion_messenger_core.vault_unlock import vault_mode
    from proxion_messenger_core import vault_migrate
    dek = None
    ring = channel = spool = pod_password = None
    if vault_mode(data_dir):
        _rotate_locked_tls(data_dir)
        locked = await _locked_phase(data_dir, unlock_fd, _log_fmt, _log_level)
        if isinstance(locked, int):
            return locked
        dek, ring, channel, spool, pod_password = locked
        # Finish a committed conversion of an unvaulted folder (or resume one
        # a crash interrupted) before anything opens the data.
        try:
            await asyncio.to_thread(vault_migrate.complete_pending, data_dir, dek)
        except (vault_migrate.MigrationError, OSError) as exc:
            from proxion_messenger_core.gateway_vault import zeroize
            zeroize(dek)
            await spool.stop()
            print(f"Proxion gateway could not start: finishing the data folder conversion failed"
                  f" ({exc}). It is retried on the next start.", file=sys.stderr, flush=True)
            print("PROXION_GATEWAY_ERROR migration_incomplete", flush=True)
            return EXIT_BAD_CONFIG
        # Same for a data key rotation: finish a committed one, drop an
        # uncommitted stage, so the data is never opened with mixed keys.
        from proxion_messenger_core import vault_rekey
        try:
            await asyncio.to_thread(vault_rekey.complete_pending, data_dir, dek)
        except (vault_rekey.RekeyError, OSError) as exc:
            from proxion_messenger_core.gateway_vault import zeroize
            zeroize(dek)
            await spool.stop()
            print(f"Proxion gateway could not start: finishing the data key rotation failed"
                  f" ({exc}). It is retried on the next start.", file=sys.stderr, flush=True)
            print("PROXION_GATEWAY_ERROR rekey_incomplete", flush=True)
            return EXIT_BAD_CONFIG
        # An imported data dir stays offline until the app confirms the
        # security key credential is deleted (vault_transfer).
        if vault_transfer.has_pending(data_dir):
            gated = await _transfer_gate(data_dir, channel)
            if gated is not None:
                from proxion_messenger_core.gateway_vault import zeroize
                zeroize(dek)
                await spool.stop()
                return gated
    elif data_dir.exists():
        # A conversion that crashed before its commit: the plaintext layout is
        # still the live one, the stage is dropped.
        try:
            vault_migrate.discard_unfinished(data_dir)
        except OSError:
            pass
    try:
        return await _run_unlocked(data_dir, dek, ring, channel, spool, _log_fmt, _log_level,
                                   pod_password=pod_password)
    finally:
        if spool is not None:
            await spool.stop()
        if dek is not None:
            from proxion_messenger_core.gateway_vault import zeroize
            zeroize(dek)


async def _transfer_gate(data_dir: Path, channel):
    """Wait for ``transfer-confirm-deleted <bundle_id>``. None once it came, else an exit status.

    There is no other way past: an imported data dir whose security key
    credential cannot be deleted never goes online (wipe it to start fresh).
    """
    from proxion_messenger_core import vault_transfer as vt
    import logging as _logging
    log = _logging.getLogger("proxion.gateway")
    pending = vt.read_pending(data_dir)
    if pending is None:
        return None
    print(f"{vt.PENDING_LINE} {pending['bundle_id'] or '-'}", flush=True)
    log.info("imported data folder waits for the transfer credential to be deleted")
    if channel is None:
        print("Proxion gateway could not start: this imported data folder waits for the desktop app"
              " to confirm that the security key credential was deleted.", file=sys.stderr, flush=True)
        print("PROXION_GATEWAY_ERROR transfer_pending", flush=True)
        return EXIT_BAD_CONFIG
    while True:
        kind, line = await channel.queue.get()
        if kind == "stop":
            return 0
        bundle_id = vt.parse_confirm(line)
        del line
        if bundle_id is not None and await asyncio.to_thread(vt.confirm_deleted, data_dir, bundle_id):
            print(vt.CONFIRMED_LINE, flush=True)
            return None
        print(vt.CONFIRM_FAILED_LINE, flush=True)


async def _run_unlocked(data_dir: Path, dek, ring, channel, spool, _log_fmt: str, _log_level: str,
                        *, pod_password: str | None = None):
    """Start the gateway. ``dek`` is the open vault's data key, or None unvaulted.

    ``pod_password`` (from the locked phase's stdin) replaces PROXION_CSS_PASSWORD.
    """
    from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
    from proxion_messenger_core.persist import AgentState
    from proxion_messenger_core.readstate import ReadState
    from proxion_messenger_core.logging_config import configure_logging

    # With a vault the file log is sealed under the DEK; the records kept in
    # memory while locked go into it first.
    configure_logging(
        json_output=(_log_fmt.lower() == "json"),
        log_level=_log_level,
        log_dir=str(data_dir / "logs"),
        log_dek=dek,
    )
    if ring is not None:
        from proxion_messenger_core.logging_config import replay_into_sealed
        replay_into_sealed(ring)

    data_dir.mkdir(parents=True, exist_ok=True)

    # identity.key / store.key (sealed under the DEK with a vault). Also
    # finishes (or rolls back) an identity restore that was interrupted
    # between its database and key-file steps.
    from proxion_messenger_core.keyfiles import UnsealedKeyFileError, load_or_create_agent_keys
    try:
        identity_key, store_key = load_or_create_agent_keys(
            data_dir, data_dir / "proxion.db", vault_dek=dek)
    except UnsealedKeyFileError:
        _needs_migration(["identity.key", "store.key"])
        return EXIT_BAD_CONFIG

    agent = AgentState(identity_key=identity_key, store_key=store_key)

    # Auto-generate self-signed TLS cert on first run when no cert is configured.
    # Enables HTTPS (required for getUserMedia on non-localhost origins).
    # The desktop app turns this off with PROXION_AUTO_TLS=0: its webview dials
    # ws://127.0.0.1 and cannot accept a self-signed cert.
    if not os.environ.get("PROXION_SSL_CERT") and _auto_tls_enabled():
        try:
            from proxion_messenger_core.tls import ensure_self_signed_cert
            _tls_dir = data_dir / "tls"
            _cert, _key = ensure_self_signed_cert(_tls_dir)
            os.environ["PROXION_SSL_CERT"] = str(_cert)
            os.environ["PROXION_SSL_KEY"] = str(_key)
        except Exception as _tls_err:
            import logging as _logging
            _logging.getLogger(__name__).warning("TLS cert generation failed: %s", _tls_err)

    http_port_str = os.environ.get("PROXION_HTTP_PORT", "8080")
    http_port = int(http_port_str) if http_port_str else 8080

    # Attempt UPnP port mapping so the gateway is internet-reachable without manual config.
    _upnp_mapped_port: int | None = None
    if not os.environ.get("PROXION_PUBLIC_URL"):
        try:
            from proxion_messenger_core.upnp import try_upnp_map
            _upnp_result = try_upnp_map(http_port)
            if _upnp_result:
                os.environ["PROXION_PUBLIC_URL"] = _upnp_result
                os.environ["PROXION_UPNP_MAPPED"] = "1"
                _upnp_mapped_port = http_port
        except Exception:
            pass

    web_dir = _web_dir()

    config = GatewayConfig(
        http_port=http_port,
        web_dir=web_dir,
        db_path=str(data_dir / "proxion.db"),
        vault_dek=dek,
    )
    if pod_password is not None:
        config.css_password = pod_password

    gw = ProxionGateway(
        agent=agent,
        dm_clients={},
        room_memberships={},
        config=config,
        read_state=ReadState(),
    )
    # The database and its -wal/-shm files exist now: make sure they are 0600.
    from proxion_messenger_core import fsperm
    fsperm.tighten_tree(data_dir)

    # PROXION_GATEWAY_READY tells the desktop app (and scripts) the gateway is
    # listening, so it is printed only once every port is bound.
    def _announce_ready():
        fsperm.tighten_tree(data_dir)
        print("PROXION_GATEWAY_READY", flush=True)
        try:
            _addr = gw._proxion_address()
            print(f"  Address : {_addr}", flush=True)
        except Exception:
            pass
        _scheme = "https" if config.ssl_certfile and config.ssl_keyfile else "http"
        print(f"  Web UI  : {_scheme}://127.0.0.1:{http_port}", flush=True)
        if config.public_url:
            _how = " (via UPnP)" if os.environ.get("PROXION_UPNP_MAPPED") == "1" else ""
            print(f"  Public  : {config.public_url}{_how}", flush=True)
        else:
            print("  Public  : not reachable from internet. Open the app for the setup guide", flush=True)
        # A public gateway with no owner yet: opening this link claims it.
        try:
            _claim = gw.owner_claim_url()
        except Exception:
            _claim = ""
        if _claim:
            print(f"  Claim   : {_claim}", flush=True)

    _drain_task = None
    _snapshot_task = None
    keeper = None
    if dek is not None:
        # The answers a locked gateway gives the network (locked_front.py).
        from proxion_messenger_core.locked_front import SnapshotKeeper
        keeper = SnapshotKeeper(data_dir)
        gw.on_public_change = lambda: keeper.refresh(gw)
    if spool is not None:
        spool.hand_over(gw)

        async def _locked_lets_go():
            # The locked listener answers until the unlocked one binds, so the
            # ports are never closed in between. The spool key is checked
            # once nothing writes to the spool any more.
            await spool.stop()
            spool.prepare(dek)
        gw.before_bind = _locked_lets_go

    def _on_listening():
        nonlocal _drain_task, _snapshot_task
        _announce_ready()
        if keeper is not None:
            keeper.refresh(gw)
            _snapshot_task = asyncio.get_running_loop().create_task(keeper.run(gw))
        if spool is not None:
            _drain_task = asyncio.get_running_loop().create_task(_drain_spool(spool, gw, dek))
    gw.on_listening = _on_listening

    # Remove UPnP mapping cleanly on shutdown
    if _upnp_mapped_port:
        import atexit
        from proxion_messenger_core.upnp import remove_upnp_map
        atexit.register(remove_upnp_map, _upnp_mapped_port)

    from proxion_messenger_core.lifecycle import GatewayBindError, watch_stdin_for_shutdown
    # Desktop sidecar: the app holds our stdin open. "shutdown", or EOF when the
    # app exits for any reason (quit, relaunch, update, crash), stops the gateway
    # cleanly so it is never orphaned.
    _eof_stops = os.environ.get("PROXION_SHUTDOWN_ON_STDIN_EOF") == "1"
    _loop = asyncio.get_running_loop()

    def _request_stop():
        try:
            _loop.call_soon_threadsafe(gw._stop_event.set)
        except RuntimeError:
            pass  # loop already closed: the gateway is exiting anyway

    # Moving this data dir to another machine (vault_transfer): accepted only
    # from the desktop app on stdin, only with a vault, never over HTTP.
    export = {"cmd": None, "out": None}

    async def _begin_export(line: str) -> None:
        from proxion_messenger_core import vault_transfer as vt
        cmd = vt.parse_export(line)
        del line
        if cmd is None:
            print(f"{vt.EXPORT_FAILED_LINE} bad_command", flush=True)
            return
        reason = None
        if dek is None:
            reason = "no_vault"
        elif export["cmd"] is not None:
            reason = "busy"
        elif _drain_task is None and spool is not None:
            reason = "spool_not_drained"  # not listening yet
        elif _drain_task is not None and not _drain_task.done():
            reason = "spool_not_drained"
        if reason is None:
            try:
                export["out"] = await asyncio.to_thread(vt.check_export, data_dir, dek, cmd)
            except vt.TransferRefused as exc:
                reason = exc.reason
        if reason is not None:
            cmd.wipe()
            print(f"{vt.EXPORT_FAILED_LINE} {reason}", flush=True)
            return
        export["cmd"] = cmd
        import logging as _logging
        _logging.getLogger("proxion.gateway").info("moving the data folder: stopping the gateway")
        gw._stop_event.set()

    def _on_command(line: str) -> None:
        from proxion_messenger_core.vault_transfer import is_export_line
        if is_export_line(line):
            try:
                asyncio.run_coroutine_threadsafe(_begin_export(line), _loop)
            except RuntimeError:
                pass

    if channel is not None:
        # The locked phase already reads stdin; keep that one reader.
        channel.unlocked(_request_stop, eof_stops=_eof_stops, command_cb=_on_command)
    elif _eof_stops and sys.stdin is not None:
        watch_stdin_for_shutdown(sys.stdin, _request_stop)
    try:
        await gw.run()
        if export["cmd"] is not None:
            return await _finish_export(data_dir, dek, export["cmd"], export["out"],
                                        (_snapshot_task, _drain_task))
    except GatewayBindError as exc:
        import logging as _logging
        hint = (" Another Proxion (or another program) is using it; close it or pick"
                " another port with PROXION_HTTP_PORT / PROXION_WS_PORT.") if exc.in_use else ""
        _logging.getLogger("proxion.gateway").error("Gateway not started: %s.%s", exc, hint)
        print(f"Proxion gateway could not start: {exc}.{hint}", file=sys.stderr, flush=True)
        # Machine-readable line for the desktop app, which shows it to the user.
        kind = "port_in_use" if exc.in_use else "bind_failed"
        print(f"PROXION_GATEWAY_ERROR {kind} {exc.port}", flush=True)
        return EXIT_BIND_FAILED
    return 0


async def _finish_export(data_dir: Path, dek, cmd, out_path, tasks) -> int:
    """The gateway has stopped: write the moved-out marker and the bundle, then exit."""
    from proxion_messenger_core import vault_transfer as vt
    import logging as _logging
    for t in tasks:
        if t is not None and not t.done():
            t.cancel()
    await asyncio.gather(*(t for t in tasks if t is not None), return_exceptions=True)
    try:
        result = await asyncio.to_thread(vt.export_data_dir, data_dir, dek, cmd, out_path)
    except vt.TransferRefused as exc:
        print(f"Proxion: the data folder could not be exported ({exc}). Nothing was changed.",
              file=sys.stderr, flush=True)
        print(f"{vt.EXPORT_FAILED_LINE} {exc.reason}", flush=True)
        return EXIT_EXPORT_FAILED
    finally:
        cmd.wipe()
    _logging.getLogger("proxion.gateway").info(
        "data folder exported: %d files; this data folder is not used here any more", len(result.files))
    from proxion_messenger_core.gateway_vault import _b64u
    print(f"{vt.EXPORTED_LINE} {_b64u(result.header.bundle_id)}", flush=True)
    return 0


async def _drain_spool(spool, gw, dek) -> None:
    import logging as _logging
    try:
        n = await spool.drain(gw, dek)
        if gw._spool_tampered is not None:
            # The desktop app shows this; the web UI learns it at sign-in.
            print(f"PROXION_SPOOL_TAMPERED {spool.set_aside}", flush=True)
        print(f"PROXION_SPOOL_DRAINED {n}", flush=True)
    except Exception:
        _logging.getLogger("proxion.gateway").warning("spool drain failed; deliveries kept for the next unlock")
    finally:
        spool.close()


def _self_test_sqlcipher() -> int:
    """Prove the bundled SQLCipher driver works (CI runs this on the frozen binary)."""
    import tempfile
    from proxion_messenger_core._store._sqlcipher import connect_encrypted, WrongKeyError

    key = os.urandom(32)
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / "selftest.db"
        conn = connect_encrypted(path, key)
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("CREATE VIRTUAL TABLE f USING fts5(body)")
        conn.execute("INSERT INTO f(body) VALUES ('selftest marker')")
        conn.commit()
        conn.close()
        conn = connect_encrypted(path, key)
        hit = conn.execute("SELECT count(*) FROM f WHERE f MATCH 'marker'").fetchone()[0]
        conn.close()
        if hit != 1:
            print("SQLCIPHER_SELFTEST_FAIL fts5", flush=True)
            return 1
        try:
            connect_encrypted(path, os.urandom(32)).close()
        except WrongKeyError:
            pass
        else:
            print("SQLCIPHER_SELFTEST_FAIL wrong key opened", flush=True)
            return 1
    print("SQLCIPHER_SELFTEST_OK", flush=True)
    return 0


def _self_test_tls() -> int:
    """Prove the bundled OpenSSL offers hybrid post-quantum TLS (X25519MLKEM768).

    CI runs this on the frozen binary so a release built against an OpenSSL
    older than 3.5 fails instead of shipping classical-only key exchange.
    """
    import ssl
    from proxion_messenger_core.network import hybrid_tls_available
    print(ssl.OPENSSL_VERSION, flush=True)
    if hybrid_tls_available():
        print("TLS_HYBRID_OK", flush=True)
        return 0
    print("TLS_HYBRID_MISSING", flush=True)
    return 1


if __name__ == "__main__":
    if "--self-test-sqlcipher" in sys.argv[1:]:
        sys.exit(_self_test_sqlcipher())
    if "--self-test-tls" in sys.argv[1:]:
        sys.exit(_self_test_tls())
    sys.exit(asyncio.run(main(sys.argv[1:])))
