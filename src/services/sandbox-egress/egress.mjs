// The way out of a sandbox run: one proxy per person, each on a Unix socket of its own (docs/develop/servers/workspace.md, "Network").
//
// A run's container has no network interface (`NetworkMode: none`, `sandbox-shape.mjs`). When the installation runs this service the guard lets one more bind through, read-only: the directory
// `<root>/u-<id>` that holds THIS person's socket, and the image's entry pipes 127.0.0.1:3128 inside the container to it. So a run's only way out is a file it was given, and the file is its
// own person's: another person's socket is in a directory no run of this one is ever given.
//
// What the proxy behind a socket is (the browser sidecar's, `deploy/browser-container/egress-proxy.mjs`, in public mode, with the key injection of `src/shared/egress-proxy.mjs` on top):
//   - the name is resolved HERE, by the proxy, once for each connection (a run has no DNS of its own), every answer must be public, outside this host's own networks and outside the addresses of
//     the installation's own name, and the proxy connects to the address it checked;
//   - the installation's own services are refused by name before anything resolves (a single-label name, `localhost`, the internal and local suffixes, the installation's own domain and its
//     aliases) and by address after (the loopback, private, link-local and CGNAT ranges, the host's own interfaces, what the own domain resolves to);
//   - a key the person's sandbox is granted with `inject` (`secrets:`, `secret-schema.mjs`) is added to the requests to its hosts by the proxy, which ends TLS for those hosts alone with an authority of
//     its own that the run trusts for them and nothing else (`egress-ca.mjs`), from a lease it asks the secrets broker for on each request. The value is never in the run: not in its environment,
//     its files or its answer (`broker-channel.mjs`);
//   - only ports 80 and 443 are reachable (and a port a key names for its own host): the installation's address is not a way to knock on SSH or mail servers;
//   - each person has two logs no run can read: `<logs>/<person>.log` (4 MiB, then the older part goes to `.1`) of every connection let through, every key lent and cut, and
//     `<person>.deny.log` (1 MiB) of the refusals, which says each reason once a minute and then how many more there were, so that refused traffic cannot push what was let through out of the record.
//     Every request counts toward a limit a minute, refused or not, and so do the connections open at once.
//
// Beside the people's sockets there is one for each check of a project's code (`openRegistries`, closed with the run), which holds no key and is nobody's: it reaches the installation's
// package registries (`workspace.checks.registries`) over HTTPS and nothing else. It ends their TLS and carries only what is plainly one read: a GET or a HEAD with no body, no query and no
// upgrade, trailers or `Expect`, one for each connection, on a connection of its own to the registry, with a fixed `User-Agent` and a short list of the client's headers (never
// `Authorization` or a cookie). npm's audit, a POST that sends the dependency list, is refused unless `workspace.checks.npmAudit` says otherwise. So code on a check cannot publish or send
// anything, whatever token it brought; what it can still do is say a little by which public files it asks for. The socket remembers what it refused, so that a run that was short of
// something is given no verdict.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { createServer, isIP } from "node:net";
import { join } from "node:path";
import { ownNetworks, publicOutsideOf } from "../../../deploy/browser-container/egress-proxy.mjs";
import { createRunCa } from "../../shared/egress-ca.mjs";
import { createKeeper } from "../../shared/egress-leases.mjs";
import { createInjectingProxy } from "../../shared/egress-proxy.mjs";
import { SANDBOX_EGRESS_SOCKET, SANDBOX_LEASE_SOCKET, SANDBOX_PERSON, SANDBOX_REGISTRIES_NAME, SANDBOX_REGISTRIES_PREFIX, sandboxEgressDirName } from "../workspace/sandbox-shape.mjs";
import { CHANNEL_BASE, brokerChannel } from "./broker-channel.mjs";
import { serveLeaseRelay } from "./lease-relay.mjs";

const PERSON_ID = new RegExp(`^${SANDBOX_PERSON}$`);
export const LIMITS = Object.freeze({ requestsPerMinute: 600, openConnections: 64, logBytes: 4 * 1024 * 1024, denyLogBytes: 1024 * 1024 });
/** The registries' socket: an install asks for every package it names, and two checks may go at once. */
export const REGISTRY_LIMITS = Object.freeze({ requestsPerMinute: 20_000, openConnections: 128 });
/** The one thing sent to a registry that only asks: what npm and pnpm put about known vulnerabilities, with the names and versions of the dependencies. */
const AUDIT = /^\/-\/npm\/v1\/security\/(advisories\/bulk|audits|audits\/quick)$/;
const AUDIT_BYTES = 5 * 1024 * 1024;
/** What of a client's headers a registry is sent, and what more an audit needs to be read. Everything else is the client's to choose, and so a way to say something: it is left out. */
const CARRIED = ["accept", "accept-encoding", "range", "if-none-match", "if-modified-since"];
const AUDIT_CARRIED = ["content-type", "content-length", "content-encoding"];
const USER_AGENT = "vera-check";
/** How a refusal of something other than a read starts: it is not something a run was short of. */
const READS_ONLY = "a check only reads from a registry";
/** A registries' socket whose run never closed it (the workspace service went away) is closed at the next check, this long after it was made. */
const REGISTRY_SOCKET_MS = 20 * 60_000;
const REGISTRIES_SOCKET_NAME = new RegExp(`^${SANDBOX_REGISTRIES_NAME}$`);

/** Why a request to a registry is not carried: it is not plainly one read. Null when it is. */
function notARead(req, audit) {
  const { headers, method } = req;
  if (req.httpVersion !== "1.1") return "a check speaks HTTP/1.1 to a registry";
  if (!req.url.startsWith("/")) return "a check asks a registry for a path, never for another address";
  if (headers["transfer-encoding"] !== undefined || headers.trailer !== undefined || headers.upgrade !== undefined || headers.expect !== undefined || /\btrailers\b/i.test(headers.te ?? "") || /\bupgrade\b/i.test(headers.connection ?? "")) {
    return `${READS_ONLY}: no chunks, trailers, upgrade or Expect`;
  }
  if (method === "GET" || method === "HEAD") {
    if (headers["content-length"] !== undefined && headers["content-length"] !== "0") return `${READS_ONLY}: a ${method} has no body`;
    return req.url.includes("?") ? "a check sends a registry no query" : null;
  }
  if (audit && method === "POST" && AUDIT.test(req.url) && Number(headers["content-length"]) <= AUDIT_BYTES) return null;
  return `${READS_ONLY}: ${method} is refused`;
}

/** The headers a registry is sent for a request `notARead` let through. */
const carriedHeaders = (req) => ({
  ...Object.fromEntries((req.method === "POST" ? [...CARRIED, ...AUDIT_CARRIED] : CARRIED).filter((name) => req.headers[name] !== undefined).map((name) => [name, req.headers[name]])),
  "user-agent": USER_AGENT,
});
/** The ports a run may reach. A key may also name a port for its own host (`host:8443`). */
const PORTS = new Set([80, 443]);
/** A person's keys and hosts are asked of the broker at most this often. */
const BINDINGS_MS = 30_000;
/**
 * A person's authority is made again when a key names a host it does not permit, and after `CA_ROTATE_MS` otherwise; the older one keeps signing for the hosts it permits until `CA_VALID_MS` (it is
 * valid for a day), and `/ca.pem` hands out every one that is valid, so a run that started before a rotation goes on trusting what the proxy presents.
 */
const CA_ROTATE_MS = 6 * 60 * 60 * 1000;
const CA_VALID_MS = 23 * 60 * 60 * 1000;
const MAX_AUTHORITIES = 5;
const DENY_WINDOW_MS = 60_000;
const OWN_REFRESH_MS = 60_000;
/** Names that are never a public site: refused before any lookup. A name with no dot is one of the installation's own (a compose service, a container) or the machine's. */
const PRIVATE_SUFFIXES = ["localhost", "local", "internal", "lan", "home.arpa", "localdomain", "docker", "svc"];
const OWN_REASON = "the installation's own services are not reachable from a run";

const normalise = (host) => String(host).toLowerCase().replace(/\.$/, "");
/** The name a person's sandbox goes by at the broker (a job id, at most 64 characters): `sandbox-<id>`, or a digest of the id when that is too long. */
const jobOf = (id) => (`sandbox-${id}`.length <= 64 ? `sandbox-${id}` : `sandbox-${createHash("sha256").update(id).digest("hex").slice(0, 32)}`);

/**
 * What is the installation's own, to refuse by name and by address. `names` are its domain and aliases (every name under them too); `resolve` and `networks` are seams for a test.
 * @param {{ names?: string[], resolve?: (host: string) => Promise<string[]>, networks?: () => ReturnType<typeof ownNetworks>, now?: () => number }} options
 */
export function createOwnGuard({ names = [], resolve = async (h) => (await lookup(h, { all: true })).map((a) => a.address), networks = ownNetworks, now = Date.now } = {}) {
  const own = names.map(normalise).filter(Boolean);
  let addresses = new Set();
  let nets = { at: 0, list: networks() };
  const strip = (address) => String(address).replace(/^::ffff:/i, "").toLowerCase();

  async function refresh() {
    const found = new Set();
    for (const name of own) for (const address of await resolve(name).catch(() => [])) found.add(strip(address));
    addresses = found;
  }

  return {
    refresh,
    /** The reason a name is refused for being the installation's own, or null. An address literal is not judged here: it is judged by its address. */
    reasonFor(host) {
      const name = normalise(host);
      if (isIP(name) !== 0) return null;
      if (!name.includes(".")) return OWN_REASON;
      if (PRIVATE_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`))) return OWN_REASON;
      if (own.some((mine) => name === mine || name.endsWith(`.${mine}`))) return OWN_REASON;
      return null;
    },
    /** A public address that is not on one of the host's own networks. */
    isPublicRange(address) {
      if (now() - nets.at > OWN_REFRESH_MS / 2) nets = { at: now(), list: networks() };
      return publicOutsideOf(nets.list)(address);
    },
    /** Whether the installation's own name answers with this address (a public address that is still the installation's own). */
    ownsAddress: (address) => addresses.has(strip(address)),
  };
}

/** A log that appends lines to `file`, with a time, and keeps about the last two megabytes: past `maxBytes` the file becomes `<file>.1` and a new one starts. */
export function createLineLog(file, { maxBytes = LIMITS.logBytes, now = Date.now } = {}) {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    // none yet
  }
  return (line) => {
    const text = `${new Date(now()).toISOString()} ${String(line).replace(/[\r\n]+/g, " ").slice(0, 400)}\n`;
    try {
      if (size + text.length > maxBytes) {
        renameSync(file, `${file}.1`);
        size = 0;
      }
      appendFileSync(file, text, { mode: 0o600 });
      size += text.length;
    } catch {
      // a log that cannot be written never stops a request
    }
  };
}

/**
 * The refusals of a person, said once for each reason in each minute with the line that names the host, and then once with how many more there were: a run that asks for what is refused ten thousand
 * times writes two lines for it, not ten thousand. `write` is a line log; `flush()` writes the counts of windows that have ended (and `all` those still open, at the end).
 */
export function createDenyLog(write, { now = Date.now, windowMs = DENY_WINDOW_MS } = {}) {
  /** @type {Map<string, { since: number, more: number }>} */
  const windows = new Map();
  const reasonOf = (line) => /reason=(.*)$/.exec(line)?.[1] ?? "unknown";
  const close = (reason, state) => {
    if (state.more > 0) write(`refused ${state.more} more in the last minute reason=${reason}`);
    windows.delete(reason);
  };
  const log = (line) => {
    const reason = reasonOf(line);
    const state = windows.get(reason);
    if (state && now() - state.since < windowMs) {
      state.more += 1;
      return;
    }
    if (state) close(reason, state);
    windows.set(reason, { since: now(), more: 0 });
    write(line);
  };
  log.flush = ({ all = false } = {}) => {
    for (const [reason, state] of [...windows]) if (all || now() - state.since >= windowMs) close(reason, state);
  };
  return log;
}

/**
 * @param {{
 *   dir: string,
 *   logDir: string,
 *   registries?: string[],
 *   npmAudit?: boolean,
 *   broker?: Pick<ReturnType<typeof import("../../secrets/broker-client.mjs").createBrokerClient>, "grants" | "issue" | "use" | "asRelayedJob"> | null,
 *   ownNames?: string[],
 *   resolve?: (host: string) => Promise<string[]>,
 *   isPublic?: (address: string) => boolean,
 *   portAllowed?: (port: number) => boolean,
 *   upstreamTls?: { ca?: string | string[], rejectUnauthorized?: boolean },
 *   limits?: Partial<typeof LIMITS>,
 *   modes?: { dir: number, socket: number },
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options `dir` is the directory of the sockets (`VERA_SANDBOX_SOCKETS`). `broker` is how the person's keys are asked for; none, and no key is added to anything and no lease socket is made. `resolve`, `isPublic`, `portAllowed` and
 * `upstreamTls` (and `registryPort`, for a stand-in registry) are the seams of a test with no public address and a stand-in site on a port of its own; the service passes none. `isPublic` stands for the public ranges and the host's own networks only: an address the installation's own
 * name answers with is refused whatever it says. `modes` are those of a person's directory and socket: only the service's user, which is the container's too (uid 1000), may open them; a test that
 * runs as another user opens them up, which a real container's single directory and socket never need.
 */
export function createSandboxEgress({ dir, logDir, broker = null, ownNames = [], registries = [], npmAudit = false, registryPort = 443, resolve, isPublic, portAllowed = (port) => PORTS.has(port), upstreamTls, limits = {}, modes = { dir: 0o700, socket: 0o600 }, now = Date.now, log = () => {} }) {
  const caps = { ...LIMITS, ...limits };
  const registry = new Set(registries.map(normalise));
  const own = createOwnGuard({ names: ownNames, ...(resolve ? { resolve } : {}), now });
  const judge = (address) => (isPublic ?? own.isPublicRange)(address) && !own.ownsAddress(address);
  /** @type {Map<string, Promise<any>>} */
  const people = new Map();
  let closing = false;

  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const ownReady = own.refresh();
  const ownTimer = setInterval(() => own.refresh().catch(() => {}), OWN_REFRESH_MS);
  ownTimer.unref();

  /** The person's authorities that are still good, oldest first (the oldest signs: a run that started under it trusts it, and later runs trust every one that `/ca.pem` handed them). */
  const validAuthorities = (person) => person.cas.filter((g) => now() - g.builtAt < CA_VALID_MS);
  /** One authority as the proxy sees it, made of all of those: the certificates are the valid ones, and a host is signed by the oldest that permits it. */
  const authorityOf = (person) => ({
    get certPem() {
      return validAuthorities(person).map((g) => g.ca.certPem).join("");
    },
    get hosts() {
      return [...new Set(validAuthorities(person).flatMap((g) => g.ca.hosts))];
    },
    context(host) {
      const signer = validAuthorities(person).find((g) => g.ca.hosts.includes(host));
      if (!signer) throw new Error(`no authority of this person permits ${host}`);
      return signer.ca.context(host);
    },
  });
  /** Makes an authority when a key names a host none permits, or the newest is old; drops those that are no longer good. */
  function keepAuthorities(person, bindings) {
    person.cas = validAuthorities(person);
    const hosts = [...new Set(bindings.map((b) => b.host))];
    if (hosts.length === 0) return;
    const newest = person.cas.at(-1);
    const permitted = hosts.every((h) => person.cas.some((g) => g.ca.hosts.includes(h)));
    if (permitted && now() - newest.builtAt < CA_ROTATE_MS) return;
    // The certificates' own dates are the wall clock's, whatever `now` says: a client checks them against its own.
    person.cas.push({ ca: createRunCa(hosts), builtAt: now() });
    person.cas = person.cas.slice(-MAX_AUTHORITIES);
  }

  /** The proxy of a person, as it is now: its keys, its authority, its leases. Made again when the person's keys change; its authority and its leases outlive it. */
  function build(person, bindings) {
    // One count for the person, not for this proxy, and every request counts, refused or not: a proxy made again does not start the minute over, and what is refused cannot be asked for free.
    const refuse = (host, port) => {
      if (now() - person.window.startedAt >= 60_000) person.window = { startedAt: now(), count: 0 };
      person.window.count += 1;
      if (person.window.count > caps.requestsPerMinute) return `rate limit: ${caps.requestsPerMinute} requests a minute`;
      const by = own.reasonFor(host);
      if (by) return by;
      const named = person.current?.bindings ?? bindings;
      if (!portAllowed(port) && !named.some((b) => b.host === normalise(host) && b.port === port)) return `port ${port} is not one a run may reach (80 and 443)`;
      return null;
    };
    const proxy = createInjectingProxy({
      token: null,
      bindings,
      // The keeper is the person's current one, whichever proxy asks: a proxy made again keeps the leases, and a keeper replaced (a key that was cut) is the next request's.
      keeper: { ensure: (binding) => person.keeper.ensure(binding), value: (binding) => person.keeper.value(binding) },
      ca: bindings.length > 0 ? authorityOf(person) : null,
      refuse,
      logAllow: true,
      isPublic: judge,
      ...(resolve ? { resolve } : {}),
      ...(upstreamTls ? { upstreamTls } : {}),
      log: person.log,
    });
    return { proxy, bindings, key: JSON.stringify(bindings) };
  }

  /** Asks the broker which keys this person's sandbox holds and for which hosts, and swaps the proxy when that changed. A broker that does not answer leaves the proxy as it was. */
  async function refresh(person, email) {
    if (person.current && person.email === email && now() - person.checkedAt < BINDINGS_MS) return;
    person.email = email;
    person.checkedAt = now();
    let fresh = null;
    let bindings = [];
    if (broker) {
      fresh = createKeeper({ base: CHANNEL_BASE, key: "", fetchFn: brokerChannel({ broker, caller: { kind: "job", job: jobOf(person.id), person: email, via: "egress" } }), ttlSec: 300, now, log: person.log });
      try {
        bindings = (await fresh.bindings()) ?? [];
      } catch (error) {
        person.log(`the broker could not be asked for this person's keys: ${error.message}`);
        if (person.current) return;
      }
    }
    const key = JSON.stringify(bindings);
    const changed = !person.current || person.current.key !== key;
    // A key that was cut (a grant taken away, a standing approval not there yet) is asked about again at the next look, not for the rest of the proxy's life.
    if (fresh && (!person.keeper || changed || person.keeper.state().some((state) => state.cut))) person.keeper = fresh;
    person.keeper ??= { ensure: async () => {}, value: async () => { throw new Error("no keeper"); }, state: () => [] };
    keepAuthorities(person, bindings);
    if (!changed) return;
    person.current = build(person, bindings);
    person.log(`proxy ready injects=${bindings.map((b) => `${b.secret}@${b.host}:${b.port}`).join(",") || "(nothing)"}`);
  }

  /** The server of a socket, which hands each connection to the proxy of the moment, up to `most` at once. */
  const listener = (holder, most, proxy) =>
    createServer((client) => {
      if (holder.clients.size >= most) {
        holder.log(`deny reason=too many connections open at once (${most})`);
        return void client.destroy();
      }
      holder.clients.add(client);
      client.once("close", () => holder.clients.delete(client));
      client.on("error", () => {});
      proxy().server.emit("connection", client);
    });
  async function listen(server, socket) {
    await new Promise((done, fail) => {
      server.once("error", fail);
      server.listen(socket, done);
    });
    chmodSync(socket, modes.socket);
  }

  async function open(id, email) {
    const folder = join(dir, sandboxEgressDirName(id));
    mkdirSync(folder, { recursive: true, mode: modes.dir });
    chmodSync(folder, modes.dir);
    const socket = join(folder, SANDBOX_EGRESS_SOCKET);
    rmSync(socket, { force: true });
    const name = sandboxEgressDirName(id);
    const denied = createDenyLog(createLineLog(join(logDir, `${name}.deny.log`), { maxBytes: caps.denyLogBytes, now }), { now });
    const allowed = createLineLog(join(logDir, `${name}.log`), { maxBytes: caps.logBytes, now });
    // What was let through (and the keys lent and cut) and what was refused go to files of their own: refused traffic is the run's to make as much of as it likes, and must not push the other out.
    const written = (line) => (String(line).startsWith("deny ") ? denied(line) : allowed(line));
    written.flush = denied.flush;
    const person = { id, email, folder, socket, current: null, keeper: null, cas: [], checkedAt: 0, window: { startedAt: now(), count: 0 }, clients: new Set(), server: null, lease: null, log: written };
    await refresh(person, email);
    person.server = listener(person, caps.openConnections, () => person.current.proxy);
    await listen(person.server, socket);
    // Beside it, the socket a job holding a token leases a key through (`lease-relay.mjs`): the same directory is what a run is given, so it is the same person's.
    if (broker) person.lease = await serveLeaseRelay({ socket: join(folder, SANDBOX_LEASE_SOCKET), broker, person: () => person.email, mode: modes.socket });
    log(`socket ready person=${id}`);
    return person;
  }

  /** The sockets of the checks going now, by their directory's name, with the one authority they all hand out and the two logs they all write to. */
  const checking = new Map();
  const registryCa = { cas: [] };
  const registryLines = (() => {
    const denied = createDenyLog(createLineLog(join(logDir, "registries.deny.log"), { maxBytes: caps.denyLogBytes, now }), { now });
    const allowed = createLineLog(join(logDir, "registries.log"), { maxBytes: caps.logBytes, now });
    const written = (line) => (String(line).startsWith("deny ") ? denied(line) : allowed(line));
    written.flush = denied.flush;
    return written;
  })();
  // What a service that died left behind: no run holds it any more.
  for (const name of (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []).filter((entry) => entry.isDirectory() && REGISTRIES_SOCKET_NAME.test(entry.name)).map((entry) => entry.name)) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }

  async function makeRegistries(name) {
    const folder = join(dir, name);
    mkdirSync(folder, { recursive: true, mode: modes.dir });
    chmodSync(folder, modes.dir);
    const socket = join(folder, SANDBOX_EGRESS_SOCKET);
    /** The hosts the run was refused something it asked to read from, a few of them. */
    const refused = new Set();
    const noted = (line) => {
      const found = /^deny (?:host=(\S+) port=\d+ )?reason=(.*)$/.exec(String(line));
      if (found && !found[2].startsWith(READS_ONLY) && refused.size < 10) refused.add(found[1] ?? "the registries");
      registryLines(line);
    };
    const shared = { folder, socket, refused, at: now(), window: { startedAt: now(), count: 0 }, clients: new Set(), log: noted, server: null, proxy: null };
    shared.proxy = createInjectingProxy({
      token: null,
      bindings: [],
      keeper: null,
      ca: authorityOf(registryCa),
      refuse: (host, port) => {
        if (now() - shared.window.startedAt >= 60_000) shared.window = { startedAt: now(), count: 0 };
        shared.window.count += 1;
        if (shared.window.count > REGISTRY_LIMITS.requestsPerMinute) return `rate limit: ${REGISTRY_LIMITS.requestsPerMinute} requests a minute`;
        if (!registry.has(normalise(host))) return "a check reaches the installation's package registries and nothing else";
        return port === registryPort ? null : "a check reaches a registry over HTTPS alone";
      },
      inspect: {
        terminate: (host, port) => port === registryPort && registry.has(host),
        refuse: (req) => notARead(req, npmAudit),
        headers: carriedHeaders,
      },
      logAllow: true,
      isPublic: judge,
      ...(resolve ? { resolve } : {}),
      ...(upstreamTls ? { upstreamTls } : {}),
      log: noted,
    });
    shared.server = listener(shared, REGISTRY_LIMITS.openConnections, () => shared.proxy);
    await listen(shared.server, socket);
    return shared;
  }

  async function removeRegistries(name) {
    const made = checking.get(name);
    if (!made) return null;
    checking.delete(name);
    const shared = await made.catch(() => null);
    if (!shared) return null;
    for (const client of shared.clients) client.destroy();
    await new Promise((done) => shared.server.close(() => done()));
    await shared.proxy.close();
    rmSync(shared.folder, { recursive: true, force: true });
    return shared;
  }

  /** The counts of refusals whose minute has ended are written out, and a run that stopped asking still has its last minute said. */
  const flushing = setInterval(() => {
    for (const made of people.values()) made.then((person) => person.log.flush(), () => {});
    registryLines.flush();
  }, DENY_WINDOW_MS);
  flushing.unref();

  return {
    /**
     * A socket of one check's own that reads the registries, with an authority that is good now. Resolves `{ ok: true, name }`, the directory
     * it is in, or `{ ok: false, error }`: the check then goes without a network. `closeRegistries(name)` ends it.
     */
    async openRegistries() {
      if (closing) return { ok: false, error: "the egress service is stopping" };
      if (registry.size === 0) return { ok: false, error: "this installation allows a check no registry" };
      try {
        await ownReady;
        for (const [stale, made] of [...checking]) if (now() - (await made.catch(() => null))?.at > REGISTRY_SOCKET_MS) await removeRegistries(stale);
        keepAuthorities(registryCa, [...registry].map((host) => ({ host })));
        const name = `${SANDBOX_REGISTRIES_PREFIX}${randomBytes(6).toString("hex")}`;
        const made = makeRegistries(name);
        checking.set(name, made);
        made.catch(() => {
          checking.delete(name);
          rmSync(join(dir, name), { recursive: true, force: true });
        });
        await made;
        return { ok: true, name };
      } catch (error) {
        log(`the socket of the registries could not be made: ${error.message}`);
        return { ok: false, error: `the socket could not be made: ${error.code ?? error.message}` };
      }
    },
    /**
     * Removes the socket of a check that ended, and answers the hosts it was refused a read from. A name this process does not hold (it was
     * started again during the run) is `{ ok: false }`: what that run was refused is not known, and it may have had no network at all.
     */
    async closeRegistries(name) {
      const shared = await removeRegistries(name);
      if (!shared) return { ok: false, error: "no socket of that name" };
      return { ok: true, refused: [...shared.refused] };
    },
    /**
     * Makes sure the person has a socket and a proxy that knows their keys now. Resolves `{ ok: true }`, or `{ ok: false, error }` (a person's id that could not name a directory, a socket
     * that could not be made): the caller then runs without a network.
     * @param {{ userId: string, email: string }} who
     */
    async ensure({ userId, email }) {
      if (closing) return { ok: false, error: "the egress service is stopping" };
      if (typeof userId !== "string" || !PERSON_ID.test(userId)) return { ok: false, error: "not a person id" };
      if (typeof email !== "string" || !email.includes("@")) return { ok: false, error: "no email for this person" };
      try {
        await ownReady;
        if (!people.has(userId)) {
          const made = open(userId, email);
          people.set(userId, made);
          made.catch(() => people.delete(userId));
        }
        const person = await people.get(userId);
        await refresh(person, email);
        return { ok: true };
      } catch (error) {
        log(`the socket of person ${userId} could not be made: ${error.message}`);
        return { ok: false, error: `the socket could not be made: ${error.code ?? error.message}` };
      }
    },

    /**
     * Forgets a person who is being erased: their socket and lease socket are closed, their directory and their logs removed. Resolves the number of log
     * files removed (0 when there was nothing).
     */
    async forget(userId) {
      if (typeof userId !== "string" || !PERSON_ID.test(userId)) throw new Error("not a person id");
      const made = people.get(userId);
      people.delete(userId);
      const person = await made?.catch(() => null);
      if (person) {
        for (const client of person.clients) client.destroy();
        await new Promise((done) => person.server.close(() => done()));
        await person.current.proxy.close();
        if (person.lease) {
          person.lease.closeAllConnections();
          await new Promise((done) => person.lease.close(() => done()));
        }
      }
      const name = sandboxEgressDirName(userId);
      rmSync(join(dir, name), { recursive: true, force: true });
      const theirs = readdirSync(logDir).filter((file) => file === `${name}.log` || file.startsWith(`${name}.log.`) || file === `${name}.deny.log` || file.startsWith(`${name}.deny.log.`));
      for (const file of theirs) rmSync(join(logDir, file), { force: true });
      return theirs.length;
    },

    /** What the person's runs reached, as the logs hold it, for their export (`../workspace/export.mjs`): `[{ name, text }]`. */
    async logs(userId) {
      if (typeof userId !== "string" || !PERSON_ID.test(userId)) throw new Error("not a person id");
      const made = await people.get(userId)?.catch(() => null);
      made?.log.flush({ all: true });
      const name = sandboxEgressDirName(userId);
      const theirs = readdirSync(logDir).filter((file) => file === `${name}.log` || file.startsWith(`${name}.log.`) || file === `${name}.deny.log` || file.startsWith(`${name}.deny.log.`));
      // Held whole on the way out: past this the newest are given and the others named.
      let left = 16 * 1024 * 1024;
      return theirs.sort().map((file) => {
        const size = statSync(join(logDir, file)).size;
        left -= size;
        return { name: file.slice(name.length + 1), text: left >= 0 ? readFileSync(join(logDir, file), "utf8") : `(left out: ${size} bytes, past what an export holds of these logs)\n` };
      });
    },

    /** The person's own proxy objects, for a test: what keys it holds and the log's path. */
    async inspect(userId) {
      const person = await people.get(userId);
      return person ? { socket: person.socket, bindings: person.current.bindings, ca: validAuthorities(person).map((g) => g.ca.certPem).join("") || null, authorities: validAuthorities(person).length, open: person.clients.size } : null;
    },

    /** Stops listening, ends every connection and removes the sockets. */
    async close() {
      closing = true;
      clearInterval(ownTimer);
      clearInterval(flushing);
      for (const name of [...checking.keys()]) await removeRegistries(name);
      registryLines.flush({ all: true });
      for (const made of people.values()) {
        const person = await made.catch(() => null);
        if (!person) continue;
        person.log.flush({ all: true });
        for (const client of person.clients) client.destroy();
        await new Promise((done) => person.server.close(() => done()));
        await person.current.proxy.close();
        rmSync(person.socket, { force: true });
        if (person.lease) {
          person.lease.closeAllConnections();
          await new Promise((done) => person.lease.close(() => done()));
          rmSync(join(person.folder, SANDBOX_LEASE_SOCKET), { force: true });
        }
      }
      people.clear();
    },
  };
}
