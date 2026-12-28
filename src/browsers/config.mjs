// The `containerBrowser` block of a tenant.yaml that turns `features.browser` on.
//
// It lives here and not in `src/tenant/tenant.mjs` so the shape and the code that reads it
// are one file's worth of distance apart; `tenant.mjs` imports `ContainerBrowserSchema` and
// nothing else from this package.
//
// Names only, never a value, like every credential reference in a tenant file: `secretFile` is
// a file name under the tenant's credential root (`<clients dir>/<id>/`, see install.mjs, unless
// `deploy.credentialRoot` says otherwise). It is deliberately NOT a `credentials:` entry,
// because `veractl render env` copies every `credentials:` entry into the head container's
// `secrets.env`, and a master that derives every voice's bearer must never be there: a voice
// that could read it could open every sibling's browser, which is the exact gap OpenBot's
// supervisor has and OpenDots patches (docs/develop/servers/browser-container.md).
import { z } from "zod";
import { isBrowserMount } from "../../guard/gated-tools.mjs";
import { profileOfMount } from "../services/browser-broker/profile-mount.mjs";

export const DEFAULT_IMAGE = "vera-browser:158.0.8127.36-mcp1.10.1";
export const DEFAULT_PREFIX = "vera-browser-";
// The loopback ports a profile made from Settings is published on, when the tenant names none. A tenant's own voices keep the ports
// the tenant file gives them; a made profile takes the first free one in this range.
export const DEFAULT_CREATED_PORTS = { from: 9600, to: 9699 };

// A docker object name fragment: lowercase, starts alphanumeric, and never contains "--".
// `--` is the structural separator in every name below (tenant, voice, and the -egress/-net/
// -profile/-workspace suffixes), so a tenant "a-b" with voice "c" cannot name the same container as
// tenant "a" with voice "b-c", and a voice called "alpha-egress" cannot collide with voice
// "alpha"'s sidecar.
const IDENT = /^(?!.*--)[a-z0-9][a-z0-9_-]{0,31}$/;
// The sidecar's name is a docker DNS name (BROWSER_PROXY_SERVER, FRONT_UPSTREAM), and a DNS label
// is at most 63 characters; longer fails at runtime as a name that never resolves.
export const MAX_DNS_LABEL = 63;
export const isIdent = (s) => typeof s === "string" && IDENT.test(s);

const ident = (what) => z.string().regex(IDENT, `${what} must match ${IDENT} (lowercase, digits, _ and -)`);

// One allowlist entry: `host`, `*.suffix`, optionally `:port`. At least two labels, so `*.com`
// and `localhost` cannot be written, and the second check refuses an address literal. The
// sidecar re-validates with the same grammar (deploy/browser-container/egress-proxy.mjs), so a
// hand-edited rendered value is refused there too.
const EGRESS_ENTRY = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/;
const egressEntry = z
  .string()
  .toLowerCase()
  .refine((e) => EGRESS_ENTRY.test(e) && !/^(\*\.)?\d+(\.\d+){3}(:\d+)?$/.test(e), 'an egress entry is a hostname, "*.hostname", optionally with ":port" (never an address)')
  .refine((e) => !e.includes(":") || Number(e.split(":")[1]) >= 1 && Number(e.split(":")[1]) <= 65535, "an egress port is 1 to 65535");

// What a browser may reach: a list of hosts (default deny: an empty or absent list reaches nothing), or the word `public`, an explicit opt-in to any host whose
// resolved address is public (the sidecar still refuses private, loopback, link-local, CGNAT, multicast and the install's own networks).
export const PUBLIC_EGRESS = "public";
const egressSpec = z.union([z.literal(PUBLIC_EGRESS), z.array(egressEntry)]).default([]);

const VoiceBrowserSchema = z
  .object({
    // The host loopback port this voice's instance is published on. Fixed in the tenant file
    // because the voice's own MCP mount names it (`--browserUrl http://127.0.0.1:<port>`),
    // which is also how the guard shim and the broker find the instance.
    port: z.number().int().min(1024).max(65535),
    // The hosts this voice's browser may reach, and nothing else: default deny. A bare
    // host allows ports 80 and 443; `host:port` allows exactly that port; `*.suffix` allows any
    // subdomain but not the apex. Enforced at the network level by the egress sidecar, not by a
    // setting the browser could ignore (docs/develop/servers/browser-container.md).
    egress: egressSpec,
  })
  .strict();

// What a profile made from Settings (not one of the tenant's voices) is given by the tenant: the hosts it may reach, and where its port comes from.
// Default deny like every other browser: a made profile reaches nothing until the operator lists hosts here.
const CreatedBrowserSchema = z
  .object({
    egress: egressSpec,
    // One of the two alone names a range of 100 ports from it or up to it.
    portFrom: z.number().int().min(1024).max(65535).optional(),
    portTo: z.number().int().min(1024).max(65535).optional(),
  })
  .strict()
  .refine((c) => c.portFrom === undefined || c.portTo === undefined || c.portFrom <= c.portTo, "portFrom is not above portTo");

export const ContainerBrowserSchema = z
  .object({
    secretFile: z.string().min(1).refine((p) => !p.includes("..") && !p.startsWith("/"), "secretFile is a file name under the credential root"),
    // An image reference never starts with "-" and has no whitespace: it is placed positionally in
    // `docker run`, so anything else would be read by docker as an option (`--privileged`, `-v/:/host`).
    image: z.string().regex(/^[a-zA-Z0-9][^\s]*$/, "image is an image reference: no leading '-', no whitespace").default(DEFAULT_IMAGE),
    prefix: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/).default(DEFAULT_PREFIX),
    // `runsc` is gVisor: a user-space kernel between Chrome and the host's. Optional because
    // it is a daemon-level install (`docker info` lists the runtime), not something this
    // repo can provide; unset, the container runs on the daemon's default runtime.
    runtime: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/).optional(),
    memory: z.string().regex(/^\d+[kKmMgG]$/, 'memory is a docker size such as "2g"').default("2g"),
    pidsLimit: z.number().int().min(16).default(512),
    cpus: z.number().positive().optional(),
    // Minutes without a call after which the broker stops a running profile; the next call wakes it.
    idleMinutes: z.number().int().min(1).default(15),
    voices: z.record(ident("an agent name"), VoiceBrowserSchema),
    // The profiles whose Chrome stays headed (a window on the container's display, the headless shell never started), by profile name: a voice's, the profile a browser mount drives, or one made
    // from Settings. A site that keeps challenging a headless browser is the reason to add a profile here; Settings, Browsers shows how often each profile met a challenge and writes this list.
    headed: z.array(ident("a profile name")).default([]),
    // Optional: absent, a made profile still works, on the default ports and with nothing reachable.
    created: CreatedBrowserSchema.optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const names = Object.keys(cfg.voices);
    if (names.length === 0) {
      ctx.addIssue({ code: "custom", path: ["voices"], message: "containerBrowser.voices names no agent" });
    }
    const seen = new Map();
    for (const [name, v] of Object.entries(cfg.voices)) {
      if (seen.has(v.port)) {
        ctx.addIssue({ code: "custom", path: ["voices", name, "port"], message: `port ${v.port} is already taken by "${seen.get(v.port)}"` });
      }
      seen.set(v.port, name);
    }
    const listed = new Set();
    cfg.headed.forEach((name, i) => {
      if (listed.has(name)) ctx.addIssue({ code: "custom", path: ["headed", i], message: `"${name}" is listed twice` });
      listed.add(name);
    });
    const { portFrom, portTo } = createdOf(cfg);
    for (const [name, v] of Object.entries(cfg.voices)) {
      if (cfg.created && v.port >= portFrom && v.port <= portTo) {
        ctx.addIssue({ code: "custom", path: ["voices", name, "port"], message: `port ${v.port} is inside the range made profiles take (created.portFrom to created.portTo)` });
      }
    }
  });

/** Whether `name` is a profile that stays headed (`containerBrowser.headed`). */
export const isHeaded = (config, name) => (config.headed ?? []).includes(name);

/** The hosts and the port range of a profile made from Settings, defaults filled in. */
export function createdOf(config) {
  const { egress = [], portFrom, portTo } = config.created ?? {};
  const from = portFrom ?? (portTo === undefined ? DEFAULT_CREATED_PORTS.from : Math.max(1024, portTo - 99));
  return { egress, portFrom: from, portTo: portTo ?? (portFrom === undefined ? DEFAULT_CREATED_PORTS.to : Math.min(65535, portFrom + 99)) };
}

/**
 * The docker object names for one instance. A caller never names a container: both ids are
 * validated and joined here, so a profile name cannot reach a `docker rm` as anything but the
 * suffix of this tenant's own prefix.
 */
export function namesFor({ prefix, tenantId, profile }) {
  for (const [what, value] of [["tenant id", tenantId], ["profile", profile]]) {
    if (!isIdent(value)) throw new Error(`container browser: ${what} "${value}" is not a plain lowercase name`);
  }
  const container = `${prefix}${tenantId}--${profile}`;
  return {
    container,
    proxy: `${container}--egress`,
    network: `${container}--net`,
    profileVolume: `${container}--profile`,
    workspaceVolume: `${container}--workspace`,
  };
}

/** The loopback port a stdio browser mount's `--browserUrl` names, or null when it names none (or another host). */
function mountPort(server) {
  if (server?.transport?.kind !== "stdio" || !Array.isArray(server.transport.args)) return null;
  const args = server.transport.args.map(String);
  const at = args.indexOf("--browserUrl");
  if (at < 0) return null;
  try {
    const url = new URL(args[at + 1]);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
    const port = Number(url.port);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

/**
 * The cross-field rules `tenant.mjs` runs after its own: the block is required once the tenant turns `features.browser` on (the broker has no browser to start without it) and refused
 * while the feature is off, and every browser it configures is named after a profile the
 * tenant uses: a voice's id, or the profile a browser mount drives (its `identity`, or
 * the `<profile>` of `browser-<profile>`), so the owner's own browser can be `personal` while the
 * voice that uses it is `chat`. A name neither is a typo that would otherwise surface as a
 * container nobody can reach. And a browser mount whose `--browserUrl` is one of these browsers'
 * ports must drive that same profile: the handoff, the browser panel and a profile's owner are
 * found by the profile a mount drives, so a mount that says `vortexlabs` on the `vortex` browser's
 * port loads, browses, and then finds no profile when it hands the screen over. A tenant with no browser (a stack that only delegates work) carries no block at all.
 *
 * @param {{ containerBrowser?: unknown, voices: { id: string }[], servers?: { name: string, identity?: string, transport?: unknown }[], features?: { browser?: boolean } }} tenant
 * @param {import("zod").RefinementCtx} ctx
 */
export function checkContainerBrowser(tenant, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  if (tenant.features?.browser && !tenant.containerBrowser) {
    issue(["containerBrowser"], "features.browser requires a `containerBrowser` block");
  } else if (!tenant.features?.browser && tenant.containerBrowser) {
    issue(["containerBrowser"], "a `containerBrowser` block is set but features.browser is off");
  }
  if (!tenant.containerBrowser) return;
  // Caught here, at load, not at the first docker call: a tenant id the names cannot be built
  // from would otherwise load, render and list fine and fail on `up`, while `veractl browser
  // token` (which builds no name) would happily derive a bearer for it.
  if (!isIdent(tenant.id)) {
    issue(["id"], `the browser containers' docker names are built from the tenant id, so "${tenant.id}" must match ${IDENT} (lowercase, digits, _ and -, no "--")`);
  }
  const voiceIds = new Set(tenant.voices.map((v) => v.id));
  const mounts = (tenant.servers ?? []).map((server, index) => ({ server, index })).filter(({ server }) => isBrowserMount(server.name));
  const driven = new Set(mounts.map(({ server }) => profileOfMount(server)));
  for (const name of Object.keys(tenant.containerBrowser.voices)) {
    if (!voiceIds.has(name) && !driven.has(name)) {
      issue(["containerBrowser", "voices", name], `containerBrowser.voices names "${name}", which is neither an agent nor the profile a browser mount drives (a mount's \`identity\`, or the <profile> of a mount named browser-<profile>)`);
      continue;
    }
    if (!isIdent(tenant.id)) continue;
    const { proxy } = namesFor({ prefix: tenant.containerBrowser.prefix, tenantId: tenant.id, profile: name });
    if (proxy.length > MAX_DNS_LABEL) {
      issue(["containerBrowser", "voices", name], `the egress sidecar's name "${proxy}" is ${proxy.length} characters; it is a docker DNS name and must fit in ${MAX_DNS_LABEL} (shorten the prefix, tenant id or profile name)`);
    }
  }
  const browserAt = new Map(Object.entries(tenant.containerBrowser.voices).map(([name, v]) => [v.port, name]));
  for (const { server, index } of mounts) {
    const port = mountPort(server);
    const browser = port === null ? undefined : browserAt.get(port);
    if (browser === undefined) continue;
    const drives = profileOfMount(server);
    if (drives !== browser) {
      issue(["servers", index, "identity"], `browser mount "${server.name}" drives the profile "${drives}", but port ${port} is the "${browser}" browser of containerBrowser: set the mount's identity to "${browser}", or name that browser "${drives}"`);
    }
  }
}
