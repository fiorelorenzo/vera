// The way out of a sandbox run: one proxy per person, each on a Unix socket of its own (docs/servers/workspace.md, "Network").
//
// A run's container has no network interface (`NetworkMode: none`, `sandbox-shape.mjs`). When the installation runs this service the guard lets one more bind through, read-only: the directory
// `<root>/u-<id>` that holds THIS person's socket, and the image's entry pipes 127.0.0.1:3128 inside the container to it. So a run's only way out is a file it was given, and the file is its
// own person's: another person's socket is in a directory no run of this one is ever given.
//
// What the proxy behind a socket is (the browser sidecar's, `deploy/browser-container/egress-proxy.mjs`, in public mode, with the agents' key injection on top, `src/agents/egress-proxy.mjs`):
//   - the name is resolved HERE, by the proxy, once for each connection (a run has no DNS of its own), every answer must be public, outside this host's own networks and outside the addresses of
//     the installation's own name, and the proxy connects to the address it checked;
//   - the installation's own services are refused by name before anything resolves (a single-label name, `localhost`, the internal and local suffixes, the installation's own domain and its
//     aliases) and by address after (the loopback, private, link-local and CGNAT ranges, the host's own interfaces, what the own domain resolves to);
//   - a key the person's sandbox is granted with `inject` (`secrets:`, `secret-schema.mjs`) is added to the requests to its hosts by the proxy, which ends TLS for those hosts alone with an authority of
//     its own that the run trusts for them and nothing else (`egress-ca.mjs`), from a lease it asks the secrets broker for on each request. The value is never in the run: not in its environment,
//     its files or its answer (`broker-channel.mjs`);
//   - each person has a log (`<logs>/<person>.log`, 1 MiB, then the older half is dropped into `.1`) of every connection let through and every refusal, which no run can read, a request
//     limit per minute and a limit of connections open at once.
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { createServer, isIP } from "node:net";
import { join } from "node:path";
import { ownNetworks, publicOutsideOf } from "../../../deploy/browser-container/egress-proxy.mjs";
import { createRunCa } from "../../shared/egress-ca.mjs";
import { createKeeper } from "../../shared/egress-leases.mjs";
import { createInjectingProxy } from "../../shared/egress-proxy.mjs";
import { SANDBOX_EGRESS_SOCKET, SANDBOX_PERSON, sandboxEgressDirName } from "../workspace/sandbox-shape.mjs";
import { CHANNEL_BASE, brokerChannel } from "./broker-channel.mjs";

const PERSON_ID = new RegExp(`^${SANDBOX_PERSON}$`);
export const LIMITS = Object.freeze({ requestsPerMinute: 600, openConnections: 64, logBytes: 1024 * 1024 });
/** A person's keys and hosts are asked of the broker at most this often, and the authority is made again after this long (it is valid for a day). */
const BINDINGS_MS = 30_000;
const CA_MAX_AGE_MS = 6 * 60 * 60 * 1000;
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
 * @param {{
 *   dir: string,
 *   logDir: string,
 *   broker?: Pick<ReturnType<typeof import("../../secrets/broker-client.mjs").createBrokerClient>, "grants" | "issue" | "use"> | null,
 *   ownNames?: string[],
 *   resolve?: (host: string) => Promise<string[]>,
 *   isPublic?: (address: string) => boolean,
 *   upstreamTls?: { ca?: string | string[], rejectUnauthorized?: boolean },
 *   limits?: Partial<typeof LIMITS>,
 *   modes?: { dir: number, socket: number },
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options `dir` is the directory of the sockets (`VERA_SANDBOX_SOCKETS`). `broker` is how the person's keys are asked for; none, and no key is added to anything. `resolve`, `isPublic` and
 * `upstreamTls` are the seams of a test with no public address; the service passes none. `isPublic` stands for the public ranges and the host's own networks only: an address the installation's own
 * name answers with is refused whatever it says. `modes` are those of a person's directory and socket: only the service's user, which is the container's too (uid 1000), may open them; a test that
 * runs as another user opens them up, which a real container's single directory and socket never need.
 */
export function createSandboxEgress({ dir, logDir, broker = null, ownNames = [], resolve, isPublic, upstreamTls, limits = {}, modes = { dir: 0o700, socket: 0o600 }, now = Date.now, log = () => {} }) {
  const caps = { ...LIMITS, ...limits };
  const own = createOwnGuard({ names: ownNames, ...(resolve ? { resolve } : {}), now });
  const judge = (address) => (isPublic ?? own.isPublicRange)(address) && !own.ownsAddress(address);
  /** @type {Map<string, Promise<any>>} */
  const people = new Map();
  let closing = false;

  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const ownReady = own.refresh();
  const ownTimer = setInterval(() => own.refresh().catch(() => {}), OWN_REFRESH_MS);
  ownTimer.unref();

  /** The proxy of a person, as it is now: its keys, its authority, its leases. Made again when the person's keys change and every few hours. */
  function build(person, bindings, keeper) {
    const ca = bindings.length > 0 ? createRunCa([...new Set(bindings.map((b) => b.host))]) : null;
    // One count for the person, not for this proxy: a proxy made again (their keys changed) does not start the minute over.
    const refuse = (host) => {
      const by = own.reasonFor(host);
      if (by) return by;
      if (now() - person.window.startedAt >= 60_000) person.window = { startedAt: now(), count: 0 };
      person.window.count += 1;
      return person.window.count > caps.requestsPerMinute ? `rate limit: ${caps.requestsPerMinute} requests a minute` : null;
    };
    const proxy = createInjectingProxy({
      token: null,
      bindings,
      keeper: keeper ?? { ensure: async () => {}, value: async () => { throw new Error("no keeper"); } },
      ca,
      refuse,
      logAllow: true,
      isPublic: judge,
      ...(resolve ? { resolve } : {}),
      ...(upstreamTls ? { upstreamTls } : {}),
      log: person.log,
    });
    return { proxy, ca, bindings, keeper, key: JSON.stringify(bindings), builtAt: now() };
  }

  /** Asks the broker which keys this person's sandbox holds and for which hosts, and swaps the proxy when that changed. A broker that does not answer leaves the proxy as it was. */
  async function refresh(person, email) {
    if (person.current && person.email === email && now() - person.checkedAt < BINDINGS_MS) return;
    person.email = email;
    person.checkedAt = now();
    let keeper = null;
    let bindings = [];
    if (broker) {
      keeper = createKeeper({ base: CHANNEL_BASE, key: "", fetchFn: brokerChannel({ broker, caller: { kind: "job", job: jobOf(person.id), person: email, via: "egress" } }), ttlSec: 300, now, log: person.log });
      try {
        bindings = (await keeper.bindings()) ?? [];
      } catch (error) {
        person.log(`the broker could not be asked for this person's keys: ${error.message}`);
        if (person.current) return;
      }
    }
    const key = JSON.stringify(bindings);
    if (person.current && person.current.key === key && now() - person.current.builtAt < CA_MAX_AGE_MS) return;
    person.current = build(person, bindings, keeper);
    person.log(`proxy ready injects=${bindings.map((b) => `${b.secret}@${b.host}:${b.port}`).join(",") || "(nothing)"}`);
  }

  async function open(id, email) {
    const folder = join(dir, sandboxEgressDirName(id));
    mkdirSync(folder, { recursive: true, mode: modes.dir });
    chmodSync(folder, modes.dir);
    const socket = join(folder, SANDBOX_EGRESS_SOCKET);
    rmSync(socket, { force: true });
    const person = { id, email, folder, socket, current: null, checkedAt: 0, window: { startedAt: now(), count: 0 }, clients: new Set(), server: null, log: createLineLog(join(logDir, `${sandboxEgressDirName(id)}.log`), { now }) };
    await refresh(person, email);
    person.server = createServer((client) => {
      if (person.clients.size >= caps.openConnections) {
        person.log(`deny reason=too many connections open at once (${caps.openConnections})`);
        return void client.destroy();
      }
      person.clients.add(client);
      client.once("close", () => person.clients.delete(client));
      client.on("error", () => {});
      person.current.proxy.server.emit("connection", client);
    });
    await new Promise((done, fail) => {
      person.server.once("error", fail);
      person.server.listen(socket, done);
    });
    chmodSync(socket, modes.socket);
    log(`socket ready person=${id}`);
    return person;
  }

  return {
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

    /** The person's own proxy objects, for a test: what keys it holds and the log's path. */
    async inspect(userId) {
      const person = await people.get(userId);
      return person ? { socket: person.socket, bindings: person.current.bindings, ca: person.current.ca?.certPem ?? null, open: person.clients.size } : null;
    },

    /** Stops listening, ends every connection and removes the sockets. */
    async close() {
      closing = true;
      clearInterval(ownTimer);
      for (const made of people.values()) {
        const person = await made.catch(() => null);
        if (!person) continue;
        for (const client of person.clients) client.destroy();
        await new Promise((done) => person.server.close(() => done()));
        await person.current.proxy.close();
        rmSync(person.socket, { force: true });
      }
      people.clear();
    },
  };
}
