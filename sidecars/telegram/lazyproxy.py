"""A listener that starts the process behind it on the first connection and stops it again once nobody has used it for a while.

Shared by the supervisors of `sidecars/gws/accounts.py` and `sidecars/telegram/accounts.py`: the account's public port is answered by this listener, the account's own process (a Google
Workspace guard, a telegram-mcp) listens on an address of its own, and bytes are piped between the two. This file is kept byte-identical in both directories (each is mounted into its own
container; a test fails when the two copies differ), so change both together.

What it does for one account:

- Nothing runs before the first connection that sends something. A connection that sends nothing (a port probe) does not start the process.
- The first request starts the process and waits, bounded by `start_timeout`, until it accepts connections; every connection that arrives meanwhile waits for the same start. The request that
  was held is then forwarded as it arrived (the bytes are not parsed, so a header or a path reaches the process exactly as the client sent it).
- A start that fails (the process exits, never listens, cannot be started) answers every waiting client `503` with a short text and is tried again by the next connection: nothing is cached.
- With no connection open and nothing sent or received for `idle` seconds the process is stopped (`idle <= 0` never stops it). A connection that stays open, such as a stream a client holds,
  keeps the process up.
- `probe`, when given, is the start of a health request (`b"GET /health "`): while the process is not running the listener answers it itself, 200, without starting anything; while it runs the
  probe is forwarded and counts as neither a connection nor activity, so a container's periodic check neither wakes an idle account nor keeps a busy-looking one alive.
"""

from __future__ import annotations

import asyncio
import os
import signal
import socket
import subprocess
import sys
import time
from typing import Callable, Optional

CHUNK = 65536
READY_POLL = 0.1
STOP_GRACE = 10
DEFAULT_IDLE = 600.0
DEFAULT_START_TIMEOUT = 60.0


def env_seconds(name: str, default: float) -> float:
    """A number of seconds out of the environment (the default when the variable is unset or not a number)."""
    try:
        return float(os.environ[name])
    except (KeyError, ValueError):
        return default


def free_loopback_port() -> int:
    """A port nothing listens on at the moment, on the loopback."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def stop_child(child: subprocess.Popen) -> None:
    """Ask the process to end, and end it when it has not within the grace period."""
    child.terminate()
    try:
        child.wait(STOP_GRACE)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


class LazyAccount:
    """One account: a listener on `listen` and, while it is wanted, a process on the address `start` says.

    `start()` starts the process and returns it with the `(host, port)` it will listen on; it may raise (the account cannot be started now).
    `refuse()` returns a reason to answer `503` without starting anything (an account that is not signed in), or None.
    `stale()` is true when a running process no longer matches what is on disk (the account was signed in again): it is stopped, and the next connection starts it on the new state.
    """

    def __init__(
        self,
        name: str,
        listen: tuple[str, int],
        start: Callable[[], "tuple[subprocess.Popen, tuple[str, int]]"],
        *,
        idle: float = DEFAULT_IDLE,
        start_timeout: float = DEFAULT_START_TIMEOUT,
        log: Callable[[str], None] = lambda text: print(text, file=sys.stderr, flush=True),
        refuse: "Optional[Callable[[], Optional[str]]]" = None,
        stale: "Optional[Callable[[], bool]]" = None,
        probe: "Optional[bytes]" = None,
    ):
        self.name = name
        self.listen_on = listen
        self._start_fn = start
        self.idle = idle
        self.start_timeout = start_timeout
        self.log = log
        self.refuse = refuse
        self.stale = stale
        self.probe = probe
        self.server: "Optional[asyncio.AbstractServer]" = None
        self.child: "Optional[subprocess.Popen]" = None
        self.upstream: "Optional[tuple[str, int]]" = None
        self.ready = False
        self.connections = 0
        self.last = time.monotonic()
        self._lock: "Optional[asyncio.Lock]" = None
        self._starting: "Optional[asyncio.Future]" = None
        self._handlers: set = set()
        self._listen_error = ""

    @property
    def lock(self) -> asyncio.Lock:
        if self._lock is None:
            self._lock = asyncio.Lock()
        return self._lock

    def running(self) -> bool:
        return self.ready and self.child is not None and self.child.poll() is None

    async def listen(self) -> None:
        """Listen on the account's port (again, when it could not be bound before: another process had it)."""
        if self.server is not None:
            return
        try:
            self.server = await asyncio.start_server(self._handle, *self.listen_on)
        except OSError as exc:
            if str(exc) != self._listen_error:
                self._listen_error = str(exc)
                self.log(f"{self.name}: cannot listen on {self.listen_on[0]}:{self.listen_on[1]}: {exc}")
            return
        self._listen_error = ""

    async def close(self) -> None:
        """Stop listening, end the open connections and stop the process."""
        if self.server is not None:
            self.server.close()
            self.server = None
        for handler in list(self._handlers):
            handler.cancel()
        if self._handlers:
            await asyncio.gather(*self._handlers, return_exceptions=True)
        await self.stop("shutting down")

    async def stop(self, reason: str, *, only_if_idle: bool = False) -> None:
        async with self.lock:
            child = self.child
            if child is None:
                return
            if only_if_idle and not self._idle_now():
                return
            self.child = None
            self.ready = False
            self.log(f"{self.name}: stopping ({reason})")
            await asyncio.get_running_loop().run_in_executor(None, stop_child, child)

    def _idle_now(self) -> bool:
        return self.idle > 0 and self.connections == 0 and time.monotonic() - self.last >= self.idle

    async def tick(self) -> None:
        """Called about once a second: forget a process that exited, stop one that is stale or has been idle long enough."""
        child = self.child
        if child is None or not self.ready:
            return
        code = child.poll()
        if code is not None:
            self.log(f"{self.name}: exited with {code}; it starts again on the next connection")
            self.child = None
            self.ready = False
            return
        if self.stale is not None and self.stale():
            await self.stop("what it runs on changed")
        elif self._idle_now():
            await self.stop(f"idle for {self.idle:g}s", only_if_idle=True)

    async def ensure(self) -> None:
        """Wait until the process is running, starting it when it is not. Everyone who asks while it starts gets the same outcome."""
        if self.running():
            return
        if self._starting is None or self._starting.done():
            self._starting = asyncio.ensure_future(self._start())
            self._starting.add_done_callback(lambda future: future.cancelled() or future.exception())
        await asyncio.shield(self._starting)

    async def _start(self) -> None:
        async with self.lock:
            if self.running():
                return
            self.child = None
            self.ready = False
            child, upstream = self._start_fn()
            self.child, self.upstream = child, upstream
            loop = asyncio.get_running_loop()
            deadline = loop.time() + self.start_timeout
            try:
                while True:
                    code = child.poll()
                    if code is not None:
                        raise RuntimeError(f"it exited with {code} before it listened")
                    try:
                        _, probe = await asyncio.open_connection(*upstream)
                        probe.close()
                        break
                    except OSError:
                        if loop.time() > deadline:
                            raise TimeoutError(f"it did not listen within {self.start_timeout:g}s") from None
                        await asyncio.sleep(READY_POLL)
            except asyncio.CancelledError:
                child.kill()
                self.child = None
                raise
            except Exception:
                self.child = None
                await loop.run_in_executor(None, stop_child, child)
                raise
            self.ready = True
            self.last = time.monotonic()
            self.log(f"{self.name}: started, listening on {upstream[0]}:{upstream[1]}")

    async def _handle(self, client_reader: asyncio.StreamReader, client_writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        self._handlers.add(task)
        counted = False
        upstream_writer = None
        try:
            head = await client_reader.read(CHUNK)
            if not head:
                return
            quiet = self.probe is not None and head.startswith(self.probe)
            if quiet and not self.running():
                await self._reply(client_writer, 200, '{"status": "idle"}', "application/json")
                return
            if not quiet:
                self.connections += 1
                counted = True
                self.last = time.monotonic()
                reason = self.refuse() if self.refuse is not None else None
                if reason:
                    await self._reply(client_writer, 503, reason)
                    return
                try:
                    await self.ensure()
                except Exception as exc:  # noqa: BLE001 - whatever stopped it from starting is the client's 503 and the log's line
                    self.log(f"{self.name}: not started: {exc}")
                    await self._reply(client_writer, 503, f"{self.name} could not be started: {exc}")
                    return
            try:
                upstream_reader, upstream_writer = await asyncio.open_connection(*self.upstream)
            except OSError as exc:
                self.log(f"{self.name}: its process does not answer: {exc}")
                await self._reply(client_writer, 503, f"{self.name} does not answer")
                return
            upstream_writer.write(head)
            await upstream_writer.drain()
            await self._relay(client_reader, client_writer, upstream_reader, upstream_writer, quiet)
        except (ConnectionError, OSError):
            pass
        finally:
            if counted:
                self.connections -= 1
                self.last = time.monotonic()
            for writer in (client_writer, upstream_writer):
                if writer is not None:
                    writer.close()
            self._handlers.discard(task)

    async def _relay(self, client_reader, client_writer, upstream_reader, upstream_writer, quiet: bool) -> None:
        up = asyncio.ensure_future(self._pipe(client_reader, upstream_writer, quiet, True))
        down = asyncio.ensure_future(self._pipe(upstream_reader, client_writer, quiet, False))
        try:
            done, _ = await asyncio.wait({up, down}, return_when=asyncio.FIRST_COMPLETED)
            # The client only finished sending (a half-close): the response is still on its way. Anything else ends the exchange.
            if down not in done and up.result() == "eof":
                await down
        finally:
            for pipe in (up, down):
                pipe.cancel()
            await asyncio.gather(up, down, return_exceptions=True)

    async def _pipe(self, reader, writer, quiet: bool, half_close: bool) -> str:
        try:
            while True:
                data = await reader.read(CHUNK)
                if not data:
                    if half_close and writer.can_write_eof():
                        writer.write_eof()
                    return "eof"
                if not quiet:
                    self.last = time.monotonic()
                writer.write(data)
                await writer.drain()
        except (ConnectionError, OSError):
            return "error"

    @staticmethod
    async def _reply(writer: asyncio.StreamWriter, status: int, body: str, content_type: str = "text/plain; charset=utf-8") -> None:
        reason = {200: "OK", 503: "Service Unavailable"}[status]
        payload = body.encode()
        head = f"HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {len(payload)}\r\nConnection: close\r\n\r\n"
        try:
            writer.write(head.encode() + payload)
            await writer.drain()
        except (ConnectionError, OSError):
            pass


async def serve(accounts: "dict[str, LazyAccount]", *, hook: "Optional[Callable[[], object]]" = None) -> None:
    """Run the listeners of `accounts` until SIGTERM or SIGINT. `hook`, an async function, runs first on every round (a supervisor that reads its accounts again does it there, changing `accounts`)."""
    stopping = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, stopping.set)
    try:
        while not stopping.is_set():
            if hook is not None:
                await hook()
            for account in list(accounts.values()):
                await account.listen()
                await account.tick()
            idles = [account.idle for account in accounts.values() if account.idle > 0]
            interval = min([1.0, *(idle / 4 for idle in idles)])
            try:
                await asyncio.wait_for(stopping.wait(), max(0.05, interval))
            except asyncio.TimeoutError:
                pass
    finally:
        await asyncio.gather(*(account.close() for account in list(accounts.values())))
