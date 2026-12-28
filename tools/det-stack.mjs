// The throwaway stack the deterministic eval tier runs against: the head
// booted from the base image the CI `boot` job already requires, with the model and the one
// MCP server both answered by `@copilotkit/aimock` instead of omp's gateway and a real
// account. Nothing here touches the live deployment: a fresh `~/.cache/tmp` run directory, a
// compose project named for the run, every container name prefixed with it, and one published
// port on 127.0.0.1 far from 3080 (`DET_API_PORT`). Teardown is in a `finally`.
//
// What is reused from `tools/ci-boot.mjs` rather than copied: the tenant
// materialisation, the env and compose substitutions that make a bridge boot possible, the
// stand-in secrets and the health wait. What differs from that job, each on purpose:
//   - no overlay image. The brand stamp is not what a model double tests, so the base image
//     (still held to the `apps/librechat` tree by `assertBaseMatchesSource`) is the one that runs;
//   - the tenant is `double/tenant.det.yaml`, not a product fixture, because the point is a
//     voice whose only tools are scripted;
//   - `ANTHROPIC_REVERSE_PROXY` is the double, and the `double` MCP server stays mounted;
//   - `ALLOW_REGISTRATION` is true for this one throwaway instance, so the run's user is made
//     over HTTP and its password never rides on an argv.
//
// The double is a sidecar service that shares the api container's network namespace
// (`network_mode: service:api`) and listens on that namespace's 127.0.0.1:4410. So the head
// reaches the model and the MCP server over loopback, nothing is published for it, and nothing
// on the host or the bridge can reach it: no `0.0.0.0` bind anywhere. The cost is that the host
// cannot talk to it either, so its journals are read with `docker exec` (`double`).
import { SYNC_HEADERS } from "../src/shared/head-agents.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { loadTenant } from "../src/tenant/tenant.mjs";
import { renderLibrechat } from "../src/render/render-librechat.mjs";
import { renderEnv } from "../src/render/render-env.mjs";
import { textIn } from "../src/render/tenant-text.mjs";
import { agentModelFields, agentToolKeys, offeredToolKeys } from "../src/providers/model-providers.mjs";
import { autoEagerKeys } from "../src/tenant/auto-eager.mjs";
import { composeEnvContent } from "../src/cli/lib/render.mjs";
import { configHome } from "../src/tenant/install.mjs";
import { subscriptionProxyPort } from "../src/tenant/install.mjs";
import { composeProfileLines } from "../src/install/render-compose.mjs";
import { serviceValues } from "../src/install/service-spec.mjs";
import { defaultBaseImage } from "../deploy/fork/base-image.mjs";
import {
  BOOTED_SERVICES,
  BootFailure,
  REPO_ROOT,
  REVISION_LABEL,
  assertBaseMatchesSource,
  assertOverlayApplied,
  assertPortIsFree,
  composeOverlayYaml,
  composeWhere,
  standInIdentityKeys,
  log,
  materializeTenantDir,
  patchEnv,
  patchLibrechatYaml,
  prepareBindMounts,
  readForkSourceTree,
  removeRunDir,
  sh,
  waitForHealth,
  writeStandInCredentialFiles,
  writeStandInSecrets,
} from "./ci-boot.mjs";

export const DOUBLE_DIR = join(REPO_ROOT, "tools", "evals", "double");
export const DET_TENANT_ID = "evaldouble";
// Beside ci-boot's 3091/3092, on its own loopback port so the three can run side by side.
export const DET_API_PORT = 3093;
// Where the double listens inside the api container's network namespace.
export const DOUBLE_PORT = 4410;
const HEALTH_TIMEOUT_MS = 180_000;

/** The compose file layered after ci-boot's overlay: the double as a sidecar of `api`. The
 * aimock package is mounted read-only from this checkout's `node_modules` (zero dependencies,
 * so the directory is the whole install) and run by the base image's own node, which means a
 * runner needs no image beyond the one the boot job already holds. */
export function doubleOverlayYaml({ project, image, aimockDir, doubleDir }) {
  return `# Written by tools/det-stack.mjs for one run of the deterministic eval tier.
services:
  aimock:
    image: ${image}
    container_name: ${project}-aimock
    network_mode: "service:api"
    user: "1000:1000"
    init: true
    working_dir: /double
    entrypoint: ["node", "/double/serve.mjs", "--port", "${DOUBLE_PORT}", "--aimock", "/aimock"]
    command: []
    restart: "no"
    mem_limit: 256m
    volumes:
      - ${aimockDir}:/aimock:ro
      - ${doubleDir}:/double:ro
`;
}

/** What `assertOverlayApplied` cannot see: the sidecar shares `api`'s network namespace (so it
 * is loopback-only), and the head's model proxy is the double, not a gateway. Both are things
 * a compose merge or a template edit can silently stop doing. */
export function assertDoubleWiring(resolved, { envText }) {
  const aimock = resolved.services?.aimock;
  if (!aimock) throw new BootFailure("the resolved project has no aimock service");
  if (aimock.network_mode !== "service:api") {
    throw new BootFailure(`aimock network_mode is ${JSON.stringify(aimock.network_mode)}, expected service:api: it must share the api's namespace and publish nothing`);
  }
  if ((aimock.ports ?? []).length) {
    throw new BootFailure(`aimock publishes ports (${JSON.stringify(aimock.ports)}): the double must stay inside the api container's loopback`);
  }
  const expected = `ANTHROPIC_REVERSE_PROXY=http://127.0.0.1:${DOUBLE_PORT}`;
  if (!envText.split("\n").includes(expected)) {
    throw new BootFailure(`the rendered env does not carry ${expected}: a turn would leave the box for a real model`);
  }
}

/** A user the head accepts, made over HTTP against the instance's own registration route. */
async function registerUser(origin, headers, creds, name) {
  const res = await fetch(`${origin}/api/auth/register`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      name,
      username: name,
      email: creds.email,
      password: creds.pass,
      confirm_password: creds.pass,
    }),
  });
  if (!res.ok) throw new BootFailure(`registration answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

/** `/health` answers before the head accepts a chat turn: the fork refuses every POST outside
 * `/abort` with `503 SERVER_NOT_READY` (and `Retry-After: 1`) until its own startup finishes
 * (`api/server/index.js`, `rejectChatStartsUntilReady`), measured here as several seconds
 * after the first healthy answer. An empty turn is the probe: once the gate is open it is
 * refused for what it is, any status but that 503, and no generation is started. */
export async function waitForChatReady(origin, headers, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`${origin}/api/agents/chat/agents`, { method: "POST", headers, body: "{}" });
    const body = await res.text();
    if (!(res.status === 503 && body.includes("SERVER_NOT_READY"))) return;
    if (Date.now() >= deadline) throw new BootFailure(`the head still refuses chat turns (SERVER_NOT_READY) after ${timeoutMs / 1000}s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

/** A signed-in person: `{ creds, headers }` for an account this function registers. */
async function newPerson(origin, email, name) {
  const creds = { email, pass: randomBytes(18).toString("base64url") };
  await registerUser(origin, { "user-agent": BROWSER_UA }, creds, name);
  return { creds, headers: await login(origin, creds) };
}

async function login(origin, creds) {
  const res = await fetch(`${origin}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": BROWSER_UA },
    body: JSON.stringify({ email: creds.email, password: creds.pass }),
  });
  if (!res.ok) throw new BootFailure(`login answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const { token } = await res.json();
  return { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA, "content-type": "application/json" };
}

/** The tool keys a voice mounts from one server: what the server advertises, minus the voice's
 * `deny` list, as agent tool keys (`<tool>_mcp_<server>`). The same reduction
 * `src/render/sync-agents.mjs` does against the live head, for the shapes this tenant uses
 * (a deny list; no `keep`). The first answer can be empty while the head is still connecting
 * the server, so it reinitialises and asks again rather than building an agent with no tools. */
export async function mountedToolKeys(origin, headers, server, deny = []) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    const inv = await (await fetch(`${origin}/api/mcp/tools`, { headers })).json();
    const names = (inv.servers?.[server]?.tools ?? []).map((t) => (t.name ?? t.pluginKey ?? "").replace(new RegExp(`_mcp_${server}$`), ""));
    if (names.length) return names.filter((n) => !deny.includes(n)).map((n) => `${n}_mcp_${server}`);
    await fetch(`${origin}/api/mcp/${server}/reinitialize`, { method: "POST", headers, body: "{}" });
    await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
  throw new BootFailure(`${server} exposes no tools after six attempts: the double's MCP mount never connected`);
}

/** One agent per voice, children first, mirroring `sync-agents.mjs`'s body for the fields a
 * scenario depends on (provider, model, tools, eager set, subagent wiring). The prompt is the
 * fixture's one line: the double decides from the conversation, so the instruction text is not
 * what a deterministic scenario tests. */
async function createAgents(origin, headers, tenant) {
  const byId = new Map(tenant.voices.map((v) => [v.id, v]));
  const order = [];
  const visit = (voice) => {
    if (order.includes(voice)) return;
    for (const childId of voice.subagents?.childVoices ?? []) visit(byId.get(childId));
    order.push(voice);
  };
  tenant.voices.forEach(visit);

  const agentIds = {};
  for (const voice of order) {
    const reachable = [];
    for (const server of voice.servers) reachable.push(...(await mountedToolKeys(origin, headers, server, voice.deny[server] ?? [])));
    const mounted = offeredToolKeys(tenant, voice, reachable);
    const eager = mounted.filter((t) => voice.eager.includes(t) || autoEagerKeys(voice).includes(t));
    const body = {
      name: textIn(tenant, voice.label),
      description: textIn(tenant, voice.description),
      ...agentModelFields(tenant, voice, { maxContextTokens: tenant.models.defaults.maxContextTokens, maxOutputTokens: tenant.models.defaults.maxOutputTokens }),
      instructions: `Fixture prompt for the ${voice.id} voice.`,
      tools: agentToolKeys(voice, mounted),
      tool_options: Object.fromEntries(mounted.filter((t) => !eager.includes(t)).map((t) => [t, { defer_loading: true }])),
      ...(voice.subagents
        ? { subagents: { enabled: true, allowSelf: voice.subagents.allowSelf, agent_ids: voice.subagents.childVoices.map((c) => agentIds[c]) } }
        : {}),
    };
    const res = await fetch(`${origin}/api/agents`, { method: "POST", headers: { ...headers, ...SYNC_HEADERS }, body: JSON.stringify(body) });
    if (!res.ok) throw new BootFailure(`creating the ${voice.id} agent answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    agentIds[voice.id] = (await res.json()).id;
  }
  return agentIds;
}

/**
 * Boots the throwaway stack, builds the user and the agents, and hands back what a scenario
 * run needs. The caller MUST call `stop()` (a `finally`): it removes the project, its volumes
 * and the run directory.
 *
 * `extraEnv` is appended to the head's env file, for a render that needs a service the stack does not boot (the browser panel's live
 * service, answered by a stand-in on the double's loopback).
 *
 * `fixture` is the tenant file to boot, `people` are further accounts to register (beside the owner). `extend` adds what a run needs
 * beyond the double: it is called once the tenant and its stand-in credential files exist and before compose is asked anything, with
 * `{ project, runDir, stateDir, tenantDir, clientsDir, tenant, base, identityDir }`, and answers `{ secrets, overlay, services, cleanup }`: lines
 * appended to the head's `secrets.env`, one more compose file, the services of it to start, and what `stop()` also undoes, after the
 * containers are gone (also when the start fails or is interrupted).
 *
 * Returns `{ origin, project, creds, credsFile, agentsFile, agentIds, tenant, double, people, headers, compose, stop }`.
 * `people` maps each extra email to `{ creds, headers }`; `compose(args)` runs `docker compose` on the project.
 * `credsFile` and `agentsFile` are in the shape `client.mjs` reads (`LIBRECHAT_CREDS`,
 * `VERA_AGENTS_JSON`), so the existing client drives this head unchanged.
 */
export async function startDetStack({ base = defaultBaseImage(), apiPort = DET_API_PORT, keep = false, extraEnv = {}, fixture = join(DOUBLE_DIR, "tenant.det.yaml"), people = [], extend = null } = {}) {
  assertPortIsFree(apiPort);
  const probe = sh("docker", ["image", "inspect", "-f", "{{.Id}}", base], { capture: true, allowFail: true });
  if (probe.status !== 0) {
    throw new BootFailure(`base image ${base} is not in this daemon: build it with node deploy/fork/base-image.mjs or pass --base`);
  }
  const revision = sh("docker", ["image", "inspect", "-f", `{{index .Config.Labels "${REVISION_LABEL}"}}`, base], { capture: true }).stdout.trim();
  assertBaseMatchesSource({ base, revision, source: readForkSourceTree() });

  const runId = randomUUID().slice(0, 8);
  const project = `vera-det-${runId}`;
  const runDir = join(homedir(), ".cache", "tmp", `vera-det-${runId}`);
  const stateDir = join(runDir, "state");
  const dataDir = join(runDir, "data");
  const origin = `http://127.0.0.1:${apiPort}`;
  const mongoUri = "mongodb://mongodb:27017/LibreChat";
  const meiliUrl = "http://meilisearch:7700";
  const composeArgs = [
    "compose", "-p", project, "--project-directory", stateDir,
    "-f", join(REPO_ROOT, "deploy", "compose", "compose.yml"),
    "-f", join(runDir, "compose.ci.yml"),
    "-f", join(runDir, "compose.double.yml"),
    "--env-file", join(stateDir, "compose.env"),
  ];
  let started = false;
  let cleanup = null;

  // Idempotent, and also run on SIGINT/SIGTERM: a cancelled or timed-out job would otherwise
  // kill node before the caller's `finally`, leaving the compose project and the run
  // directory (Mongo and Meilisearch data) behind. The handlers go away with the stack.
  let stopped = false;
  const onSignal = (signal) => {
    stop();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (started) sh("docker", [...composeArgs, "down", "-v", "--remove-orphans", "--timeout", "20"], { allowFail: true });
    cleanup?.();
    if (!keep) removeRunDir(runDir, base);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const tenantDir = join(runDir, "tenant");
    materializeTenantDir({ fixturePath: fixture, tenantDir });
    const tenant = loadTenant(tenantDir);
    mkdirSync(stateDir, { recursive: true });

    // The head's Anthropic client is pointed at the model double: the SDK's own reverse-proxy variable, which the template does not carry.
    const envText = patchEnv(renderEnv(tenant), { origin, mongoUri, meiliUrl }).replace(/^ALLOW_REGISTRATION=.*$/m, "ALLOW_REGISTRATION=true")
      + `\nANTHROPIC_REVERSE_PROXY=http://127.0.0.1:${DOUBLE_PORT}`
      + Object.entries(extraEnv).map(([key, value]) => `\n${key}=${value}`).join("");
    writeFileSync(join(stateDir, "librechat.env"), envText);
    writeFileSync(join(stateDir, "librechat.yaml"), patchLibrechatYaml(renderLibrechat(tenant, { subscriptionProxyPort: subscriptionProxyPort() }), { origin, keepServers: true, withoutMemory: true }));
    writeStandInSecrets(stateDir, tenant);
    writeFileSync(join(stateDir, "image"), `${base}\n`);
    // compose.env as the compose installation writes it (ci-boot does the same): the installation's lines, the head's
    // port among them, come from `composeProfileLines` against stand-in credential files; only the paths are throwaway.
    const { env: installEnv, ...where } = composeWhere({ runDir, tenantDir });
    writeStandInCredentialFiles(where.clientsDir, tenant);
    // The keys the head signs identities with, where compose mounts them from; a `extend` whose services check them takes a copy of the directory.
    const config = configHome(installEnv, where.home);
    standInIdentityKeys(tenant.id, config);
    const stack = composeProfileLines(tenant, { ...where, env: installEnv, values: serviceValues(tenant, where), outDir: stateDir, data: dataDir });
    writeFileSync(
      join(stateDir, "compose.env"),
      composeEnvContent(tenant, { outDir: stateDir, repoRoot: REPO_ROOT, image: base, data: dataDir, pushState: join(dataDir, "push"), stack }),
    );
    prepareBindMounts(dataDir);
    writeFileSync(
      join(runDir, "compose.ci.yml"),
      composeOverlayYaml({
        project,
        apiPort,
        stamp: { commit: base, branch: `det-${runId}`, date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), mongoUri, meiliUrl },
      }),
    );
    writeFileSync(
      join(runDir, "compose.double.yml"),
      doubleOverlayYaml({
        project,
        image: base,
        aimockDir: realpathSync(join(REPO_ROOT, "node_modules", "@copilotkit", "aimock")),
        doubleDir: DOUBLE_DIR,
      }),
    );

    let extra = { secrets: [], overlay: null, services: [] };
    if (extend) {
      extra = { ...extra, ...(await extend({ project, runDir, stateDir, tenantDir, clientsDir: where.clientsDir, tenant, base, identityDir: join(config, "identity") })) };
      cleanup = extra.cleanup ?? null;
      appendFileSync(join(stateDir, "secrets.env"), extra.secrets.map((line) => `${line}\n`).join(""));
      if (extra.overlay) {
        writeFileSync(join(runDir, "compose.extra.yml"), extra.overlay);
        composeArgs.splice(composeArgs.indexOf("--env-file"), 0, "-f", join(runDir, "compose.extra.yml"));
      }
    }

    const resolved = parseYaml(sh("docker", [...composeArgs, "config"], { capture: true }).stdout.replace(/^#.*\n/gm, ""));
    assertOverlayApplied(resolved, { apiPort, project, mongoUri, meiliUrl });
    assertDoubleWiring(resolved, { envText });
    log(`compose project ${project} resolves with the boot overlay and the double applied`);

    started = true;
    // The services the boot job starts plus the double: compose.env turns on the installation's profiles, whose other
    // services (and their images) this tier never needs.
    sh("docker", [...composeArgs, "up", "-d", ...BOOTED_SERVICES, "aimock", ...extra.services]);
    try {
      await waitForHealth(`${origin}/health`, HEALTH_TIMEOUT_MS);
    } catch (err) {
      sh("docker", [...composeArgs, "ps", "-a"], { allowFail: true });
      sh("docker", [...composeArgs, "logs", "--tail", "60", "api", "aimock", ...extra.services], { allowFail: true });
      throw err;
    }

    // The run's user is the tenant's owner (`access.owner`): a browser profile belongs to its owner and is reached by them alone, so the
    // scenarios that drive one (`browser-work` in `double/tenant.det.yaml`) need the owner's own login. The database is throwaway.
    const { creds, headers } = await newPerson(origin, tenant.access.owner, "double");
    const registered = {};
    for (const email of people) registered[email] = await newPerson(origin, email, email.split("@")[0]);
    const agentIds = await createAgents(origin, headers, tenant);
    await waitForChatReady(origin, headers);

    const credsFile = join(runDir, "first-login");
    const agentsFile = join(runDir, "agents.json");
    writeFileSync(credsFile, `email: ${creds.email}\npass: ${creds.pass}\n`, { mode: 0o600 });
    writeFileSync(agentsFile, `${JSON.stringify(agentIds, null, 2)}\n`);
    log(`stack ready at ${origin}: ${Object.entries(agentIds).map(([v, id]) => `${v}=${id}`).join(", ")}`);

    /** Asks the double over loopback from inside its own namespace (`docker exec`), the only
     * door in: it publishes nothing. `fetch` runs under the base image's node. */
    const askDouble = (path, method = "GET") =>
      JSON.parse(
        sh(
          "docker",
          ["exec", `${project}-aimock`, "node", "-e",
            `fetch("http://127.0.0.1:${DOUBLE_PORT}${path}",{method:"${method}"}).then(r=>r.text()).then(t=>process.stdout.write(t))`],
          { capture: true },
        ).stdout,
      );
    const double = {
      /** Every request the model double served, in order (aimock's own journal). */
      journal: () => askDouble("/__aimock/journal?limit=1000"),
      /** Every `tools/call` the MCP double executed, in order. */
      mcpCalls: () => askDouble("/__double/mcp-calls"),
      resetMcpCalls: () => askDouble("/__double/mcp-calls", "DELETE"),
    };

    const compose = (args, options) => sh("docker", [...composeArgs, ...args], options);
    return { origin, project, creds, headers, credsFile, agentsFile, agentIds, tenant, double, people: registered, runDir, clientsDir: where.clientsDir, compose, stop };
  } catch (err) {
    stop();
    throw err;
  }
}
