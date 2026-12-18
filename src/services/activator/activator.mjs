// The activator (LOR-1399): the one always-on process that holds the loopback address of each request-only service, so the service itself can be stopped.
//
// For each target it listens where the service's clients already connect. The first connection starts the service's containers (through the lazy guard: start and stop of
// exactly those containers, `docker-client.mjs`), waits until the service accepts connections on its backend port, and joins the client to it; the bytes the client sent while it waited are
// kept by the kernel and delivered. Every byte in either direction is activity, and a request still waiting for its answer is work in progress (a run of the workspace is silent as long as it takes). A service with neither for `idleMs` is stopped, its silent connections closed, and the next connection starts it again.
// It is a TCP forwarder: it reads no request, adds no header and holds no credential, so a service sees exactly what its client sent.
//
// Passive requests (LOR-1406): a target may name request paths that only watch the service, a server-sent feed a page keeps open whether or not anybody uses what it feeds
// (`browser-live`'s `/live/activity`). Such a request is not use of the service. It never starts it, never extends its idle period (its bytes, its opening and its closing are not
// activity), and is not work in progress. While the service runs it is joined to it like any other; when the service is stopped the request is held open here, answered with an
// empty event stream, and ended the moment the service starts, so its client opens it again and is joined to the real one; a service stopped for idleness ends the joined ones the same
// way and the clients' retries are held, never a restart. A rule may name a test of the feed's own events (`inUse`): an event that says something is in use counts as activity.
// Only the first request line of a connection is read (`GET <path>`), and only for a target that names passive paths; a connection whose first request is any other is the service's, as before.
//
// What it does not do: it never creates or removes a container, never reads a log, and starts nothing it was not given. A container started by something else (`docker compose up -d`, which starts
// every service of the project) is noticed at the next tick and gets the same idle clock, so a `veractl up` leaves nothing running that nobody uses.
//
// What it says: `GET /status` on its own loopback port (`ACTIVATOR_PORT`) lists each target's phase: `stopped` (idle, or not asked for yet), `starting`, `running`, or `failed` with the reason
// of the last start that did not work. `doctor` and the installation's check read it, to count an idle service as healthy and a service that fails to start as broken.
import { createServer as createHttpServer } from "node:http";
import { connect, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const BACKEND_HOST = "127.0.0.1";

/** How long a connection may take to send its request line, and the longest line read before the request is taken for no feed (a passive target only). */
const PEEK_MS = 5000;
const PEEK_LIMIT = 4096;
/** The longest feed event kept while it waits for its end; a longer one is not looked at. How often a held feed is sent a comment, so a proxy in front keeps it open. */
const FEED_EVENT_LIMIT = 256 * 1024;
const HELD_BEAT_MS = 20_000;

/**
 * How long a request that has had no answer yet keeps its service from being stopped as idle. A run of the workspace may be silent for as long as its limit (30 minutes at most) and is still
 * work in progress; a request that hangs longer than this is not. The service is stopped for idleness only when nothing was said for the idle period and nothing is waiting for an answer.
 */
export const MAX_AWAITED_MS = 2 * 60 * 60_000;

/**
 * @typedef {{ name: string, port: number, backendPort: number, containers: string[], services?: string[], wakeEveryMs?: number, passive?: { path: string, inUse?: string }[] }} Target
 *   `containers` are started in order and stopped in reverse; the last is the service that listens on `backendPort`.
 * @param {{
 *   targets: Target[],
 *   docker: Pick<ReturnType<typeof import("./docker-client.mjs").createDockerClient>, "inspect" | "start" | "stop">,
 *   idleMs: number,
 *   inUseRules?: Record<string, (event: any) => boolean>,
 *   statusPort?: number,
 *   host?: string,
 *   tickMs?: number,
 *   startTimeoutMs?: number,
 *   dependencyGraceMs?: number,
 *   pollMs?: number,
 *   listenAttempts?: number,
 *   listenRetryMs?: number,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options
 */
export function createActivator({ targets, docker, idleMs, inUseRules = {}, statusPort, host = "127.0.0.1", tickMs = 30_000, startTimeoutMs = 60_000, dependencyGraceMs = 5000, pollMs = 150, listenAttempts = 60, listenRetryMs = 1000, now = Date.now, log = () => {} }) {
  const states = new Map(targets.map((t) => [t.name, { phase: "stopped", since: now(), reason: null, lastActivity: now(), lastWake: now(), conns: new Map(), feeds: new Set(), held: new Map(), busy: null }]));
  for (const t of targets) for (const rule of t.passive ?? []) if (rule.inUse !== undefined && typeof inUseRules[rule.inUse] !== "function") throw new Error(`${t.name}: the passive path ${rule.path} names the rule ${JSON.stringify(rule.inUse)}, which is not one this activator has`);
  const listeners = new Map();
  let statusServer = null;
  let timer = null;

  const touch = (s) => {
    s.lastActivity = now();
  };
  /** The held feeds of a target are ended: their clients open them again and are joined to the service that runs now. */
  const endHeld = (s) => {
    for (const [client, beat] of s.held) {
      clearInterval(beat);
      client.end();
    }
    s.held.clear();
  };
  const exitedWith = (info) => `exit code ${info.exitCode}${info.error ? `: ${info.error}` : ""}`;

  /** Whether `port` of this machine's loopback takes a connection. */
  const accepts = (port) =>
    new Promise((resolve) => {
      const probe = connect({ host: BACKEND_HOST, port });
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });

  /**
   * Waits until a container is running. The one that serves the client (`serving`) must also be healthy where its image says how to tell, as long as it takes. A container it needs (the workspace's way
   * out) is waited for only for `dependencyGraceMs` while its health is still starting: its healthcheck interval is not what a first request should wait for. One that is unhealthy, or stops
   * again, is the failure, with its exit code.
   */
  async function ready(name, { serving }) {
    const started = Date.now();
    const deadline = started + startTimeoutMs;
    for (;;) {
      const info = await docker.inspect(name);
      if (info === null) throw new Error(`the container ${name} does not exist`);
      if (info.running && !info.restarting) {
        if (info.health === null || info.health === "healthy") return;
        if (!serving && info.health === "starting" && Date.now() - started >= dependencyGraceMs) return;
      }
      if (!info.running && !info.restarting) throw new Error(`${name} stopped right after it was started (${exitedWith(info)})`);
      if (info.health === "unhealthy") throw new Error(`${name} is unhealthy`);
      if (Date.now() >= deadline) throw new Error(`${name} was not ready after ${Math.round(startTimeoutMs / 1000)} s`);
      await sleep(pollMs);
    }
  }

  /** Waits until the service takes connections on its backend port; a service that stops meanwhile is the failure. */
  async function listening(t) {
    const main = t.containers.at(-1);
    const deadline = Date.now() + startTimeoutMs;
    for (;;) {
      if (await accepts(t.backendPort)) return;
      const info = await docker.inspect(main);
      if (info === null) throw new Error(`the container ${main} does not exist`);
      if (!info.running && !info.restarting) throw new Error(`${main} stopped right after it was started (${exitedWith(info)})`);
      if (Date.now() >= deadline) throw new Error(`${main} did not listen on port ${t.backendPort} after ${Math.round(startTimeoutMs / 1000)} s`);
      await sleep(pollMs);
    }
  }

  /**
   * Starts every container of the target, in order, and then waits for each: what a container needs is running by the time a request reaches it, since the service only asks for it when a call
   * is made, so none is held up behind another's start. The service itself must be healthy and listening before a client is joined to it.
   */
  async function bringUp(t) {
    for (const name of t.containers) {
      const info = await docker.inspect(name);
      if (info === null) throw new Error(`the container ${name} does not exist`);
      if (!info.running) await docker.start(name);
    }
    for (const name of t.containers) await ready(name, { serving: name === t.containers.at(-1) });
    await listening(t);
  }

  /** Starts the target's containers if they are not up; one start is shared by every connection that waits for it, and its failure is theirs. */
  function ensureUp(t) {
    const s = states.get(t.name);
    // A stop in progress first: until it is over the service is still `running` by its phase, and a request that finds it so would be joined to a process that is going away.
    if (s.busy?.kind === "stop") return s.busy.promise.then(() => ensureUp(t));
    if (s.phase === "running") return Promise.resolve();
    if (s.busy?.kind === "start") return s.busy.promise;
    const promise = (async () => {
      s.phase = "starting";
      s.since = now();
      try {
        await bringUp(t);
        s.phase = "running";
        s.reason = null;
        s.since = now();
        s.lastActivity = now();
        s.lastWake = now();
        endHeld(s);
        log(`${t.name}: started`);
      } catch (err) {
        s.phase = "failed";
        s.reason = err.message;
        s.since = now();
        log(`${t.name}: could not start: ${err.message}`);
        throw err;
      } finally {
        s.busy = null;
      }
    })();
    s.busy = { kind: "start", promise };
    return promise;
  }

  /** The connection to the service; one that is refused while the target is believed up means it was stopped behind our back, so it is started once more. */
  const dial = (port) =>
    new Promise((resolve, reject) => {
      const upstream = connect({ host: BACKEND_HOST, port });
      upstream.once("connect", () => resolve(upstream));
      upstream.once("error", reject);
    });
  async function backendFor(t, s) {
    await ensureUp(t);
    try {
      return await dial(t.backendPort);
    } catch (err) {
      if (err.code !== "ECONNREFUSED" || s.phase !== "running") throw err;
      s.phase = "stopped";
      await ensureUp(t);
      return dial(t.backendPort);
    }
  }

  /** What a client that arrives while the service cannot start is told: every service here speaks HTTP, so it is an HTTP answer and not a reset. */
  function refuse(client, t, err) {
    const text = `${t.name} did not start: ${err.message}\n`;
    client.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`);
  }

  /**
   * The request line of a client that has sent nothing we have read yet, `""` when it sends none within `PEEK_MS`, closes, or sends a line longer than `PEEK_LIMIT`. What was read is put back
   * for whoever joins the client to a service, so nothing a service receives changes.
   */
  const peekRequestLine = (client) =>
    new Promise((resolve) => {
      let buffered = Buffer.alloc(0);
      const finish = (line) => {
        clearTimeout(timer);
        client.off("data", onData);
        client.off("close", onClose);
        if (!client.destroyed && !client.readableEnded) {
          client.pause();
          if (buffered.length > 0) client.unshift(buffered);
        }
        resolve(line);
      };
      const onData = (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf("\r\n");
        if (end !== -1) finish(buffered.subarray(0, end).toString("latin1"));
        else if (buffered.length >= PEEK_LIMIT) finish("");
      };
      const onClose = () => finish("");
      const timer = setTimeout(() => finish(""), PEEK_MS);
      client.on("data", onData);
      client.once("close", onClose);
      client.resume();
    });

  /** The passive rule a request line falls under (`GET <path>[?query] HTTP/1.x`), or `undefined`. */
  const passiveRule = (t, line) => {
    const asked = /^GET (\S+) HTTP\/1\.[01]$/.exec(line);
    if (!asked) return undefined;
    const path = asked[1].split("?")[0];
    return (t.passive ?? []).find((rule) => rule.path === path);
  };

  /**
   * The body of an HTTP response as it passes, whichever way it is framed: the feed's events are read from it, and the bytes themselves are never changed. A response is read up to its head,
   * then, when the head says `transfer-encoding: chunked` (what Node does for a stream with no length), chunk by chunk; otherwise the bytes are the body.
   * @param {(body: Buffer) => void} onBody
   * @returns {(bytes: Buffer) => void}
   */
  function bodyReader(onBody) {
    let head = Buffer.alloc(0);
    let chunked = null;
    let size = -1; // -1: reading a size line; otherwise the bytes of the chunk still to come (then its CRLF)
    let line = "";
    let skip = 0;
    const feed = (bytes) => {
      for (let i = 0; i < bytes.length; ) {
        if (skip > 0) {
          const n = Math.min(skip, bytes.length - i);
          skip -= n;
          i += n;
        } else if (size === -1) {
          const nl = bytes.indexOf(0x0a, i);
          line += bytes.subarray(i, nl === -1 ? bytes.length : nl).toString("latin1");
          i = nl === -1 ? bytes.length : nl + 1;
          if (nl !== -1) {
            const hex = line.trim().split(";")[0];
            line = "";
            if (hex === "") continue; // the CRLF that ends the previous chunk
            size = Number.parseInt(hex, 16);
            if (!Number.isFinite(size)) size = -2; // not chunked after all: nothing more is read
            else if (size === 0) skip = Number.POSITIVE_INFINITY; // the last chunk: the trailer is not a body
          }
        } else if (size === -2) {
          return;
        } else {
          const n = Math.min(size, bytes.length - i);
          onBody(bytes.subarray(i, i + n));
          size -= n;
          i += n;
          if (size === 0) size = -1;
        }
      }
    };
    return (bytes) => {
      if (chunked !== null) return chunked ? feed(bytes) : onBody(bytes);
      head = Buffer.concat([head, bytes]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) {
        if (head.length > PEEK_LIMIT * 4) chunked = false;
        return;
      }
      chunked = /\r\ntransfer-encoding:\s*chunked/i.test(head.subarray(0, end).toString("latin1"));
      const rest = head.subarray(end + 4);
      head = Buffer.alloc(0);
      if (rest.length > 0) (chunked ? feed : onBody)(rest);
    };
  }

  /** The feed's own events, as they pass: one that `inUse` says is use of the service is activity. */
  function watchFeed(s, inUse) {
    let pending = "";
    return bodyReader((body) => {
      pending += body.toString("utf8");
      let end;
      while ((end = pending.indexOf("\n\n")) !== -1) {
        const block = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const data = block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
        if (data === "") continue;
        try {
          if (inUse(JSON.parse(data))) touch(s);
        } catch {
          // an event that is not JSON says nothing of use
        }
      }
      if (pending.length > FEED_EVENT_LIMIT) pending = "";
    });
  }

  /** A passive request while the service is not running (or is going away): answered with an empty event stream, kept open, ended when the service starts. */
  function hold(s, client) {
    client.on("data", () => {});
    client.resume();
    const beat = setInterval(() => {
      if (!client.destroyed) client.write(": waiting for the service\n\n");
    }, HELD_BEAT_MS);
    beat.unref?.();
    s.held.set(client, beat);
    client.once("close", () => {
      clearInterval(beat);
      s.held.delete(client);
    });
    client.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-store, no-transform\r\nx-accel-buffering: no\r\nconnection: close\r\n\r\n: the service is stopped; this opens again when it starts\n\n");
  }

  async function handleFeed(t, s, client, rule) {
    let upstream = null;
    if (s.phase === "running" && !s.busy) upstream = await dial(t.backendPort).catch(() => null);
    if (client.destroyed) {
      upstream?.destroy();
      return;
    }
    if (upstream === null || s.phase !== "running" || s.busy) {
      upstream?.destroy();
      hold(s, client);
      return;
    }
    s.feeds.add(client);
    client.once("close", () => s.feeds.delete(client));
    const watch = rule.inUse === undefined ? null : watchFeed(s, inUseRules[rule.inUse]);
    client.pipe(upstream);
    upstream.pipe(client);
    if (watch) upstream.on("data", watch);
    upstream.on("error", () => client.destroy());
    upstream.once("close", () => client.destroy());
    client.once("close", () => upstream.destroy());
  }

  async function handle(t, client) {
    const s = states.get(t.name);
    client.on("error", () => client.destroy());
    if (t.passive?.length) {
      const rule = passiveRule(t, await peekRequestLine(client));
      if (rule) return handleFeed(t, s, client, rule);
    }
    // `awaitingSince`: when the client's last bytes went unanswered; null once the service has said something back.
    const meta = { awaitingSince: null };
    s.conns.set(client, meta);
    touch(s);
    client.once("close", () => {
      s.conns.delete(client);
      touch(s);
    });
    let upstream;
    try {
      upstream = await backendFor(t, s);
    } catch (err) {
      if (!client.destroyed) refuse(client, t, err);
      return;
    }
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("data", () => {
      touch(s);
      meta.awaitingSince ??= now();
    });
    upstream.on("data", () => {
      touch(s);
      meta.awaitingSince = null;
    });
    upstream.on("error", () => client.destroy());
    upstream.once("close", () => client.destroy());
    client.once("close", () => upstream.destroy());
  }

  /** Stops an idle target: its idle connections first, then its containers in reverse order. A stop that fails leaves it running and tries again after another idle period. */
  function retire(t, s) {
    const promise = (async () => {
      log(`${t.name}: no request for ${Math.round((now() - s.lastActivity) / 1000)} s, stopping`);
      for (const conn of [...s.conns.keys(), ...s.feeds]) conn.destroy();
      try {
        for (const name of [...t.containers].reverse()) await docker.stop(name);
        s.phase = "stopped";
        s.reason = null;
        s.since = now();
      } catch (err) {
        s.lastActivity = now();
        log(`${t.name}: could not stop: ${err.message}`);
      } finally {
        s.busy = null;
      }
    })();
    s.busy = { kind: "stop", promise };
    return promise;
  }

  /** Whether a request is still waiting for its answer (and has not waited longer than `MAX_AWAITED_MS`): the service is at work, however quiet its connection is. */
  const working = (s) => [...s.conns.values()].some((meta) => meta.awaitingSince !== null && now() - meta.awaitingSince < MAX_AWAITED_MS);

  /** One look at a target: stop it when idle; learn that it stopped behind our back; notice that something else started it. */
  async function review(t, s) {
    const info = await docker.inspect(t.containers.at(-1));
    if (s.phase === "running") {
      if (info?.running) {
        if (idleMs > 0 && now() - s.lastActivity >= idleMs && !working(s)) await retire(t, s);
        return;
      }
      // It is not running and we did not stop it: a crash that exhausted the restart policy, or someone's `docker stop`. Only a non-zero exit is a failure to report.
      s.since = now();
      if (info === null) {
        s.phase = "failed";
        s.reason = `the container ${t.containers.at(-1)} does not exist`;
      } else if (info.restarting || info.exitCode === 0 || info.exitCode === 143) {
        s.phase = "stopped";
        s.reason = null;
      } else {
        s.phase = "failed";
        s.reason = `${t.containers.at(-1)} exited (${exitedWith(info)})`;
      }
      return;
    }
    if (info?.running) {
      s.phase = "running";
      s.reason = null;
      s.since = now();
      s.lastActivity = now();
      s.lastWake = now();
      endHeld(s);
      log(`${t.name}: found running, idle clock started`);
      return;
    }
    if (t.wakeEveryMs && now() - s.lastWake >= t.wakeEveryMs) {
      s.lastWake = now();
      ensureUp(t).catch(() => {});
    }
  }

  async function tick() {
    for (const t of targets) {
      const s = states.get(t.name);
      if (s.busy) continue;
      try {
        await review(t, s);
      } catch (err) {
        log(`${t.name}: ${err.message}`);
      }
    }
  }

  function status() {
    return {
      version: 1,
      idleMinutes: idleMs / 60_000,
      targets: targets.map((t) => {
        const s = states.get(t.name);
        return { name: t.name, services: t.services ?? t.containers.map((c) => c.replace(/^vera-/, "")), phase: s.phase, since: new Date(s.since).toISOString(), reason: s.reason, connections: s.conns.size, feeds: s.feeds.size + s.held.size, lastActivity: new Date(s.lastActivity).toISOString() };
      }),
    };
  }

  function listenOn(server, port) {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  }
  /** An update starts the activator beside the old service that still holds the address; it waits for it to go instead of failing. */
  async function listenRetrying(server, port, what) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await listenOn(server, port);
      } catch (err) {
        if (err.code !== "EADDRINUSE" || attempt >= listenAttempts) throw err;
        if (attempt === 1) log(`${what}: ${host}:${port} is in use, waiting for it`);
        await sleep(listenRetryMs);
      }
    }
  }

  async function start() {
    for (const t of targets) {
      const server = createServer({ pauseOnConnect: true }, (client) => void handle(t, client));
      await listenRetrying(server, t.port, t.name);
      listeners.set(t.name, server);
      log(`${t.name}: holding ${host}:${server.address().port}, service on ${BACKEND_HOST}:${t.backendPort}`);
    }
    if (statusPort !== undefined) {
      statusServer = createHttpServer((req, res) => {
        if (req.method !== "GET" || req.url !== "/status") {
          res.writeHead(404).end();
          return;
        }
        const body = JSON.stringify(status());
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
      });
      await listenRetrying(statusServer, statusPort, "status");
    }
    await tick();
    timer = setInterval(() => void tick(), tickMs);
  }

  async function close() {
    clearInterval(timer);
    for (const s of states.values()) for (const conn of [...s.conns.keys(), ...s.feeds, ...s.held.keys()]) conn.destroy();
    await Promise.all([...listeners.values(), statusServer].filter(Boolean).map((server) => new Promise((resolve) => server.close(resolve))));
  }

  return {
    start,
    close,
    tick,
    status,
    /** The port the target's address is held on (the one asked for, or the one the kernel gave for 0). */
    portOf: (name) => listeners.get(name).address().port,
    statusPortOf: () => statusServer.address().port,
  };
}
