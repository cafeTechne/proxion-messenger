"""Shared harness for tests that run a real ProxionGateway in a background thread.

Historically every such test module carried its own copy of ``_start_gateway``.
Those copies leaked: each call started a daemon thread with its own event loop
and two listening sockets, and nothing ever shut them down. A full-suite run
accumulated one live gateway per call site (43 of them; measured at 42 daemon
threads and 798 open handles after only nine modules). That pressure pushed
timing-sensitive socket tests past their deadlines on slow or loaded machines,
which surfaced as rare, non-reproducible failures in whichever socket-dependent
test happened to run when pressure peaked, rather than as a consistent failure
in one place.

The copies also hid startup failures. ``except Exception: ready.set()`` signalled
READY on failure, so ``assert ready.wait(...), "gateway failed to start"`` could
never fail; the test then made HTTP calls against a gateway that was never
listening and failed later with a confusing connection error.

This harness fixes both:

* startup errors are captured and re-raised at the call site,
* "ready" means the HTTP port actually accepts a connection,
* every gateway is registered for automatic shutdown by the autouse fixture in
  ``conftest.py``, so nothing outlives the test that created it.
"""
from __future__ import annotations

import asyncio
import json
import random
import socket
import threading
import time

import websockets

# Gateways started during the current test. Drained by the autouse
# _shutdown_test_gateways fixture in conftest.py.
_REGISTRY: list["GatewayHandle"] = []

# Budget for a gateway to come up. Deliberately generous: the wait polls and
# returns the moment the server is serving, so this costs nothing on the happy
# path and only buys slack when the machine is loaded. A full suite run puts
# thousands of tests through this, and a 5s budget was tight enough that
# startup occasionally lost the race on a busy Windows box.
STARTUP_TIMEOUT = 15.0


_HANDED_OUT: set[int] = set()


def free_port() -> int:
    """Return a currently-free localhost TCP port.

    Inherently racy: the port is released before the caller binds it. Prefer
    ``ws_port=0`` and ``http_port=0`` to serve_gateway, which bind OS-assigned
    ports and report them on the handle (and gw.config when those were 0 too).
    """
    # Ports from bind(0) come from the OS ephemeral range, which outgoing
    # connections also use, so they are often retaken before the gateway
    # binds them. Pick below every OS's ephemeral range instead.
    for _ in range(50):
        port = random.randint(20000, 32000)
        if port in _HANDED_OUT:
            continue
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
            except OSError:
                continue
        _HANDED_OUT.add(port)
        return port
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _port_accepts(port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


class GatewayHandle:
    """A running gateway plus the machinery needed to shut it down."""

    def __init__(self, gw, ws_port: int, http_port: int):
        self.gw = gw
        self.ws_port = ws_port
        self.http_port = http_port
        self.ready = threading.Event()
        self.error: BaseException | None = None
        self.loop: asyncio.AbstractEventLoop | None = None
        self.thread: threading.Thread | None = None
        self._stop_event: asyncio.Event | None = None

    def stop(self, timeout: float = 5.0) -> None:
        """Stop the gateway and join its thread. Safe to call more than once."""
        loop, stop_event = self.loop, self._stop_event
        if loop is not None and stop_event is not None:
            try:
                loop.call_soon_threadsafe(stop_event.set)
            except RuntimeError:
                pass  # loop already closed
        if self.thread is not None:
            self.thread.join(timeout=timeout)
            if self.thread.is_alive():
                raise RuntimeError("gateway fixture thread did not stop")


def serve_gateway(gw, ws_port: int, http_port: int, *, serve_http: bool = True,
                  wait_http: bool = True, timeout: float = STARTUP_TIMEOUT,
                  web_dir: str | None = None,
                  auto_shutdown: bool = True) -> GatewayHandle:
    """Run ``gw`` in a background thread and wait until it is actually serving.

    ``web_dir`` serves static files from that directory (default: none, so
    every static path 404s).

    ``auto_shutdown=False`` keeps the gateway out of the per-test drain, for a
    session-scoped fixture that must call ``handle.stop()`` in its own teardown.

    Raises RuntimeError if the gateway fails to start or never accepts a
    connection, instead of handing back a dead gateway.
    """
    handle = GatewayHandle(gw, ws_port, http_port)
    loop = asyncio.new_event_loop()
    # ws_port=0: the server binds an OS-assigned port; read it from
    # handle.ws_port (and gw.config.port, when that was 0 too) once this returns.
    handle.loop = loop

    def _run():
        asyncio.set_event_loop(loop)

        async def _serve():
            stop = asyncio.Event()
            handle._stop_event = stop
            # stop() may run synchronously on the client test's event-loop
            # thread. Do not wait ten seconds for that paused client to answer
            # the close handshake before releasing the fixture's sockets.
            async with websockets.serve(gw.handle_client, "127.0.0.1", ws_port, close_timeout=0.5) as server:
                if ws_port == 0:
                    # Bound by the OS, so no other process can take it between
                    # picking and binding. Keep the gateway's config in step.
                    handle.ws_port = server.sockets[0].getsockname()[1]
                    if getattr(getattr(gw, "config", None), "port", None) == 0:
                        gw.config.port = handle.ws_port
                http_task = None
                if serve_http:
                    gw._http_bound = loop.create_future()
                    http_task = asyncio.create_task(gw._serve_http(web_dir, http_port))
                    await asyncio.wait({http_task, gw._http_bound},
                                       return_when=asyncio.FIRST_COMPLETED)
                    if http_task.done():
                        exc = http_task.exception() if not http_task.cancelled() else None
                        raise exc or RuntimeError(
                            f"gateway HTTP server exited before binding port {http_port}"
                        )
                    bound_port = gw._http_bound.result()
                    if http_port == 0 and isinstance(bound_port, int) and bound_port > 0:
                        handle.http_port = bound_port
                        if getattr(getattr(gw, "config", None), "http_port", None) == 0:
                            gw.config.http_port = bound_port
                handle.ready.set()
                try:
                    await stop.wait()
                finally:
                    if http_task is not None:
                        http_task.cancel()
                        await asyncio.gather(http_task, return_exceptions=True)

        try:
            loop.run_until_complete(_serve())
        except BaseException as exc:          # noqa: BLE001 - recorded, re-raised by caller
            handle.error = exc
            handle.ready.set()                # unblock the waiter; it checks .error
        finally:
            try:
                # Cancelling a task can start more (an anyio connect attempt
                # spawns its per-address tasks, a handler's finally block can
                # schedule a relay), so repeat until nothing is left. One pass
                # left a half-open connect attempt behind on slower hosts.
                for _ in range(10):
                    pending = asyncio.all_tasks(loop)
                    if not pending:
                        break
                    for task in pending:
                        task.cancel()
                    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
                loop.run_until_complete(loop.shutdown_asyncgens())
            finally:
                loop.close()

    handle.thread = threading.Thread(target=_run, daemon=True)
    if auto_shutdown:
        _REGISTRY.append(handle)
    handle.thread.start()

    if not handle.ready.wait(timeout=timeout):
        handle.stop()
        raise RuntimeError(f"gateway did not signal ready within {timeout}s")
    if handle.error is not None:
        handle.stop()
        raise RuntimeError(f"gateway failed to start: {handle.error!r}") from handle.error

    # Poll until the bound HTTP port accepts a connection.
    if serve_http and wait_http:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if handle.error is not None:
                handle.stop()
                raise RuntimeError(f"gateway failed to start: {handle.error!r}")
            if _port_accepts(handle.http_port):
                break
            time.sleep(0.02)
        else:
            handle.stop()
            raise RuntimeError(
                f"gateway HTTP port {handle.http_port} never accepted a connection "
                f"within {timeout}s"
            )
    return handle


# Public name used by the test modules. Deliberately NOT retrying on a different
# port: the gateway was constructed with these ports in its GatewayConfig
# (public_url, config.port), so serving on a different pair would leave the
# config silently inconsistent with reality. A rare free_port() collision should
# surface as a clear error instead.
start_gateway = serve_gateway


def shutdown_all(timeout: float = 5.0) -> int:
    """Stop every gateway started since the last drain. Returns how many."""
    stopped = 0
    failures = []
    while _REGISTRY:
        handle = _REGISTRY.pop()
        try:
            handle.stop(timeout=timeout)
            stopped += 1
        except Exception as exc:
            failures.append(exc)
    if failures:
        raise RuntimeError("gateway fixture shutdown failed") from failures[0]
    return stopped


REGISTER_TIMEOUT = 10.0


async def register(conn, did: str, timeout: float = REGISTER_TIMEOUT, **fields) -> dict:
    """Send ``register`` on a live socket and wait for the gateway to confirm it.

    Returns the ``registered`` frame. Replaces a fixed sleep after sending
    register, which was either wasted time or, on a slow runner, too short.
    Frames that arrive before the confirmation (config, snapshots) are dropped.
    """
    await conn.send(json.dumps({"cmd": "register", "did": did, **fields}))
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        left = deadline - loop.time()
        if left <= 0:
            raise AssertionError(f"no 'registered' reply for {did} within {timeout}s")
        msg = json.loads(await asyncio.wait_for(conn.recv(), timeout=left))
        if msg.get("type") == "registered":
            return msg
        if msg.get("type") in ("auth_challenge", "error"):
            raise AssertionError(f"register for {did} got {msg!r} instead of 'registered'")


def run_async(coro):
    """Run *coro* to completion on a private loop.

    Replaces ``run_async(...)``, which raises on
    Python 3.14 when the thread has no current loop. A private loop also leaves the
    thread's current loop untouched for other tests.
    """
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()
