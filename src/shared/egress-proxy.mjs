// The egress proxy of one run, the run's only way out, and the place a leased key is put on a request.
//
// The agent's container is on an `--internal` network with this proxy (`egress-sidecar.mjs`, one container per run, started by the run's supervisor): no route to anything else, so a raw socket fails at the
// kernel and the proxy variables are not a setting the agent could ignore. What it does with a request depends on the host:
//
//   a host that one of the run's injected keys names (`inject` of `secrets:`, `secret-schema.mjs`), on the port the key names
//             CONNECT is answered only while the key is lent to the run (`keeper.ensure`): no lease to be had, or one that was cut, is a 403 or 503 and the connection never opens. When it is, the proxy
//             ends the run's TLS itself with a certificate of the run's own authority (`egress-ca.mjs`: permitted for these hosts and no others, its key in this process only), reads each request, takes
//             the key's value from its lease FOR THAT REQUEST (`keeper.value`: the broker judges the grant and writes one `lease.use` row, the key's name, the host and the lease, never the value), removes
//             any header of the same name the run wrote, adds `header: <prefix><value>`, and sends it to the host over TLS that it verifies itself, to the address it resolved and checked. The Host it sends
//             is the one CONNECT named, never the request's own, so a key cannot be attached to another site's request over a connection to this one.
//   any other host
//             a blind CONNECT tunnel, or a plain-http request, to a PUBLIC address (the browser sidecar's rules, `deploy/browser-container/egress-proxy.mjs`): the name is resolved here, every answer must be
//             public and outside this container's own networks, and the proxy connects to the address it checked. Nothing is added; nothing is read.
//
// A client proves it is this run's with the token it was given in its proxy address (`Proxy-Authorization: Basic`), since other runs' containers share the internal network. With `token: null` the proxy asks
// for none: the sandbox egress service (`src/services/sandbox-egress`) gives each person a socket of their own and the socket is what proves who is asking. `GET /ca.pem` needs no token: it is
// a public certificate. The key's value is in this process's memory for the length of one request and in no variable, file or log; a log line names the host and the key, never what it holds.
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { TLSSocket } from "node:tls";
import { timingSafeEqual } from "node:crypto";
import { answerHeaders, createEgressProxy, plainlyFramed } from "../../deploy/browser-container/egress-proxy.mjs";
import { Denied } from "./egress-leases.mjs";

// `expect` too: the body is piped as it arrives, and an `Expect: 100-continue` would make the upstream wait for a handshake this proxy has already had with the run.
const HOP_BY_HOP = ["proxy-connection", "proxy-authorization", "connection", "keep-alive", "te", "trailer", "upgrade", "transfer-encoding", "expect"];

/** The `Proxy-Authorization` header a client sends for this token, as the run's proxy address makes it. */
export const proxyAuthorization = (token) => `Basic ${Buffer.from(`run:${token}`).toString("base64")}`;

/**
 * @param {{
 *   token: string | null,
 *   bindings: { secret: string, host: string, port: number, header: string, prefix: string }[],
 *   keeper: Pick<ReturnType<typeof import("./egress-leases.mjs").createKeeper>, "ensure" | "value">,
 *   ca: { certPem: string, context: (host: string) => import("node:tls").SecureContext } | null,
 *   resolve?: (host: string) => Promise<string[]>,
 *   isPublic?: (address: string) => boolean,
 *   refuse?: (host: string, port: number) => string | null | Promise<string | null>,
 *   inspect?: { terminate: (host: string, port: number) => boolean, refuse: (req: import("node:http").IncomingMessage) => string | null, headers: (req: import("node:http").IncomingMessage) => Record<string, string> } | null,
 *   logAllow?: boolean,
 *   upstreamTls?: { ca?: string | string[], rejectUnauthorized?: boolean },
 *   log?: (line: string) => void,
 *   connectTimeoutMs?: number,
 *   idleMs?: number,
 * }} options `resolve`, `isPublic` and `upstreamTls` are the seams of a test that has no public address and no public certificate; the sidecar passes none. `refuse` and `logAllow` are the proxy's
 * own (`createEgressProxy`): they are asked and written for what a terminated host asks as well as for what is only tunnelled.
 *
 * With `inspect` the proxy is closed to everything else: nothing is tunnelled blind and no plain-http request is carried. The hosts `terminate` names (each one `ca` permits) have their TLS
 * ended, and of each connection ONE request is carried: `refuse` answers why it is not, `headers` what of it is sent, and it goes on a connection of its own, never a pooled one. A POST's body
 * is carried (`refuse` must hold it to a `Content-Length`); no other method has one.
 */
export function createInjectingProxy({ token, bindings, keeper, ca, resolve, isPublic, refuse: refuseHost, inspect = null, logAllow, upstreamTls = {}, log = () => {}, connectTimeoutMs = 15_000, idleMs = 300_000 }) {
  const wanted = token === null ? null : Buffer.from(proxyAuthorization(token));
  const authorized = (header) => {
    if (wanted === null) return true;
    const given = Buffer.from(String(header ?? ""));
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  };
  const base = createEgressProxy({ mode: "public", log, connectTimeoutMs, idleMs, ...(resolve ? { resolve } : {}), ...(isPublic ? { isPublic } : {}), ...(refuseHost ? { refuse: refuseHost } : {}), ...(logAllow ? { logAllow } : {}) });
  const { server, admit } = base;
  const bindingsOf = (host, port) => bindings.filter((b) => b.host === host.toLowerCase().replace(/\.$/, "") && b.port === port);
  const hostKey = (rawHost) => (/^\[.*\]$/.test(rawHost) ? rawHost.slice(1, -1) : rawHost);

  // The proxy of the browser sidecar answers every other host; its handlers are kept and called for what is not an injected host.
  const [passRequest] = server.listeners("request");
  const [passConnect] = server.listeners("connect");
  server.removeAllListeners("request");
  server.removeAllListeners("connect");

  /** One connection fails alone: a handler that throws ends that request or socket and is logged, and never ends the process other people's connections are on. */
  const guarded = (handler, end) => (...args) => Promise.resolve().then(() => handler(...args)).catch((err) => {
    log(`error reason=${err?.code ?? err?.message ?? "unknown"}`);
    try {
      end(...args);
    } catch {
      // the socket is already gone
    }
  });
  const refuse = (res, status, text, extra = {}) => res.writeHead(status, { "content-type": "text/plain", ...extra }).end(`egress denied: ${text}\n`);
  const needAuth = (res) => refuse(res, 407, "this proxy answers the run it was made for", { "proxy-authenticate": 'Basic realm="vera-run-egress"' });

  server.on("request", (req, res) => {
    if (req.method === "GET" && req.url === "/ca.pem") {
      if (!ca) return void res.writeHead(404, { "content-type": "text/plain" }).end("this run has no injected key, so no authority\n");
      return void res.writeHead(200, { "content-type": "application/x-pem-file", "cache-control": "no-store" }).end(ca.certPem);
    }
    if (!authorized(req.headers["proxy-authorization"])) return needAuth(res);
    if (inspect) {
      const named = /^https?:\/\/([^/?#:]+|\[[^\]]*\])(?::(\d+))?/i.exec(req.url ?? "");
      const why = "a registry is reached over HTTPS alone, never by a plain request";
      log(`deny host=${named?.[1].toLowerCase() ?? "-"} port=${named?.[2] ?? 80} reason=${why}`);
      req.resume();
      return void refuse(res, 403, why, { connection: "close" });
    }
    passRequest(req, res);
  });

  server.on("connect", guarded(async (req, socket, head) => {
    if (!authorized(req.headers["proxy-authorization"])) {
      socket.on("error", () => {});
      return void socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nproxy-authenticate: Basic realm="vera-run-egress"\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
    }
    const m = /^([^:\s]+|\[[^\]]+\]):(\d+)$/.exec(req.url ?? "");
    // One spelling of the name for every comparison and for the certificate: `api.example.com.` is the same host to the resolver, to `bindingsOf` and to a client, and must be to `ca.context`.
    const host = m ? hostKey(m[1]).toLowerCase().replace(/\.$/, "") : "";
    const port = m ? Number(m[2]) : 0;
    const found = host ? bindingsOf(host, port) : [];
    if (found.length === 0 && !inspect?.terminate(host, port)) {
      if (!inspect) return void passConnect(req, socket, head);
      socket.on("error", () => {});
      const reason = (await admit(host, port)).reason ?? "not a host this proxy carries";
      log(`deny host=${host || "-"} port=${port} reason=${reason}`);
      return void socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\negress denied: ${reason}\n`);
    }
    socket.on("error", () => {});
    try {
      if (!ca) throw new Denied(502, "this run has no authority to end TLS with");
      for (const binding of found) await keeper.ensure(binding);
    } catch (err) {
      const denied = err instanceof Denied ? err : new Denied(502, "the key could not be checked now");
      log(`deny host=${host} port=${port} reason=${denied.message}`);
      return void socket.end(`HTTP/1.1 ${denied.status} ${denied.status === 403 ? "Forbidden" : denied.status === 503 ? "Service Unavailable" : "Bad Gateway"}\r\ncontent-type: text/plain\r\n${denied.retryAfter ? `retry-after: ${denied.retryAfter}\r\n` : ""}connection: close\r\n\r\negress denied: ${denied.message}\n`);
    }
    let secureContext;
    try {
      secureContext = ca.context(host);
    } catch (err) {
      log(`deny host=${host} port=${port} reason=no certificate can be made for this name`);
      return void socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\negress denied: no certificate can be made for this name\n");
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) socket.unshift(head);
    const tls = new TLSSocket(socket, { isServer: true, secureContext });
    tls.on("error", () => {});
    tls.setTimeout(idleMs, () => tls.destroy());
    terminated.set(tls, { host, port, bindings: found });
    open.add(tls);
    tls.once("close", () => open.delete(tls));
    inner.emit("connection", tls);
  }, (req, socket) => socket.destroy()));

  /** What each decrypted connection is for: the host CONNECT named and the keys that go on its requests. */
  const terminated = new WeakMap();
  const open = new Set();
  /** The one request of a connection to an inspected host, rebuilt from what `inspect` lets through. */
  async function carry(req, res, target) {
    // A request sent behind the first is not carried: the connection closes with the first one's answer.
    if (target.asked) return;
    target.asked = true;
    res.shouldKeepAlive = false;
    const { host, port } = target;
    const deny = (status, why) => {
      log(`deny host=${host} port=${port} reason=${why}`);
      req.resume();
      refuse(res, status, why, { connection: "close" });
    };
    const why = inspect.refuse(req);
    if (why) return void deny(403, why);
    const verdict = await admit(host, port);
    if (!verdict.ok) return void deny(403, verdict.reason);
    const headers = { ...inspect.headers(req), host: port === 443 ? host : `${host}:${port}` };
    // `agent: false`: a connection of this request's own, so that nothing left on it is ever read as the answer to somebody else's.
    const out = httpsRequest({ host: verdict.address, port, servername: host, method: req.method, path: req.url, headers, setHost: false, agent: false, timeout: connectTimeoutMs, ...upstreamTls }, (up) => {
      const answer = { ...up.headers };
      for (const name of HOP_BY_HOP) delete answer[name];
      res.writeHead(up.statusCode ?? 502, answer);
      up.on("error", () => res.destroy());
      up.pipe(res);
    });
    out.on("timeout", () => out.destroy(new Error("upstream timeout")));
    out.on("error", () => {
      // The run gave up on the request: nothing was refused it.
      if (res.destroyed) return;
      if (!res.headersSent) deny(502, "upstream unreachable");
      else res.destroy();
    });
    res.on("close", () => out.destroy());
    if (req.method === "POST") return void req.pipe(out);
    req.resume();
    out.end();
  }
  // The strict parser, whatever the process was started with: a header folded over lines, two lengths or a length beside chunks end the connection.
  const inner = createHttpServer({ insecureHTTPParser: false }, guarded(async (req, res) => {
    const target = terminated.get(req.socket);
    if (!target) return void refuse(res, 400, "no host");
    if (inspect) return void (await carry(req, res, target));
    const { host, port, bindings: toAdd } = target;
    if (!plainlyFramed(req)) return void refuse(res, 400, "the request's length is not plainly said");
    const headers = { ...req.headers };
    for (const name of HOP_BY_HOP) delete headers[name];
    // The body goes on framed as the run framed it: without this a GET's chunks would be written raw, and read upstream as the next request.
    if (req.headers["transfer-encoding"] !== undefined) headers["transfer-encoding"] = "chunked";
    // What the run wrote under a name the proxy sets is not sent: the key is the proxy's, never a second one beside it.
    for (const binding of toAdd) delete headers[binding.header.toLowerCase()];
    try {
      for (const binding of toAdd) {
        headers[binding.header.toLowerCase()] = `${binding.prefix}${await keeper.value(binding)}`;
        log(`inject host=${host} secret=${binding.secret} header=${binding.header}`);
      }
    } catch (err) {
      const denied = err instanceof Denied ? err : new Denied(502, "the key could not be read now");
      log(`deny host=${host} port=${port} reason=${denied.message}`);
      refuse(res, denied.status, denied.message, denied.retryAfter ? { "retry-after": String(denied.retryAfter) } : {});
      if (denied.cut) req.socket.destroy();
      return;
    }
    const verdict = await admit(host, port);
    if (!verdict.ok) {
      log(`deny host=${host} port=${port} reason=${verdict.reason}`);
      return void refuse(res, 403, verdict.reason);
    }
    // The upstream is asked for the host CONNECT named, whatever the request's own Host said.
    headers.host = port === 443 ? host : `${host}:${port}`;
    const path = String(req.url ?? "/").startsWith("/") ? req.url : "/";
    // A connection of its own for each request (`agent: false`): every person's proxy is in this process, and a pooled connection would put one
    // person's request, with their key on it, after whatever another's left there.
    const out = httpsRequest({ host: verdict.address, port, servername: host, method: req.method, path, headers, setHost: false, agent: false, timeout: connectTimeoutMs, ...upstreamTls }, (up) => {
      res.writeHead(up.statusCode ?? 502, answerHeaders(up.headers));
      up.pipe(res);
    });
    out.on("timeout", () => out.destroy(new Error("upstream timeout")));
    out.on("error", () => {
      if (!res.headersSent) refuse(res, 502, "upstream unreachable");
      else res.destroy();
    });
    req.pipe(out);
  }, (req, res) => (res.headersSent ? res.destroy() : refuse(res, 502, "the request could not be carried"))));
  // A connection upgrade is not carried: a key goes on a request, and a socket the run upgrades is no longer a request.
  inner.on("upgrade", (req, socket) => socket.destroy());
  inner.on("clientError", (err, socket) => socket.destroy());

  /** Ends the proxy: stops listening and ends every connection it has, the terminated ones included. */
  const close = () =>
    new Promise((done) => {
      for (const tls of open) tls.destroy();
      server.closeAllConnections?.();
      server.close(() => done());
    });
  return { server, admit, inner, close };
}
