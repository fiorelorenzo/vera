// The browser profiles of an installation (`profiles.mjs` says what each method answers): a client voice's Chrome and chrome-devtools-mcp, in a hardened container of its
// own, started on demand and reset on request. Each profile has a container of its own that nothing else shares.
//
// Two kinds of profile, one lifecycle. A voice's is named by the tenant file (its port and the hosts it
// may reach). One made from Settings (`create`) is a volume: its profile volume carries three
// labels (made here, its port, its one-line purpose) and that is the whole record, so the broker, the
// Settings service and the operator's CLI, each a process of its own, see the same profiles without a
// file between them. A made profile takes its port from the range `containerBrowser.created` names and
// reaches the hosts that block lists (none by default), and is started, stopped and reset exactly as a
// voice's is.
//
// A few methods are exported beside the ones `profiles.mjs` lists: the broker's own idle-sweep policy (`stop`, `isPinned`) and an operator's lever (`reset`, `token`, `has`), not something a
// caller of the profile methods is handed.
//
// `handoff` and `handoffEnd` open and shut the screen of the container's display (`deploy/browser-container/screen.mjs`):
// the browser runs headed on an Xtigervnc, and the front serves its VNC stream as a WebSocket only while a handoff is open. The
// result's URL names the published loopback port, which is all the escalation service keeps of it (`screen-route.mjs` bridges the
// head to it); nothing here mints a link or publishes a port. `screenDriver` is beside them for the full-screen fit
// (`src/services/escalation/screen-fit.mjs`), which resizes the display and the window through the same door.
import { PROFILE_NAME, ProfileBusyError, ProfileExistsError, ProfileNameError, ProfileNotRemovableError } from "./profiles.mjs";
import { injectCookiesVia } from "./cookie-inject.mjs";
import { closePagesVia } from "./page-close.mjs";
import { readSessionVia } from "./session-read.mjs";
import { namesFor, isIdent, createdOf, isHeaded, MAX_DNS_LABEL } from "./config.mjs";
import { cookieProblem } from "./cookies.mjs";
import { buildProxyRunArgs, buildRunArgs, createDocker, CREATED_LABEL, DockerError, labelsFor, OWNER_LABEL, PORT_LABEL, PROFILE_LABEL, PROXY_PORT, PURPOSE_LABEL, SPEC_LABEL, specOf, TENANT_LABEL } from "./docker.mjs";
import { deriveToken, tokenDigest } from "./token.mjs";

const SCREEN_MS = 10_000;
const START_TIMEOUT_MS = 45_000;
// How long what the daemon says about the made profiles is trusted: the broker asks for the profile list on every browser call.
const MADE_CACHE_MS = 3_000;
const CDP_DOOR_MS = 30_000;
const MAX_PURPOSE = 300;

const cdpUrlOf = (port) => `http://127.0.0.1:${port}`;

/**
 * @param {object} deps
 * @param {string} deps.tenantId
 * @param {ReturnType<typeof import("./config.mjs").ContainerBrowserSchema.parse>} deps.config
 * @param {() => string} deps.masterSecret - read lazily, on `up`/`token`, so a tenant that has
 *   not provisioned the file yet can still be loaded and listed.
 * @param {ReturnType<typeof createDocker>} [deps.docker]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @param {number} [deps.startTimeoutMs]
 * @param {() => number} [deps.now]
 * @param {() => Promise<Array<{ name: string, port: number, purpose?: string }>>} [deps.madeViaBroker] - where the made profiles are asked for when the daemon cannot be:
 *   a process with no Docker access of its own (the services that hand a screen over) asks the browser broker, which reads the same labels through its guard.
 *   Never asked while the daemon answers.
 */
export function createBrowserProfiles({
  tenantId,
  config,
  masterSecret,
  docker = createDocker(),
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  startTimeoutMs = START_TIMEOUT_MS,
  now = Date.now,
  madeViaBroker = null,
}) {
  const profileNames = Object.keys(config.voices);
  const made = createdOf(config);
  /** @type {null | { at: number, byName: Map<string, { port: number, purpose: string }> }} */
  let madeCache = null;

  /** The made profiles as the labels on the daemon's volumes say. A volume only counts when it is exactly what `create` writes: this tenant's, named for the profile its label says, with a port that is a port, and never under a name a voice of the tenant file already has. */
  async function readVolumes() {
    const byName = new Map();
    const volumes = await docker.listVolumes({ [OWNER_LABEL]: "true", [TENANT_LABEL]: tenantId, [CREATED_LABEL]: "true" });
    // One `docker volume inspect` per volume, side by side: each is a process of the CLI (about 150 ms on a loaded machine), and a person taking control waits for the sum.
    const labelled = await Promise.all(volumes.map(async (volume) => [volume, await docker.volumeLabels(volume)]));
    for (const [volume, labels] of labelled) {
      const profile = labels?.[PROFILE_LABEL];
      const port = Number(labels?.[PORT_LABEL]);
      if (!isIdent(profile) || config.voices[profile] || volume !== namesFor({ prefix: config.prefix, tenantId, profile }).profileVolume) continue;
      if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
      byName.set(profile, { port, purpose: labels[PURPOSE_LABEL] ?? "" });
    }
    return byName;
  }

  /** The same, as the broker reports it: what it says is held to the same shape, so a broker that answers nonsense adds no profile. */
  async function readBroker() {
    const byName = new Map();
    for (const entry of await madeViaBroker()) {
      const port = Number(entry?.port);
      if (!isIdent(entry?.name) || config.voices[entry.name] || !Number.isInteger(port) || port < 1024 || port > 65535) continue;
      byName.set(entry.name, { port, purpose: typeof entry.purpose === "string" ? entry.purpose : "" });
    }
    return byName;
  }

  /**
   * The profiles made from Settings, read from the labels on their volumes, or, from a process the daemon is out of reach of, from the browser broker that
   * reads them. When neither can be asked, the last answer stands (and with `fresh`, the failure is thrown, naming both), and before any answer there are
   * none: the voices a tenant file names must keep working with the daemon out of reach.
   */
  async function madeProfiles({ fresh = false } = {}) {
    if (!fresh && madeCache && now() - madeCache.at < MADE_CACHE_MS) return madeCache.byName;
    let byName;
    try {
      byName = await readVolumes();
    } catch (err) {
      let failure = err;
      if (madeViaBroker) {
        try {
          byName = await readBroker();
        } catch (brokerErr) {
          failure = new Error(`${err.message}; the browser broker could not be asked either (${brokerErr.message})`);
        }
      }
      if (!byName) {
        if (fresh) throw failure;
        return madeCache?.byName ?? new Map();
      }
    }
    madeCache = { at: now(), byName };
    return byName;
  }

  /** Where `name` answers and which hosts it may reach, for a voice of the tenant file or a profile made from Settings; throws for anything else. */
  async function instanceOf(name) {
    if (isIdent(name)) {
      if (config.voices[name]) return { port: config.voices[name].port, egress: config.voices[name].egress, made: false, purpose: "" };
      // A profile the broker has not heard of yet may have been made by another process a moment ago.
      const found = (await madeProfiles()).get(name) ?? (await madeProfiles({ fresh: true })).get(name);
      if (found) return { port: found.port, egress: made.egress, made: true, purpose: found.purpose };
    }
    throw new Error(`container browser: no profile "${name}" for tenant ${tenantId} (have: ${profileNames.join(", ")} and the profiles made from Settings)`);
  }

  const tokenFor = (profile) => deriveToken(masterSecret(), { tenantId, profile });

  async function isUp(port) {
    try {
      const res = await fetchImpl(`${cdpUrlOf(port)}/health`, { signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function owned(container) {
    const existing = await docker.inspectContainer(container);
    if (existing && existing.labels[OWNER_LABEL] !== "true") {
      throw new Error(`a container named ${container} exists and was not made by this product; it will not be adopted. Remove or rename it.`);
    }
    return existing;
  }

  /** Runs `args` as container `name` unless an identical one is there; replaces one made for another spec. @returns {Promise<{ replaced: boolean }>} */
  async function ensureContainer(name, args, spec, { token, afterRun } = {}) {
    // Two attempts, the second only for losing a race to a concurrent `up` (the broker and the
    // CLI can both start the same instance); a second loss means something else is removing
    // the container and retrying forever would hide that behind a hang.
    let replaced = false;
    for (let attempt = 2; attempt > 0; attempt--) {
      let existing = await owned(name);
      if (existing && existing.labels[SPEC_LABEL] !== spec) {
        await docker.remove(name);
        existing = null;
        replaced = true;
      }
      try {
        if (!existing) {
          await docker.run(args, { token });
          await afterRun?.();
        } else if (!existing.running) {
          await docker.start(name);
        }
      } catch (err) {
        if (attempt > 1 && err instanceof DockerError && /already in use|Conflict/i.test(err.stderr)) continue;
        throw err;
      }
      break;
    }
    return { replaced };
  }

  async function ensureNetwork(name, labels) {
    const existing = await docker.networkLabels(name);
    if (existing === null) return docker.createInternalNetwork(name, labels);
    if (existing[OWNER_LABEL] !== "true") throw new Error(`a network named ${name} exists and was not made by this product; it will not be used.`);
  }

  const withSpec = (args, spec) => {
    args.splice(args.indexOf("--label"), 0, "--label", `${SPEC_LABEL}=${spec}`);
    return args;
  };

  /** @type {import("./profiles.mjs").BrowserProfiles["list"]} */
  async function list() {
    const probe = async ({ name, port, purpose }) => ({ name, up: await isUp(port), cdpUrl: cdpUrlOf(port), ...(purpose ? { purpose } : {}) });
    // The tenant file's profiles are probed while the made ones are being read, not after.
    const voices = Promise.all(profileNames.map((name) => probe({ name, port: config.voices[name].port, purpose: "" })));
    const madeOnes = Promise.all([...(await madeProfiles())].map(([name, p]) => probe({ name, port: p.port, purpose: p.purpose })));
    return { profiles: [...(await voices), ...(await madeOnes)] };
  }

  /** @type {import("./profiles.mjs").BrowserProfiles["up"]} */
  async function up({ name }) {
    const { port, egress } = await instanceOf(name);
    const names = namesFor({ prefix: config.prefix, tenantId, profile: name });
    const token = tokenFor(name);
    const labels = labelsFor({ tenantId, profile: name });
    const imageId = await docker.imageId(config.image);

    // Ownership of everything first, so a foreign object under one of our names stops `up`
    // before any of the other two has been created or started.
    await owned(names.container);
    await owned(names.proxy);

    // Three things per instance, in this order: the internal network (no route out), the egress
    // sidecar (the one door out, and the published loopback port in), then the browser itself.
    await ensureNetwork(names.network, labels);

    const proxyArgs = buildProxyRunArgs({ names, labels, config, port, allow: egress });
    const proxySpec = specOf({ args: proxyArgs, imageId, credentialDigest: "" });
    const proxy = await ensureContainer(names.proxy, withSpec(proxyArgs, proxySpec), proxySpec, {
      // `docker run` joins one network; the sidecar is on the bridge first and on the browser's
      // internal network second.
      afterRun: () => docker.connectNetwork(names.network, names.proxy).catch(async (err) => {
        await docker.remove(names.proxy);
        throw err;
      }),
    });

    const runArgs = buildRunArgs({ names, labels, config, network: names.network, proxyServer: `http://${names.proxy}:${PROXY_PORT}`, headed: isHeaded(config, name) });
    const spec = specOf({ args: runArgs, imageId, credentialDigest: tokenDigest(token) });
    // A replaced sidecar may come back at another address on the internal network, and Chrome
    // keeps the address it resolved for its proxy, so the browser is recreated with it. The
    // volumes are not touched.
    if (proxy.replaced) await docker.remove(names.container);
    for (const volume of [names.profileVolume, names.workspaceVolume]) {
      if ((await docker.volumeLabels(volume)) === null) await docker.createVolume(volume, labels);
    }
    await ensureContainer(names.container, withSpec(runArgs, spec), spec, { token });

    const deadline = Date.now() + startTimeoutMs;
    while (Date.now() < deadline) {
      if (await isUp(port)) return { name, cdpUrl: cdpUrlOf(port) };
      for (const container of [names.container, names.proxy]) {
        const state = await docker.inspectContainer(container);
        if (!state?.running) {
          const tail = (await docker.logsTail(container, 15)).trim().split("\n").slice(-5).join(" | ");
          throw new Error(`browser container ${container} exited while starting: ${tail || "no output"}`);
        }
      }
      await sleep(300);
    }
    throw new Error(`browser container ${names.container} did not answer on 127.0.0.1:${port} within ${startTimeoutMs} ms`);
  }

  /** Broker-only: the idle sweep stops exactly the instance it started. */
  async function stop({ name }) {
    await instanceOf(name);
    const names = namesFor({ prefix: config.prefix, tenantId, profile: name });
    for (const container of [names.container, names.proxy]) {
      const existing = await owned(container);
      if (existing?.running) await docker.stop(container);
    }
  }

  const bearerOf = (name) => `Bearer ${tokenFor(name)}`;

  /** One call to a profile's front with its bearer: `{ status, body }`. Throws when the front cannot be reached. */
  async function door(name, port, path, payload, timeoutMs = SCREEN_MS) {
    const res = await fetchImpl(`${cdpUrlOf(port)}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: bearerOf(name) }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }

  const NO_SCREEN = "this profile's browser image has no screen: rebuild the image (docs/develop/servers/browser-container.md, \"Build and run\"), then start the profile again";

  /**
   * A person is in the profile when a handoff is open on its screen: the idle sweep must not stop the browser under them, and a
   * cookie import must not write into it. A browser that cannot be asked has nobody in it.
   * @returns {Promise<{ pinned: boolean, reason?: string }>}
   */
  async function isPinned({ name }) {
    try {
      const { port } = await instanceOf(name);
      const { status, body } = await door(name, port, "/screen", { action: "status" }, 2000);
      if (status === 200 && (body.open || body.clients > 0)) return { pinned: true, reason: `screen-open clients=${body.clients ?? 0}` };
    } catch {
      /* not running, or too old to have a screen */
    }
    return { pinned: false };
  }

  /**
   * Beside the profile methods: whether the screen an open handoff was given is still there. "stopped" when the browser does not answer,
   * "closed" when it answers with its screen shut (restarted since, or past the screen's own limit), "unknown" when the door cannot say.
   * @returns {Promise<"open"|"closed"|"stopped"|"unknown">}
   */
  async function screenState({ profile }) {
    const { port } = await instanceOf(profile);
    if (!(await isUp(port))) return "stopped";
    try {
      const { status, body } = await door(profile, port, "/screen", { action: "status" }, 2000);
      if (status !== 200) return "unknown";
      return body.open ? "open" : "closed";
    } catch {
      return "unknown";
    }
  }

  /** @type {import("./profiles.mjs").BrowserProfiles["handoff"]} */
  async function handoff({ profile, url }) {
    const { port } = await instanceOf(profile);
    // Starting a browser is the broker's, which holds the Docker socket's guard; the service that asks for a handoff holds none. A screen of a browser that is not running is nothing to hand over.
    if (!(await isUp(port))) throw new Error(`the browser of profile "${profile}" is not running, so there is no screen to hand over`);
    const { status } = await door(profile, port, "/screen", { action: "open", ...(url ? { url } : {}) });
    if (status === 404) throw new Error(NO_SCREEN);
    if (status !== 200) throw new Error(`the browser's screen door answered ${status}`);
    return { url: `http://127.0.0.1:${port}/websockify` };
  }

  /** @type {import("./profiles.mjs").BrowserProfiles["handoffEnd"]} */
  async function handoffEnd({ profile }) {
    const { port } = await instanceOf(profile);
    // A browser that is not running has no screen open: there is nothing to shut.
    if (!(await isUp(port))) return;
    const { status } = await door(profile, port, "/screen", { action: "close" });
    if (status !== 200 && status !== 404) throw new Error(`the browser's screen door answered ${status}`);
  }

  /**
   * Beside the profile methods: what the full-screen fit needs of `name`'s display, or null for a profile does not exist.
   * `xrandr(args)` is one of the six calls the fit makes, answered with its output; `openCdp()` is a session whose `send(method,
   * params)` carries the three window commands the front allows. A browser that is not running answers like a display that is
   * gone, which is how the fit tells a restore that has nothing left to put back.
   */
  async function screenDriver(name) {
    let port;
    try {
      ({ port } = await instanceOf(name));
    } catch {
      return null;
    }
    const gone = () => new Error("unable to open display: the browser is not running");
    const call = async (path, payload) => {
      try {
        return await door(name, port, path, payload);
      } catch {
        throw gone();
      }
    };
    return {
      xrandr: async (args) => {
        const { status, body } = await call("/screen", { action: "xrandr", args });
        if (status !== 200) throw new Error(body.error ?? `the browser's screen door answered ${status}`);
        return body.stdout ?? "";
      },
      openCdp: async () => ({
        send: async (method, params = {}) => {
          const { status, body } = await call("/cdp", { method, params });
          if (status !== 200) throw new Error(body.error ?? `the browser's window door answered ${status}`);
          if (body.error) throw new Error(body.error.message);
          return body.result ?? {};
        },
        close() {},
      }),
    };
  }

  /**
   * Beside the profile methods: the headers a client of `name`'s screen (`GET /websockify`) must send, which is the profile's own bearer: the front refuses the upgrade without
   * it, so a process that merely reaches the published port cannot take the screen while a handoff has it open. Null for a profile does not exist.
   */
  async function screenHeaders(name) {
    // The caller (the screen route) has an open handoff on this very profile, so it is known: a made profile this process has listed before is enough, however long ago. Asking again
    // (`instanceOf` reads the daemon through the broker once the 3 s cache is old) is a round trip the socket would wait for.
    if (!config.voices[name] && !madeCache?.byName.has(name)) {
      try {
        await instanceOf(name);
      } catch {
        return null;
      }
    }
    return { authorization: bearerOf(name) };
  }

  /**
   * Beside the profile methods: the `Authorization` header value for the front that answers on `port`, or null when no profile does. The front wants the profile's
   * bearer for the open pages (`/json/list`) as for everything else, so a service that reads them with a port in hand (the escalation service, the broker, the live
   * reader) asks here; a caller that finds the method absent sends nothing.
   */
  async function authorizationForPort(port) {
    const listed = [...profileNames.map((name) => [name, config.voices[name].port]), ...[...(await madeProfiles())].map(([name, p]) => [name, p.port])];
    const found = listed.find(([, p]) => p === Number(port));
    return found ? bearerOf(found[0]) : null;
  }

  /**
   * Operator lever, not one of the profile methods: remove the instance and delete its profile volume
   * (cookies, logins, history). The workspace volume (downloads, screenshots) is kept, the
   * same line OpenBot's `reset` draws. The next `up` makes a fresh profile.
   *
   * @returns {Promise<{ name: string, container: boolean, profileVolume: boolean }>}
   */
  async function reset({ name }) {
    const { made: wasMade } = await instanceOf(name);
    const names = namesFor({ prefix: config.prefix, tenantId, profile: name });
    const existing = await owned(names.container);
    const proxy = await owned(names.proxy);
    if (existing) await docker.remove(names.container);
    if (proxy) await docker.remove(names.proxy);
    // Stateless, so reset takes them with the container: the next `up` rebuilds all three from the tenant file.
    const networkLabels = await docker.networkLabels(names.network);
    if (networkLabels?.[OWNER_LABEL] === "true") await docker.removeNetwork(names.network);
    const volumeLabels = await docker.volumeLabels(names.profileVolume);
    if (volumeLabels !== null && volumeLabels[OWNER_LABEL] !== "true") {
      throw new Error(`volume ${names.profileVolume} exists and was not made by this product; it will not be deleted.`);
    }
    if (volumeLabels !== null) await docker.removeVolume(names.profileVolume);
    // A made profile IS its profile volume (its labels are the only record), so resetting one empties it and keeps it: a volume with the same labels takes its place.
    if (volumeLabels !== null && wasMade) await docker.createVolume(names.profileVolume, volumeLabels);
    madeCache = null;
    return { name, container: Boolean(existing), profileVolume: volumeLabels !== null };
  }

  /** The derived bearer for one profile (a voice of the tenant file or a made one). Used by `veractl browser token` to provision the mount; never logged. */
  async function token(name) {
    await instanceOf(name);
    return tokenFor(name);
  }

  /** Whether `name` is a profile of this tenant, a voice's or a made one: the CLI's check before it acts on a name. */
  async function has(name) {
    try {
      await instanceOf(name);
      return true;
    } catch (err) {
      if (/no profile/.test(err.message)) return false;
      throw err;
    }
  }

  /** The first free port of the range made profiles take: not a voice's, not another made profile's. */
  async function freePort() {
    const taken = new Set([...profileNames.map((n) => config.voices[n].port), ...[...(await madeProfiles({ fresh: true })).values()].map((p) => p.port)]);
    for (let port = made.portFrom; port <= made.portTo; port++) if (!taken.has(port)) return port;
    throw new Error(`container browser: every port from ${made.portFrom} to ${made.portTo} is taken by a browser; widen containerBrowser.created.portFrom/portTo`);
  }

  /**
   * An empty profile: its profile volume, labelled. Never started: it costs a volume until somebody imports into it or a voice is mounted on it. It reaches nothing
   * but the hosts `containerBrowser.created.egress` lists, and a voice
   * uses it through a mount whose `--browserUrl` is the port this answers with (docs/develop/servers/browser-container.md, "Profiles made from Settings").
   * @type {import("./profiles.mjs").BrowserProfiles["create"]}
   */
  async function create({ name, purpose }) {
    if (typeof name !== "string" || !PROFILE_NAME.test(name)) throw new ProfileNameError();
    // `--` is the separator of every docker name below and the sidecar's name is a DNS label: a name the product's own names cannot be built from is not a name.
    if (!isIdent(name)) throw new ProfileNameError("a profile name has no double dash on this installation");
    const names = namesFor({ prefix: config.prefix, tenantId, profile: name });
    if (names.proxy.length > MAX_DNS_LABEL) throw new ProfileNameError(`a profile name this long does not fit in a container name here (at most ${MAX_DNS_LABEL - (names.proxy.length - name.length)} characters)`);
    if (config.voices[name] || (await madeProfiles({ fresh: true })).has(name) || (await docker.volumeLabels(names.profileVolume)) !== null) throw new ProfileExistsError();

    // eslint-disable-next-line no-control-regex
    const line = String(purpose ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_PURPOSE);
    const port = await freePort();
    await docker.createVolume(names.profileVolume, { ...labelsFor({ tenantId, profile: name }), [CREATED_LABEL]: "true", [PORT_LABEL]: String(port), [PURPOSE_LABEL]: line || "Created from Settings" });
    madeCache = null;
    // `docker volume create` of a name that exists is not an error: when two makers raced for this name, the volume says whose port won.
    if ((await docker.volumeLabels(names.profileVolume))?.[PORT_LABEL] !== String(port)) throw new ProfileExistsError();
    return { name, cdpUrl: cdpUrlOf(port) };
  }

  /**
   * A profile made from Settings, gone with everything of it: its browser and egress sidecar (stopped by the removal), its network, its profile volume
   * (cookies, logins, history) and its workspace volume. Only what carries this product's owner label is touched. A voice of the tenant file is the
   * operator's and is refused. One that is no longer here answers `removed: false`.
   * @type {import("./profiles.mjs").BrowserProfiles["remove"]}
   */
  /**
   * Removes everything a person's profile holds, for their erasure: the running containers (a held screen or a pin does not stop it), the network and both
   * volumes, the logins and the downloads. Unlike `remove` it also takes a profile of the tenant file, whose next start would then be empty.
   * @returns {Promise<{ name: string, removed: boolean }>} `removed` when there was anything
   */
  async function erase({ name }) {
    if (typeof name !== "string" || !isIdent(name)) throw new ProfileNameError();
    const names = namesFor({ prefix: config.prefix, tenantId, profile: name });
    let removed = false;
    for (const container of [names.container, names.proxy]) {
      if (await owned(container)) {
        await docker.remove(container);
        removed = true;
      }
    }
    if ((await docker.networkLabels(names.network))?.[OWNER_LABEL] === "true") await docker.removeNetwork(names.network);
    for (const volume of [names.profileVolume, names.workspaceVolume]) {
      const labels = await docker.volumeLabels(volume);
      if (labels === null) continue;
      if (labels[OWNER_LABEL] !== "true") throw new Error(`volume ${volume} exists and was not made by this product; it will not be deleted.`);
      await docker.removeVolume(volume);
      removed = true;
    }
    madeCache = null;
    return { name, removed };
  }

  async function remove({ name }) {
    if (typeof name !== "string" || !isIdent(name)) throw new ProfileNameError();
    if (config.voices[name]) throw new ProfileNotRemovableError();
    const names = namesFor({ prefix: config.prefix, tenantId, profile: name });
    const labels = await docker.volumeLabels(names.profileVolume);
    // A volume that is not a made profile's (another product's, or a voice's reset one) is not this call's to delete.
    if (labels === null || labels[OWNER_LABEL] !== "true" || labels[CREATED_LABEL] !== "true") return { name, removed: false };
    if ((await isPinned({ name })).pinned) throw new ProfileBusyError();
    const container = await owned(names.container);
    const proxy = await owned(names.proxy);
    if (container) await docker.remove(names.container);
    if (proxy) await docker.remove(names.proxy);
    if ((await docker.networkLabels(names.network))?.[OWNER_LABEL] === "true") await docker.removeNetwork(names.network);
    const workspace = await docker.volumeLabels(names.workspaceVolume);
    if (workspace?.[OWNER_LABEL] === "true") await docker.removeVolume(names.workspaceVolume);
    await docker.removeVolume(names.profileVolume);
    madeCache = null;
    return { name, removed: true };
  }

  /**
   * Cookies into a profile's store, over the front's `POST /cdp` (the browser's own port is not published). A profile that is down is started for this and
   * stopped again afterwards: the container's stop closes Chrome through CDP, which is what writes the cookie store, so nothing waits on Chrome's own ~30 second
   * timer and nothing is left running that the broker would never stop. One that is up belongs to whoever is using it: it is not touched.
   * @type {import("./profiles.mjs").BrowserProfiles["importCookies"]}
   */
  async function importCookies({ name, cookies }) {
    const problem = cookieProblem(cookies);
    if (problem) throw Object.assign(new Error(`container browser: the cookies were refused: ${problem}`), { code: "bad_cookies" });
    const { port } = await instanceOf(name);
    const bearer = `Bearer ${tokenFor(name)}`;
    const send = async (method, params = {}) => {
      const res = await fetchImpl(`${cdpUrlOf(port)}/cdp`, { method: "POST", headers: { "content-type": "application/json", authorization: bearer }, body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(CDP_DOOR_MS) });
      if (res.status === 404) throw new Error("this profile's browser image is older than the cookie import: rebuild the image (docs/develop/servers/browser-container.md, \"Build and run\") and import again");
      if (!res.ok) throw new Error(`the browser's cookie door answered ${res.status}`);
      return res.json();
    };
    const startedHere = !(await isUp(port));
    // A person holding the screen would have their sign-ins overwritten under their hands.
    if (!startedHere && (await isPinned({ name })).pinned) throw new ProfileBusyError();
    if (startedHere) await up({ name });
    let result;
    try {
      result = await injectCookiesVia({ send, cookies });
    } catch (err) {
      if (startedHere) await stop({ name }).catch(() => {});
      throw err;
    }
    if (startedHere) await stop({ name });
    return result;
  }

  /**
   * What the running browser shows of its sign-ins, over the front's `POST /cdp`: cookie names, domains and expiry (never a value) and the open
   * tabs' addresses and titles. A browser that is not running is not started for this: its answer is `{ up: false }`.
   * @type {import("./profiles.mjs").BrowserProfiles["readSession"]}
   */
  async function readSession({ name }) {
    const { port } = await instanceOf(name);
    if (!(await isUp(port))) return { up: false, cookies: [], pages: [] };
    return readSessionVia({ send: cdpSender(name, port) });
  }

  /** One CDP command over the front's `POST /cdp` with the profile's bearer: `{ result }` or `{ error }`. */
  const cdpSender = (name, port) => async (method, params = {}) => {
    const res = await fetchImpl(`${cdpUrlOf(port)}/cdp`, { method: "POST", headers: { "content-type": "application/json", authorization: bearerOf(name) }, body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(CDP_DOOR_MS) });
    if (res.status === 404) throw new Error("this profile's browser image is older than the sign-in reader: rebuild the image (docs/develop/servers/browser-container.md, \"Build and run\")");
    if (res.status === 403) throw new Error("this profile's browser image does not carry tab closing: rebuild the image (docs/develop/servers/browser-container.md, \"Build and run\")");
    if (!res.ok) throw new Error(`the browser's cookie door answered ${res.status}`);
    return res.json();
  };

  /**
   * The tabs one Google sign-in left in the browser, closed over the front's `POST /cdp`: the ones carrying the flow's `state`, no other. A browser that is
   * not running is not started: its answer is `{ up: false, closed: 0 }`.
   * @type {import("./profiles.mjs").BrowserProfiles["closePages"]}
   */
  async function closePages({ name, state }) {
    const { port } = await instanceOf(name);
    if (!(await isUp(port))) return { up: false, closed: 0 };
    return closePagesVia({ send: cdpSender(name, port), state });
  }

  /**
   * Broker-only: the made profiles as the daemon says now, never the cache and never the broker (a broker asked by the broker would answer itself): what
   * the broker's `GET /made` hands to the services that cannot reach the daemon.
   * @returns {Promise<Array<{ name: string, port: number, purpose: string }>>}
   */
  async function listMade() {
    return [...(await readVolumes())].map(([name, p]) => ({ name, port: p.port, purpose: p.purpose }));
  }

  return {
    erase,
    list,
    up,
    handoff,
    handoffEnd,
    screenState,
    create,
    importCookies,
    readSession,
    closePages,
    remove,
    has,
    stop,
    isPinned,
    screenDriver,
    screenHeaders,
    authorizationForPort,
    reset,
    token,
    listMade,
    profileNames,
  };
}
