// The one door out of a client voice's browser container, and the one door in.
//
// The browser container sits on a docker `--internal` network: no route to anything but the
// containers on that network, so a raw socket (bash /dev/tcp, node net.connect, a DNS lookup)
// from inside it to any outside address fails at the kernel with ENETUNREACH, whatever the
// process ignores or sets. This sidecar is the only other thing on that network and the only
// thing with a route out, and it does two jobs:
//
//   outbound  an HTTP forward proxy (CONNECT for https, absolute-URI requests for http) that
//             lets a request through only when its host is on the voice's allowlist
//             (EGRESS_ALLOW, from tenant.yaml's containerBrowser.voices.<name>.egress), and only
//             to a public address: it resolves the name itself and connects to that address, so
//             a name that resolves to loopback, a private range or the cloud metadata address is
//             refused even when the name is listed, and a rebind between check and connect
//             cannot happen. With EGRESS_MODE=public (`egress: public` in the tenant file) the
//             allowlist is not asked: any host goes through, judged by the address it resolves
//             to alone, on every connection.
//   inbound   a TCP pipe from the loopback port docker publishes on this container to the
//             browser's front (FRONT_UPSTREAM), so the browser container itself publishes
//             nothing and stays on the internal network alone.
//
// Why not iptables/nftables in DOCKER-USER: that needs root on the host, and a rule set the
// product installs and nobody audits is state outside the repo. An `--internal` network is
// created by the same unprivileged `docker` call that creates the container, and it is
// enforced by the daemon for every container on it.
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createNetServer, connect, BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";

/** Addresses a proxied request may never reach, listed or not. */
const NON_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
]) NON_PUBLIC.addSubnet(net, prefix, "ipv4");
// Besides loopback, ULA, link-local and multicast: the forms that embed an IPv4 address (IPv4-compatible,
// NAT64 well-known and local-use, 6to4) and the documentation range. A name whose AAAA answer embeds a
// private IPv4 in one of these would reach it through a DNS64/NAT64 path if the network routed the prefix.
for (const [net, prefix] of [["::", 96], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) NON_PUBLIC.addSubnet(net, prefix, "ipv6");

/** @param {string} address */
export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 0) return false;
  // An IPv4-mapped IPv6 address is judged by the IPv4 address inside it.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return !NON_PUBLIC.check(mapped[1], "ipv4");
  return !NON_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The subnets this container is itself attached to (the default bridge it reaches out through, the internal network it shares with the browser), as a
 * block list. They sit inside the private ranges on a default daemon, but a daemon (or a compose network) set up with another range would put the
 * install's own networks in public-looking space, and the host and its sibling containers are exactly what a public-egress browser must never reach.
 *
 * @param {ReturnType<typeof networkInterfaces>} [interfaces]
 */
export function ownNetworks(interfaces = networkInterfaces()) {
  const list = new BlockList();
  for (const addrs of Object.values(interfaces)) {
    for (const { cidr, family } of addrs ?? []) {
      const m = cidr ? /^(.+)\/(\d+)$/.exec(cidr) : null;
      if (!m) continue;
      list.addSubnet(m[1], Number(m[2]), family === "IPv6" || family === 6 ? "ipv6" : "ipv4");
    }
  }
  return list;
}

/** `isPublicAddress` and not inside any of the subnets of `own` (an IPv4-mapped IPv6 address is judged by the IPv4 inside it). */
export function publicOutsideOf(own) {
  return (address) => {
    if (!isPublicAddress(address)) return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return !own.check(mapped[1], "ipv4");
    return !own.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
  };
}

/**
 * Parses allowlist entries: `host`, `*.suffix`, optionally `:port`. A bare host allows ports 80
 * and 443; a host with a port allows exactly that port. A wildcard matches any subdomain and
 * not the apex. Entries are validated by the tenant schema; this only refuses what could make a
 * match wider than written (an IP literal, a bare `*`).
 *
 * @param {string[]} entries
 */
export function parseAllowlist(entries) {
  return entries.map((entry) => {
    const m = /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+)(?::(\d{1,5}))?$/.exec(entry.toLowerCase());
    if (!m || isIP(m[2])) throw new Error(`egress: "${entry}" is not a hostname, *.hostname, optionally with :port`);
    return { wildcard: Boolean(m[1]), host: m[2], port: m[6] ? Number(m[6]) : null };
  });
}

/** @returns {boolean} */
export function isAllowed(rules, host, port) {
  const h = host.toLowerCase().replace(/\.$/, "");
  return rules.some((r) => {
    if (r.port === null ? port !== 80 && port !== 443 : r.port !== port) return false;
    return r.wildcard ? h.endsWith(`.${r.host}`) : h === r.host;
  });
}

/**
 * Whether a request's length can be read one way only. The parser already refuses two `Content-Length`, one beside `Transfer-Encoding` and a
 * folded header; a coding other than a plain `chunked` it accepts, and would not be sent on as it came.
 * @param {import("node:http").IncomingMessage} req
 */
export const plainlyFramed = (req) => {
  const coding = req.headers["transfer-encoding"];
  return coding === undefined || coding.trim().toLowerCase() === "chunked";
};

/** An answer's headers without what was about the upstream's connection: it is closed after one request, the caller's is not. */
export const answerHeaders = (headers) => {
  const rest = { ...headers };
  delete rest.connection;
  delete rest["keep-alive"];
  return rest;
};

/**
 * `mode` is `allowlist` (the default: only the hosts of `rules`) or `public` (any host, by the address it resolves to alone). `resolve` and `isPublic` are
 * seams for a test that has no public address to connect to; `isPublic` defaults to the public ranges minus this container's own networks.
 * `refuse`, when given, is asked first, for each request and each CONNECT, with the host (an address literal included) and the port: a string is the reason it is refused, `null` lets the
 * request go on to the checks above (a caller's own names that are never public, a rate limit). `logAllow` writes a line for each connection let through, which an allowlist sidecar has no use for
 * and a per-person service does.
 *
 * @param {{ rules?: ReturnType<typeof parseAllowlist>, mode?: "allowlist" | "public", resolve?: (host: string) => Promise<string[]>, isPublic?: (address: string) => boolean, refuse?: (host: string, port: number) => string | null | Promise<string | null>, logAllow?: boolean, log?: (l: string) => void, connectTimeoutMs?: number, idleMs?: number }} opts
 */
export function createEgressProxy({ rules = [], mode = "allowlist", resolve = async (h) => (await lookup(h, { all: true })).map((a) => a.address), isPublic = publicOutsideOf(ownNetworks()), refuse = null, logAllow = false, log = () => {}, connectTimeoutMs = 15_000, idleMs = 300_000, allowPeer = null }) {
  if (mode !== "allowlist" && mode !== "public") throw new Error(`egress: mode "${mode}" is neither allowlist nor public`);
  /** @returns {Promise<{ ok: true, address: string } | { ok: false, reason: string }>} */
  async function admit(rawHost, port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: "bad port" };
    // `[::1]` is how a URL and a CONNECT line spell an IPv6 literal.
    const host = /^\[.*\]$/.test(rawHost) ? rawHost.slice(1, -1) : rawHost;
    if (refuse) {
      const reason = await refuse(host, port);
      if (reason) return { ok: false, reason };
    }
    if (mode === "allowlist") {
      if (isIP(host)) return { ok: false, reason: "an address literal is never on the allowlist" };
      if (!isAllowed(rules, host, port)) return { ok: false, reason: "host not on this voice's allowlist" };
    }
    let addresses;
    try {
      addresses = await resolve(host);
    } catch {
      return { ok: false, reason: "name does not resolve" };
    }
    // Every answer must be public, not only the one used: a name that returns one public and one
    // private address is how a rebinding attempt looks.
    if (addresses.length === 0 || !addresses.every(isPublic)) return { ok: false, reason: "name resolves to a non-public address" };
    // Resolved once, checked, and connected to as the very address checked: nothing resolves again between the verdict and the socket. An IPv4 answer first,
    // since the bridge this container reaches out through has no IPv6 route on a default daemon.
    const address = addresses.find((a) => isIP(a) === 4) ?? addresses[0];
    if (logAllow) log(`allow host=${host} port=${port}`);
    return { ok: true, address };
  }

  const deny = (host, port, reason) => log(`deny host=${host} port=${port} reason=${reason}`);
  // One connection fails alone: a handler that throws (a header the runtime refuses, a path it will not send) ends that request or socket and is logged, never an unhandled rejection that
  // would end a process other connections, and in a per-person service other people, are using.
  const guarded = (handler, end) => (...args) => Promise.resolve().then(() => handler(...args)).catch((err) => {
    log(`error reason=${err?.code ?? err?.message ?? "unknown"}`);
    try {
      end(...args);
    } catch {
      // the socket is already gone
    }
  });
  const endRequest = (req, res) => (res.headersSent ? res.destroy() : res.writeHead(502, { "content-type": "text/plain" }).end("egress error\n"));

  const server = createHttpServer({ insecureHTTPParser: false }, guarded(async (req, res) => {
    // Proxy requests carry an absolute URI; anything else is somebody talking to the proxy as a web server.
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400).end("proxy requests only\n");
      return;
    }
    if (url.protocol !== "http:") return void res.writeHead(400).end("http absolute-URI requests only; https goes through CONNECT\n");
    const port = Number(url.port || 80);
    const verdict = await admit(url.hostname, port);
    if (!verdict.ok) {
      deny(url.hostname, port, verdict.reason);
      return void res.writeHead(403, { "content-type": "text/plain" }).end(`egress denied: ${verdict.reason}\n`);
    }
    if (!plainlyFramed(req)) return void res.writeHead(400, { "content-type": "text/plain" }).end("egress denied: the request's length is not plainly said\n");
    const headers = { ...req.headers };
    for (const h of ["proxy-connection", "proxy-authorization", "connection", "keep-alive", "te", "trailer", "upgrade"]) delete headers[h];
    // The allowlist judged `url.host`, so that is the Host the upstream gets. Forwarding the
    // caller's own Host would let a client name one allowlisted host and ask a shared edge (a CDN)
    // for another site behind the same address.
    headers.host = url.host;
    // A connection of its own for each request (`agent: false`): a pooled one carries the next caller's bytes after whatever this one left on it.
    const out = httpRequest({ host: verdict.address, port, method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false, agent: false, timeout: connectTimeoutMs }, (up) => {
      res.writeHead(up.statusCode ?? 502, answerHeaders(up.headers));
      up.pipe(res);
    });
    out.on("timeout", () => out.destroy(new Error("upstream timeout")));
    out.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end("upstream unreachable\n");
      else res.destroy();
    });
    req.pipe(out);
  }, endRequest));

  server.on("connect", guarded(async (req, socket, head) => {
    socket.on("error", () => {});
    const m = /^([^:\s]+|\[[^\]]+\]):(\d+)$/.exec(req.url ?? "");
    if (!m) return void socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    const host = m[1];
    const port = Number(m[2]);
    const verdict = await admit(host, port);
    if (!verdict.ok) {
      deny(host, port, verdict.reason);
      return void socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\negress denied: ${verdict.reason}\n`);
    }
    const upstream = connect({ host: verdict.address, port, timeout: connectTimeoutMs });
    upstream.once("connect", () => {
      upstream.setTimeout(idleMs);
      socket.setTimeout(idleMs);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("timeout", () => upstream.destroy());
    socket.on("timeout", () => socket.destroy());
    upstream.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  }, (req, socket) => socket.destroy()));

  if (!allowPeer) return { server, admit };
  // Who may use the proxy. It listens on the bridge too, where another container could otherwise spend this voice's allowlist, so a server of plain connections stands in front and hands over
  // those of an allowed peer. Pausing the socket under the HTTP server is not enough: that server reads past the pause, and answered a request sent before the peer was known.
  // `allowHalfOpen` and `noDelay` are what the HTTP server asks of its own sockets.
  const door = createNetServer({ pauseOnConnect: true, allowHalfOpen: true, noDelay: true }, (socket) => {
    socket.on("error", () => socket.destroy());
    Promise.resolve(allowPeer(socket.remoteAddress ?? "")).then(
      (ok) => {
        if (ok !== true) return socket.destroy();
        server.emit("connection", socket);
        socket.resume();
      },
      () => socket.destroy(),
    );
  });
  // The HTTP server times out a request that never ends only from when it listens.
  door.on("listening", () => server.emit("listening"));
  door.on("close", () => server.close());
  return { server: door, admit };
}

/** The inbound pipe: every connection to this server is piped to `host:port`. */
export function createForwarder({ host, port, log = () => {} }) {
  return createNetServer((client) => {
    const upstream = connect({ host, port });
    // The screen's stream passes through here: small messages that each wait for an answer must not wait for an acknowledgement (see screen.mjs).
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    client.on("error", () => upstream.destroy());
    upstream.on("error", (err) => {
      log(`forward ${host}:${port} failed: ${err.code ?? err.message}`);
      client.destroy();
    });
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
  // `EGRESS_MODE=public` is the tenant's `egress: public`; absent, the allowlist. Any other value is a hand-edited container: refused, not read as the allowlist.
  const mode = process.env.EGRESS_MODE ?? "allowlist";
  if (mode !== "allowlist" && mode !== "public") {
    console.error(`egress-proxy: EGRESS_MODE=${mode} is neither "allowlist" nor "public"`);
    process.exit(2);
  }
  const rules = parseAllowlist((process.env.EGRESS_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const [upHost, upPort] = (process.env.FRONT_UPSTREAM ?? "").split(":");
  if (!upHost || !upPort) {
    console.error("egress-proxy: FRONT_UPSTREAM=<host>:<port> is required");
    process.exit(2);
  }
  const proxyPort = Number(process.env.EGRESS_PROXY_PORT ?? 3128);
  const frontPort = Number(process.env.EGRESS_FRONT_PORT ?? 8931);
  // The proxy listens on every interface of this container, including the one on the bridge with a route out, so it answers only the browser container it serves:
  // the address FRONT_UPSTREAM's host resolves to on the internal network. Another container on the bridge could otherwise spend this voice's allowlist, or, with
  // `egress: public`, use a public path out that is the voice's.
  const browser = { at: 0, addresses: Promise.resolve([]) };
  const allowPeer = async (remote) => {
    if (Date.now() - browser.at > 5000) {
      browser.at = Date.now();
      browser.addresses = lookup(upHost, { all: true }).then((all) => all.map((a) => a.address), () => ((browser.at = 0), []));
    }
    const addresses = await browser.addresses;
    const ok = addresses.includes(String(remote).replace(/^::ffff:/, ""));
    if (!ok) log(`peer ${remote} refused: not the browser (${addresses.join(",") || "its address did not resolve"})`);
    return ok;
  };
  createEgressProxy({ rules, mode, log, allowPeer }).server.listen(proxyPort, "0.0.0.0", () => log(`proxy :${proxyPort} ${mode === "public" ? "allow=any public address" : `allow=${rules.map((r) => `${r.wildcard ? "*." : ""}${r.host}${r.port ? `:${r.port}` : ""}`).join(",") || "(nothing)"}`}`));
  createForwarder({ host: upHost, port: Number(upPort), log }).listen(frontPort, "0.0.0.0", () => log(`front pipe :${frontPort} -> ${upHost}:${upPort}`));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
}
