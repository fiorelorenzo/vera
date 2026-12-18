"""A listener that starts the process behind it on the first connection and stops it again once nobody has used it for a while.

Shared by the supervisors of `sidecars/gws/accounts.py` and `sidecars/telegram/accounts.py`: the account's public port is answered by this listener, the account's own process (a Google
Workspace guard, a telegram-mcp) listens on an address of its own, and bytes are piped between the two. This file is kept byte-identical in both directories (each is mounted into its own
container; a test fails when the two copies differ), so change both together.

What it does for one account:

- Nothing runs before the first connection that sends something. A connection that sends nothing (a port probe) does not start the process.
- The first request starts the process and waits, bounded by `start_timeout`, until it accepts connections; every connection that arrives meanwhile waits for the same start. The request that
  was held is then forwarded as it arrived: its head is read (to see the method, the length of its body and the MCP session id) and passed on unchanged but for that one header, its body and the
  answers are passed as they come, so a path or any other header reaches the process exactly as the client sent it.
- A start that fails (the process exits, never listens, cannot be started) answers every waiting client `503` with a short text and is tried again by the next connection: nothing is cached.
- With no request open and nothing sent or received for `idle` seconds the process is stopped (`idle <= 0` never stops it). A connection that carries a request, open or in the middle of
  being answered, keeps the process up. A client's standing stream for server messages (a `GET` that accepts `text/event-stream`, which the MCP client opens after `initialize` and holds) is not a
  request: it does not keep the process up, it is closed when the process stops, and while the process is not running it is answered 405 (the spec's "no stream here", which a client takes without an
  error and without retrying) instead of waking the process.
- A client that begins a request and goes quiet (`LAZYPROXY_READ_TIMEOUT`, 30 s), or holds a keep-alive socket with nothing to ask (`LAZYPROXY_KEEPALIVE_TIMEOUT`, 120 s), is dropped. Every request is
  classified, not only a connection's first: the standing stream usually arrives on a socket that carried POSTs.
- A session survives the process. An MCP session lives in the server process's memory, so a client that comes back after an idle stop holds an id the new process answers 404 for. The listener
  remembers the `initialize` request of each session it saw opened; when a request carries the id of a session an earlier process issued, it runs `initialize` and `notifications/initialized`
  again on the new process (one connection of its own), swaps in the new id in the request and the client's id back in the answer: the client never sees the stop.
- `probe`, when given, is the start of a health request (`b"GET /health "`): while the process is not running the listener answers it itself, 200, without starting anything; while it runs the
  probe is forwarded and counts as neither a connection nor activity, so a container's periodic check neither wakes an idle account nor keeps a busy-looking one alive.
"""

from __future__ import annotations

import asyncio
import collections
import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
from typing import Callable, Optional

CHUNK = 65536
MAX_HEAD = 65536
MAX_INSPECT = 65536
MAX_SESSIONS = 256
MAX_REPLAY_ANSWER = 1 << 20
READY_POLL = 0.1
STOP_GRACE = 10
DEFAULT_IDLE = 600.0
DEFAULT_START_TIMEOUT = 60.0
# A client that has begun a request and goes quiet, and one that holds a keep-alive socket open with nothing to ask, are dropped after these many seconds
# (`LAZYPROXY_READ_TIMEOUT`, `LAZYPROXY_KEEPALIVE_TIMEOUT`): neither may hold a process up. A response being sent is not waited on this way.
DEFAULT_READ_TIMEOUT = 30.0
DEFAULT_KEEPALIVE_TIMEOUT = 120.0


def env_seconds(name: str, default: float) -> float:
    """A number of seconds out of the environment (the default when the variable is unset or not a number)."""
    try:
        return float(os.environ[name])
    except (KeyError, ValueError):
        return default


def free_loopback_port(avoid: "frozenset[int] | set[int]" = frozenset()) -> int:
    """A port nothing listens on at the moment, on the loopback, and that is not one in `avoid` (the ports processes that are starting have been given and may not have bound yet)."""
    while True:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        if port not in avoid:
            return port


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
        self.reinit_timeout = 30.0
        self.read_timeout = env_seconds("LAZYPROXY_READ_TIMEOUT", DEFAULT_READ_TIMEOUT)
        self.keepalive_timeout = env_seconds("LAZYPROXY_KEEPALIVE_TIMEOUT", DEFAULT_KEEPALIVE_TIMEOUT)
        # How many times a process has been started: a session is tied to the one that issued it.
        self.generation = 0
        # The sessions clients hold (client's id to what opened it), and the tasks of the connections that are standing streams (they carry no request).
        self.sessions: "collections.OrderedDict[str, _Session]" = collections.OrderedDict()
        self.streams: set = set()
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
        self.log(f"{self.name}: listening on {self.listen_on[0]}:{self.listen_on[1]}, its process starts on the first call")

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
            # A standing stream ends with the process it was on; the client's retry is answered 405 until its next request starts the process.
            for stream in list(self.streams):
                stream.cancel()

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
                        # Something listens there; it is the process's only if the process is still alive a moment later (a port that was taken between its choice and the bind kills it).
                        await asyncio.sleep(READY_POLL)
                        if child.poll() is not None:
                            raise RuntimeError(f"it exited with {child.returncode} before it listened")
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
            self.generation += 1
            self.last = time.monotonic()
            self.log(f"{self.name}: started, listening on {upstream[0]}:{upstream[1]}")

    # ---- one client connection -------------------------------------------------------------------------------------------------------------------------------------------------------------

    async def _handle(self, client_reader: asyncio.StreamReader, client_writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        self._handlers.add(task)
        conn = _Conn()
        try:
            await self._serve(conn, client_reader, client_writer, task)
        except (ConnectionError, OSError, ValueError):
            pass
        finally:
            if conn.counted:
                self.connections -= 1
                self.last = time.monotonic()
            self.streams.discard(task)
            if conn.responses is not None:
                conn.responses.cancel()
            for writer in (client_writer, conn.writer):
                if writer is not None:
                    writer.close()
            self._handlers.discard(task)

    async def _serve(self, conn: "_Conn", reader: asyncio.StreamReader, writer: asyncio.StreamWriter, task) -> None:
        buf = b""
        while True:
            head, buf = await _read_head(reader, buf, lambda pending: self._head_timeout(conn, pending))
            if head is None:
                break
            request = _Request(head)
            # Every request is classified, not only the first of a connection: a client reuses its keep-alive socket, so the standing stream usually arrives on one that carried POSTs.
            kind = self._classify(request, head)
            if conn.kind is None:
                conn.kind = kind
                if kind == "probe" and not self.running():
                    await self._reply(writer, 200, '{"status": "idle"}', "application/json")
                    return
                if kind == "request":
                    conn.counted = True
                    self.connections += 1
            if kind == "stream":
                if not self.running():
                    # The client's standing stream for server messages: with the process stopped it is not worth waking it for. 405 is the spec's "no stream here", which a client takes without
                    # an error and does not retry; the next request it makes starts the process.
                    await self._reply(writer, 405, "no stream while the process is not running", extra="Allow: POST, DELETE\r\n")
                    return
                if conn.counted:
                    # It was counted as a connection with a request: the stream is not one, and what it carries is not activity.
                    conn.counted = False
                    self.connections -= 1
                    self.last = time.monotonic()
                conn.kind = "stream"
                self.streams.add(task)
            if conn.kind != "probe":
                if conn.kind == "request":
                    self.last = time.monotonic()
                reason = self.refuse() if self.refuse is not None else None
                if reason:
                    await self._reply(writer, 503, reason)
                    return
                try:
                    await self.ensure()
                except Exception as exc:  # noqa: BLE001 - whatever stopped it from starting is the client's 503 and the log's line
                    self.log(f"{self.name}: not started: {exc}")
                    await self._reply(writer, 503, f"{self.name} could not be started: {exc}")
                    return

            # The body: kept whole when it is a small POST (an `initialize` is remembered), passed on as it comes otherwise.
            body = b""
            streamed = 0
            if request.chunked:
                conn.raw = True
            elif request.method == "POST" and 0 < request.length <= MAX_INSPECT:
                body, buf = await _read_exact(reader, buf, request.length, self.read_timeout)
            else:
                streamed = request.length

            action = None
            try:
                head, action = await self._sessions_for(request, head, body)
            except Exception as exc:  # noqa: BLE001 - a session that cannot be carried over is the client's 503
                self.log(f"{self.name}: cannot carry the session over: {exc}")
                await self._reply(writer, 503, f"{self.name} could not carry the session over: {exc}")
                return
            try:
                await self._connect_upstream(conn, writer)
            except OSError as exc:
                self.log(f"{self.name}: its process does not answer: {exc}")
                await self._reply(writer, 503, f"{self.name} does not answer")
                return
            conn.actions.append(action)
            conn.sent += 1
            conn.writer.write(head + body)
            if streamed:
                buf = await _pass_exact(reader, conn.writer, buf, streamed, self._touch(conn), self.read_timeout)
            await conn.writer.drain()
            if conn.raw:
                break
        # The client sent all it had or switched to raw bytes: pass what is left of it, then wait for the response to the last request.
        if conn.writer is not None:
            if buf:
                conn.writer.write(buf)
            if conn.raw:
                touch = self._touch(conn)
                while True:
                    data = await _read(reader, lambda: None if conn.sent > conn.seen else self.read_timeout)
                    if not data:
                        break
                    touch()
                    conn.writer.write(data)
                    await conn.writer.drain()
            if conn.writer.can_write_eof():
                conn.writer.write_eof()
            if conn.responses is not None:
                await asyncio.shield(conn.responses)

    def _classify(self, request: "_Request", head: bytes) -> str:
        if self.probe is not None and head.startswith(self.probe):
            return "probe"
        if request.method == "GET" and b"text/event-stream" in head.lower():
            return "stream"
        return "request"

    def _touch(self, conn: "_Conn") -> Callable[[], None]:
        """What marks traffic as activity: every connection but a health probe and a standing stream (read when the traffic comes: a connection becomes a stream when one arrives on it)."""
        def touch() -> None:
            if conn.kind == "request":
                self.last = time.monotonic()
        return touch

    def _head_timeout(self, conn: "_Conn", buf: bytes) -> "Optional[float]":
        """How long to wait for the rest of a request head, or for the next one: not while a response is still being sent (a long call), and not on a standing stream."""
        if buf:
            return self.read_timeout
        if conn.kind == "stream" or conn.sent > conn.seen:
            return None
        return self.keepalive_timeout

    async def _connect_upstream(self, conn: "_Conn", client_writer: asyncio.StreamWriter) -> None:
        """The connection to the process (opened again when the process has been started anew since)."""
        if conn.writer is not None and conn.generation == self.generation:
            return
        if conn.responses is not None:
            conn.responses.cancel()
        if conn.writer is not None:
            conn.writer.close()
        reader, writer = await asyncio.open_connection(*self.upstream)
        conn.writer, conn.generation = writer, self.generation
        conn.sent = conn.seen = 0
        conn.actions.clear()
        conn.responses = asyncio.ensure_future(self._respond(conn, reader, client_writer))

    async def _respond(self, conn: "_Conn", reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """Pass the process's answers on. The head of each answer is read to carry the session id (the rest of it is passed as it comes)."""
        touch = self._touch(conn)
        buf = b""
        try:
            while True:
                data = await reader.read(CHUNK)
                if not data:
                    return
                touch()
                if conn.raw or conn.sent == conn.seen:
                    writer.write(data)
                    await writer.drain()
                    continue
                buf += data
                end = buf.find(b"\r\n\r\n")
                if end < 0:
                    if len(buf) > MAX_HEAD:
                        conn.raw = True
                        writer.write(buf)
                        buf = b""
                    continue
                head, buf = buf[: end + 4], buf[end + 4 :]
                status = _status(head)
                if status >= 200:
                    conn.seen += 1
                    action = conn.actions.popleft() if conn.actions else None
                    head = self._answer(head, action)
                writer.write(head + buf)
                buf = b""
                await writer.drain()
        except (ConnectionError, OSError):
            return
        finally:
            writer.close()

    # ---- the MCP session id --------------------------------------------------------------------------------------------------------------------------------------------------------------
    # A session is the server process's memory of an `initialize`: a process that has been stopped and started again does not know the id a client holds and answers 404, which a client has to
    # notice and answer by starting over. Nothing here depends on that: the listener remembers each session's `initialize` request, and when a request arrives with the id of a session
    # a previous process issued it makes the new process initialize the same way (`initialize`, then `notifications/initialized`, on a connection of its own), puts the new id in the request
    # and puts the id the client knows back in the answer, so the client keeps one id for as long as it likes and never sees a 404 for an idle stop.

    async def _sessions_for(self, request: "_Request", head: bytes, body: bytes) -> "tuple[bytes, object]":
        sid = request.header("mcp-session-id")
        if sid:
            session = self.sessions.get(sid)
            if session is None:
                return head, None
            self.sessions.move_to_end(sid)
            if session.generation != self.generation:
                await self._reinitialize(session)
            if session.upstream != sid:
                head = _set_header(head, "mcp-session-id", session.upstream)
            return head, ("delete" if request.method == "DELETE" else "map", sid)
        if request.method == "POST" and body and b'"initialize"' in body:
            try:
                message = json.loads(body)
            except ValueError:
                return head, None
            if isinstance(message, dict) and message.get("method") == "initialize":
                return head, ("learn", _Session(request.target, request.replay_headers(), body))
        return head, None

    def _answer(self, head: bytes, action) -> bytes:
        if action is None:
            return head
        kind = action[0]
        if kind == "learn":
            sid = _header(head, "mcp-session-id")
            if sid:
                session = action[1]
                session.upstream, session.generation = sid, self.generation
                self.sessions[sid] = session
                while len(self.sessions) > MAX_SESSIONS:
                    self.sessions.popitem(last=False)
            return head
        if kind == "delete":
            self.sessions.pop(action[1], None)
        if _header(head, "mcp-session-id") is not None:
            head = _set_header(head, "mcp-session-id", action[1])
        return head

    async def _reinitialize(self, session: "_Session") -> None:
        async with session.lock:
            if session.generation == self.generation:
                return
            generation = self.generation
            host, port = self.upstream
            answer = await _post(host, port, session, session.body, None, self.reinit_timeout)
            status = _status(answer)
            sid = _header(answer, "mcp-session-id")
            if status != 200 or not sid:
                raise RuntimeError(f"the new process refused the session (initialize answered {status})")
            ready = await _post(host, port, session, b'{"jsonrpc":"2.0","method":"notifications/initialized"}', sid, self.reinit_timeout)
            if not 200 <= _status(ready) < 300:
                raise RuntimeError(f"the new process refused the session (initialized answered {_status(ready)})")
            session.upstream, session.generation = sid, generation
            self.log(f"{self.name}: a session of a previous process carried over to the new one")

    @staticmethod
    async def _reply(writer: asyncio.StreamWriter, status: int, body: str, content_type: str = "text/plain; charset=utf-8", extra: str = "") -> None:
        reason = {200: "OK", 400: "Bad Request", 405: "Method Not Allowed", 503: "Service Unavailable"}[status]
        payload = body.encode()
        head = f"HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {len(payload)}\r\n{extra}Connection: close\r\n\r\n"
        try:
            writer.write(head.encode() + payload)
            await writer.drain()
        except (ConnectionError, OSError):
            pass


class _Conn:
    """What one client connection to the listener has: what it is (a health probe, a standing stream, anything else), and its connection to the process."""

    def __init__(self):
        self.kind: "Optional[str]" = None
        self.counted = False
        self.raw = False
        self.writer: "Optional[asyncio.StreamWriter]" = None
        self.responses: "Optional[asyncio.Future]" = None
        self.generation = -1
        self.sent = 0
        self.seen = 0
        self.actions: "collections.deque" = collections.deque()


class _Session:
    """An MCP session as the client knows it: the request that opened it (to open the same on a new process) and the id the current process knows it by."""

    def __init__(self, target: str, headers: "list[tuple[str, str]]", body: bytes):
        self.target = target
        self.headers = headers
        self.body = body
        self.upstream = ""
        self.generation = -1
        self.lock = asyncio.Lock()


class _Request:
    def __init__(self, head: bytes):
        lines = head[:-4].decode("latin-1").split("\r\n")
        parts = lines[0].split(" ")
        if len(parts) != 3 or not parts[2].startswith("HTTP/1."):
            raise ValueError("not an HTTP/1.x request")
        self.method, self.target = parts[0], parts[1]
        self.headers = []
        for line in lines[1:]:
            if ":" in line:
                key, value = line.split(":", 1)
                self.headers.append((key.strip(), value.strip()))
        lengths = [value for name, value in self.headers if name.lower() == "content-length"]
        self.chunked = any(name.lower() == "transfer-encoding" for name, _ in self.headers)
        self.length = int(lengths[0]) if lengths and lengths[0].isdigit() else 0

    def header(self, name: str) -> "Optional[str]":
        for key, value in self.headers:
            if key.lower() == name:
                return value
        return None

    def replay_headers(self) -> "list[tuple[str, str]]":
        """The headers to open the same session again with: the client's own, less what belongs to one connection or one body."""
        skip = {"content-length", "connection", "keep-alive", "transfer-encoding", "te", "upgrade", "expect", "mcp-session-id", "proxy-connection"}
        return [(key, value) for key, value in self.headers if key.lower() not in skip]


async def _read(reader: asyncio.StreamReader, timeout: "Optional[float] | Callable[[], Optional[float]]") -> bytes:
    """What the client sends next. A client that goes quiet for `timeout` seconds is dropped: it must not hold a process up for ever. `timeout` may be a function, asked again every second (a
    wait that began while a response was still being sent starts counting when the response is done); None waits for ever."""
    if not callable(timeout):
        try:
            return await asyncio.wait_for(reader.read(CHUNK), timeout)
        except asyncio.TimeoutError:
            raise ConnectionError("the client stopped sending") from None
    since = time.monotonic()
    while True:
        limit = timeout()
        now = time.monotonic()
        if limit is None:
            since = now
        try:
            return await asyncio.wait_for(reader.read(CHUNK), 1.0 if limit is None else max(0.05, min(1.0, since + limit - now)))
        except asyncio.TimeoutError:
            if limit is not None and time.monotonic() - since >= limit:
                raise ConnectionError("the client stopped sending") from None


async def _read_head(reader: asyncio.StreamReader, buf: bytes, timeout: "Callable[[bytes], Optional[float]]") -> "tuple[Optional[bytes], bytes]":
    """The next request head (up to the blank line) and what follows it; None when the client ended with nothing to say."""
    while True:
        end = buf.find(b"\r\n\r\n")
        if end >= 0:
            return buf[: end + 4], buf[end + 4 :]
        if len(buf) > MAX_HEAD:
            raise ValueError("request head too large")
        data = await _read(reader, lambda: timeout(buf))
        if not data:
            if buf.strip():
                raise ValueError("request ended inside its head")
            return None, b""
        buf += data


async def _read_exact(reader: asyncio.StreamReader, buf: bytes, length: int, timeout: float) -> "tuple[bytes, bytes]":
    while len(buf) < length:
        data = await _read(reader, timeout)
        if not data:
            raise ConnectionError("request ended inside its body")
        buf += data
    return buf[:length], buf[length:]


async def _pass_exact(reader: asyncio.StreamReader, writer: asyncio.StreamWriter, buf: bytes, length: int, touch: Callable[[], None], timeout: float) -> bytes:
    """Pass `length` bytes of a body (what is already in `buf` first) and return what is left over."""
    while True:
        take, buf = buf[:length], buf[length:]
        writer.write(take)
        length -= len(take)
        if length <= 0:
            return buf
        await writer.drain()
        buf = await _read(reader, timeout)
        if not buf:
            raise ConnectionError("request ended inside its body")
        touch()


def _status(head: bytes) -> int:
    try:
        return int(head.split(b" ", 2)[1])
    except (IndexError, ValueError):
        return 0


def _header(head: bytes, name: str) -> "Optional[str]":
    match = re.search(rb"(?im)^" + re.escape(name.encode()) + rb":[ \t]*([^\r\n]*)", head)
    return match.group(1).decode("latin-1").strip() if match else None


def _set_header(head: bytes, name: str, value: str) -> bytes:
    return re.sub(rb"(?im)^(" + re.escape(name.encode()) + rb":)[ \t]*[^\r\n]*", lambda m: m.group(1) + b" " + value.encode("latin-1"), head, count=1)


async def _post(host: str, port: int, session: _Session, body: bytes, session_id: "Optional[str]", timeout: float) -> bytes:
    """One POST for a session, on a connection of its own that the server closes after answering. Returns what it answered, head first."""
    lines = [f"POST {session.target} HTTP/1.1"]
    lines += [f"{key}: {value}" for key, value in session.headers if key.lower() != "accept-encoding"]
    lines += ["Accept-Encoding: identity", f"Content-Length: {len(body)}", "Connection: close"]
    if session_id:
        lines.append(f"mcp-session-id: {session_id}")
    reader, writer = await asyncio.open_connection(host, port)
    try:
        writer.write(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1") + body)
        await writer.drain()

        async def read_all() -> bytes:
            chunks = []
            size = 0
            while size < MAX_REPLAY_ANSWER:
                data = await reader.read(CHUNK)
                if not data:
                    break
                chunks.append(data)
                size += len(data)
            return b"".join(chunks)

        return await asyncio.wait_for(read_all(), timeout)
    finally:
        writer.close()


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
