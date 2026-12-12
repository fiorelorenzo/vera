// LOR-641: the settings of the compose installation, a box that has nothing but Docker, which is the one way Vera runs (LOR-1126). Every
// service of the product is a compose service (`deploy/compose/compose.yml`), a reverse proxy of its own terminates TLS, and the coding agents and
// browsers run in containers of the product's own images.
//
// These schemas live here, not in `tenant.mjs`, for the reason `harness-container/config.mjs`
// does: the shape and the rules that read it sit in one file, and `tenant.mjs` imports the names.
import { z } from "zod";
import { CLEANUP_AT, CLEANUP_DEFAULTS, CLEANUP_SCHEDULES } from "../services/memory-gate/cleanup-schedule.mjs";

const TUNNEL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const INGRESS_KINDS = ["acme", "internal", "tunnel", "none"];

// How the head is reached from outside the box. `acme`: the proxy gets a certificate from Let's
// Encrypt for `domain` (ports 80 and 443 reachable from the internet). `internal`: the proxy
// issues a certificate from its own private CA, for a LAN, a lab or a test; clients must trust
// that CA (`docs/install.md`). `tunnel`: a Cloudflare tunnel dials out, so no port is opened at
// all, either remotely managed (a token, the routes are set in Cloudflare's dashboard) or locally
// managed (the tunnel's credentials file and its id: the install renders the routes, for the tenant's
// hostnames, to the head; LOR-768). `none`: no proxy and no tunnel, the head stays on `127.0.0.1:3080` and the operator brings
// their own.
export const IngressSchema = z
  .object({
    kind: z.enum(INGRESS_KINDS).default("acme").describe("How the head is reached: acme (the proxy gets a public certificate), internal (the proxy signs its own, for a LAN or a test), tunnel (a Cloudflare tunnel dials out), none (no proxy, the head stays on loopback)."),
    email: z.string().email().optional().describe("Contact address of the ACME account, told about an expiring certificate. Only with kind acme; unset, the account has none."),
    tunnelTokenRef: z.string().min(1).optional().describe("Name of the credential holding the Cloudflare tunnel token (a remotely managed tunnel, whose routes are set in Cloudflare's dashboard). Only with kind tunnel, which needs this or tunnelCredentialsRef with tunnelId."),
    tunnelCredentialsRef: z.string().min(1).optional().describe("Name of the credential holding the tunnel's credentials file (the JSON `cloudflared tunnel create` wrote), for a locally managed tunnel: the install renders its routes for the domain and its aliases. Only with kind tunnel, with tunnelId."),
    tunnelId: z.string().regex(TUNNEL_ID, "tunnelId is the tunnel's UUID").optional().describe("The id of the locally managed tunnel (the `tunnel:` of its config). Only with tunnelCredentialsRef."),
  })
  .strict();

// LOR-768: what the install's memory exposes beyond the head. `loopbackPorts` (off unless present) publishes Hindsight's API and UI on the host's 127.0.0.1, on these ports, for tools of the
// same machine that already speak to Hindsight directly; never on another interface. LOR-873: `cleanup`, when and how the memory gate tidies every archive
// (`src/services/memory-gate/cleanup.mjs`); every field has a default, so a tenant that never names it is cleaned weekly.
export const MemorySchema = z
  .object({
    loopbackPorts: z
      .object({
        api: z.number().int().min(1024).max(65535).describe("The host loopback port Hindsight's API is published on (8888 is where a devbox's Hindsight listens)."),
        ui: z.number().int().min(1024).max(65535).describe("The host loopback port Hindsight's UI is published on (9999 on a devbox)."),
      })
      .strict()
      .refine((p) => p.api !== p.ui, "api and ui are two ports")
      .optional()
      .describe("Opt-in: publish the install's Hindsight (API and UI) on the host's loopback only, for tools of the same machine that already speak to Hindsight directly.. Needs features.memory; unset, nothing is published."),
    cleanup: z
      .object({
        schedule: z.enum(CLEANUP_SCHEDULES).default(CLEANUP_DEFAULTS.schedule).describe("How often every memory archive is cleaned on its own: daily, weekly or off (the memory page can still start one)."),
        at: z.string().regex(CLEANUP_AT, "at is a time of day, HH:MM").default(CLEANUP_DEFAULTS.at).describe("The time of day a scheduled cleanup starts, HH:MM in the installation's time zone (locale.timezone, else UTC)."),
        staleExperienceDays: z.number().int().min(0).max(3650).default(CLEANUP_DEFAULTS.staleExperienceDays).describe("An experience (what happened in a conversation or a run) older than this many days is archived by the cleanup; 0 keeps them all. Facts about the world are never archived for their age."),
      })
      .strict()
      .optional()
      .describe("The memory cleanup: memories that say the same thing are merged into one by the memory model; duplicates, facts too short to mean anything, old experiences and accounts of past sessions are archived (Hindsight keeps them and can restore them); stuck mental models are refreshed or removed; old operation records are dropped. A failed retain is never retried."),
  })
  .strict();

// Environment variable names a coding agent's process must never be handed from a settings
// screen: they redirect where code is loaded from, or what the process is.
const FORBIDDEN_WORKER_ENV = /^(PATH|HOME|USER|SHELL|PWD|TMPDIR|LD_[A-Z_]+|DYLD_[A-Z_]+|NODE_[A-Z_]+|NPM_[A-Z_]+|GIT_[A-Z_]+|ASSISTANT_[A-Z_]+|DOCKER_[A-Z_]+)$/;

// Which credentials the coding agents run with. Names only, like every credential reference: the value is a file under the
// credential root.
export const ContainerHarnessSchema = z
  .object({
    workerEnv: z
      .record(z.string().regex(/^[A-Z][A-Z0-9_]*$/, "an environment variable name: capital letters, digits and _"), z.string().min(1))
      .default({})
      .describe("Environment variables handed to every coding agent, each the name of a credential holding its value (for example ANTHROPIC_API_KEY: ANTHROPIC_API_KEY for an omp run on a key). A pull request needs none: GitHub is connected once from the Settings area, and its token is given to a run on a repository it covers."),
  })
  .strict();

/**
 * The cross-field rules of the deploy block and of the container harness's own block. Run
 * after `tenant.mjs`'s own.
 *
 * @param {{ id: string, deploy: { ingress?: { kind: string, tunnelTokenRef?: string, tunnelCredentialsRef?: string, tunnelId?: string, email?: string } }, containerHarness?: { workerEnv: Record<string,string> }, models: { providers: { kind: string }[] }, credentials: Record<string, unknown> }} tenant
 * @param {import("zod").RefinementCtx} ctx
 */
export function checkComposeProfile(tenant, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  const ingress = tenant.deploy.ingress;

  if (ingress?.kind === "tunnel") {
    const local = ingress.tunnelCredentialsRef !== undefined || ingress.tunnelId !== undefined;
    if (ingress.tunnelTokenRef && local) {
      issue(["deploy", "ingress"], "deploy.ingress.tunnelTokenRef (a remotely managed tunnel) and tunnelCredentialsRef with tunnelId (a locally managed one) are two ways to run the tunnel: name one");
    } else if (local) {
      if (!ingress.tunnelCredentialsRef) issue(["deploy", "ingress", "tunnelCredentialsRef"], "deploy.ingress.tunnelId names a locally managed tunnel, which needs tunnelCredentialsRef, the credential holding its credentials file");
      else if (!(ingress.tunnelCredentialsRef in tenant.credentials)) issue(["deploy", "ingress", "tunnelCredentialsRef"], `deploy.ingress.tunnelCredentialsRef names undefined credential "${ingress.tunnelCredentialsRef}"`);
      if (!ingress.tunnelId) issue(["deploy", "ingress", "tunnelId"], "deploy.ingress.tunnelCredentialsRef needs tunnelId, the id of the tunnel the credentials are for");
    } else if (!ingress.tunnelTokenRef) issue(["deploy", "ingress", "tunnelTokenRef"], 'deploy.ingress.kind "tunnel" needs tunnelTokenRef (a remotely managed tunnel) or tunnelCredentialsRef with tunnelId (a locally managed one)');
    else if (!(ingress.tunnelTokenRef in tenant.credentials)) issue(["deploy", "ingress", "tunnelTokenRef"], `deploy.ingress.tunnelTokenRef names undefined credential "${ingress.tunnelTokenRef}"`);
  } else {
    for (const key of ["tunnelTokenRef", "tunnelCredentialsRef", "tunnelId"]) {
      if (ingress?.[key]) issue(["deploy", "ingress", key], `deploy.ingress.${key} is only used with kind "tunnel" (kind is "${ingress.kind}")`);
    }
  }
  if (ingress?.email && ingress.kind !== "acme") {
    issue(["deploy", "ingress", "email"], `deploy.ingress.email is only used with kind "acme" (kind is "${ingress.kind}")`);
  }

  if (tenant.memory?.loopbackPorts && !tenant.features?.memory) {
    issue(["memory", "loopbackPorts"], "memory.loopbackPorts publishes the install's own Hindsight: it needs features.memory on");
  }

  const stack = tenant.containerHarness;
  if (stack && !tenant.features?.dispatch) {
    issue(["containerHarness"], "a `containerHarness` block (the agents' environment) is set but features.dispatch is off");
    return;
  }
  // A coding agent never holds a browser's bearer (LOR-777): the bearer is what separates one person's browser from another's, and a worker is the process an injected page talks to.
  // The master secret every bearer is derived from is no credential at all (`containerBrowser.secretFile` is not in `credentials:`), but a name could still point at its file.
  const bearerRefs = new Set((tenant.servers ?? []).map((server) => server.transport?.env?.BROWSER_TOKEN).filter((ref) => typeof ref === "string"));
  for (const [name, ref] of Object.entries(stack?.workerEnv ?? {})) {
    if (FORBIDDEN_WORKER_ENV.test(name)) issue(["containerHarness", "workerEnv", name], `${name} cannot be set for a coding agent from the tenant file (it changes where code is loaded from or what the process is)`);
    if (!(ref in tenant.credentials)) issue(["containerHarness", "workerEnv", name], `containerHarness.workerEnv ${name} names undefined credential "${ref}"`);
    const file = tenant.credentials[ref];
    if (bearerRefs.has(ref) || (typeof file === "string" && (file === tenant.containerBrowser?.secretFile || /^browser-[a-z0-9-]+\.token$/.test(file)))) {
      issue(["containerHarness", "workerEnv", name], `containerHarness.workerEnv ${name} names credential "${ref}", a browser's bearer (or the secret one is derived from): a coding agent must never hold it`);
    }
  }
}
