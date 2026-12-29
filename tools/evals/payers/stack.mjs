// The stack of the payer scenarios: the deterministic tier's head and doubles (`tools/det-stack.mjs`) with `features.settings` and
// `features.subscriptionProxy` on, plus the services that spend for a person (Settings, skills, projects, websearch), the secrets broker the
// last three ask for the providers' keys, the proxy double and one idle container the runner acts from. All of them share the api
// container's network namespace, so every address is loopback and nothing is published for them.
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { resolveCredentialPath, credentialRootFor, CREDENTIAL_ENV_ALIASES } from "../../../src/render/render-env.mjs";
import { ASK_KEY_FILE_ENV } from "../../../src/secrets/asked-reader.mjs";
import { ASKING_SERVICES } from "../../../src/secrets/asked-names.mjs";
import { ASK_KEYS_DIR_ENV, BROKER_KEY_FILE_ENV, askKeyFile, askKeysDir, brokerKeyFile, ensureAskKey, ensureBrokerKey } from "../../../src/secrets/broker-key.mjs";
import { API_KEY_FILE, MANAGEMENT_KEY_FILE, accountPrefix, poolNote } from "../../../src/providers/subscription-proxy.mjs";
import { MEMORY_GATE_KEY_FILE } from "../../../src/services/memory-gate/gate-key.mjs";
import { readSigningKey, signingKeyFile } from "../../../src/secrets/identity-key.mjs";
import { renderLibrechat } from "../../../src/render/render-librechat.mjs";
import { REPO_ROOT, patchLibrechatYaml, sh, waitForHealth } from "../../ci-boot.mjs";
import { startDetStack, waitForChatReady } from "../../det-stack.mjs";
import { SYNC_HEADERS } from "../../../src/shared/head-agents.mjs";

export const PAYERS_DIR = join(REPO_ROOT, "tools", "evals", "payers");
export const PROXY_PORT = 4411;
const MODEL_URL = "http://127.0.0.1:4410";

/** The five people, by what each may spend. */
export const PEOPLE = {
  claude: "claude@double.invalid",
  chatgpt: "chatgpt@double.invalid",
  both: "both@double.invalid",
  key: "key@double.invalid",
  nothing: "nothing@double.invalid",
};
/** The accounts of the subscription proxy: which person each is given to. */
export const ACCOUNTS = [
  { id: "claude-solo", service: "claude", person: "claude" },
  { id: "chatgpt-solo", service: "codex", person: "chatgpt" },
  { id: "claude-both", service: "claude", person: "both" },
  { id: "chatgpt-both", service: "codex", person: "both" },
];

const IN = "/run/vera";
/** The containers this stack adds: their own names, so none merges with a service of `compose.yml`. */
export const SERVICES = ["payers-tools", "payers-front", "payers-proxy", "payers-settings", "payers-broker", "payers-skills", "payers-projects", "payers-websearch"];

/** The compose file layered on the boot's and the double's: the services the jobs are done by. */
export function payersOverlay({ project, runDir, tenantDir, clientsDir, uid, keys, tools, settingsPort }) {
  // The Settings service listens here; the proxy double answers on the tenant's own port in front of it (`proxy-double.mjs`).
  const behind = settingsPort + 10;
  const node = (name, script, args = [], env = {}) => ({
    image: tools,
    pull_policy: "never",
    container_name: `${project}-${name}`,
    network_mode: "service:api",
    user: uid,
    init: true,
    working_dir: "/repo",
    entrypoint: ["node", script, ...args],
    command: [],
    restart: "no",
    mem_limit: "256m",
    environment: {
      HOME: "/tmp",
      VERA_TENANT: "evalpayers",
      VERA_TENANT_DIR: `${IN}/tenant`,
      VERA_CLIENTS_DIR: `${IN}/clients`,
      VERA_CONFIG_HOME: `${IN}/config`,
      VERA_STATE_DIR: `${IN}/state/${name}`,
      VERA_DATA: `${IN}/data`,
      VERA_IDENTITY_KEY_FILE: `${IN}/identity.key`,
      VERA_SUBSCRIPTION_PROXY_PORT: String(PROXY_PORT),
      VERA_AGENTS_FILE: `${IN}/agents.json`,
      VERA_MONGO_URI: "mongodb://mongodb:27017/LibreChat",
      ...env,
    },
    volumes: [
      `${REPO_ROOT}:/repo:ro`,
      `${realpathSync(join(REPO_ROOT, "node_modules"))}:/repo/node_modules:ro`,
      `${tenantDir}:${IN}/tenant`,
      `${clientsDir}:${IN}/clients`,
      `${join(runDir, "payers")}:${IN}`,
    ],
  });
  // A service that asks the broker for keys is mounted with its own key to it, as in `compose.yml`.
  const spender = (name, env = {}) => node(`payers-${name}`, `/repo/src/services/${name}/server.mjs`, ["--tenant", "evalpayers"], { ...(Object.hasOwn(ASKING_SERVICES, name) && { [ASK_KEY_FILE_ENV]: askKeyFile(IN, name) }), ...env });
  const services = {
    // The double's fixtures for these scenarios, and the head's background timers shortened (`fast-ticks.mjs`).
    aimock: { command: ["--config", "aimock.payers.json"] },
    // `compose.yml` sets `NODE_OPTIONS` itself, so it is restated here with the preload added.
    api: {
      volumes: [`${join(PAYERS_DIR, "fast-ticks.mjs")}:/payers/fast-ticks.mjs:ro`],
      environment: { NODE_OPTIONS: "--max-old-space-size=1280 --import=/payers/fast-ticks.mjs", PAYERS_TICKS: "300000" },
    },
    // An installation's services reach the head on 3080, where the front forwards to it; here the head itself listens on 3081.
    "payers-front": {
      image: tools,
      pull_policy: "never",
      container_name: `${project}-payers-front`,
      network_mode: "service:api",
      user: uid,
      init: true,
      entrypoint: ["node", "-e", 'const net = require("node:net"); net.createServer((c) => { const h = net.connect(3081, "127.0.0.1"); c.on("error", () => h.destroy()); h.on("error", () => c.destroy()); c.pipe(h).pipe(c); }).listen(3080, "127.0.0.1")'],
      command: [],
      restart: "no",
      mem_limit: "128m",
    },
    "payers-tools": {
      image: tools,
      pull_policy: "never",
      container_name: `${project}-payers-tools`,
      network_mode: "service:api",
      user: uid,
      init: true,
      entrypoint: ["node", "-e", "setInterval(() => {}, 1 << 30)"],
      command: [],
      restart: "no",
      mem_limit: "256m",
      volumes: [`${REPO_ROOT}:/repo:ro`, `${realpathSync(join(REPO_ROOT, "node_modules"))}:/repo/node_modules:ro`, `${join(runDir, "payers")}:${IN}`, `${tenantDir}:${IN}/tenant`, `${clientsDir}:${IN}/clients`],
    },
    "payers-proxy": node("payers-proxy", "/repo/tools/evals/payers/proxy-double.mjs", [], {
      PROXY_PORT: String(PROXY_PORT),
      MANAGEMENT_KEY: keys.management,
      CLIENT_KEY: keys.client,
      KEY_API_KEY: keys.keyApi,
      MODEL_URL,
      SETTINGS_FRONT_PORT: String(settingsPort),
      SETTINGS_URL: `http://127.0.0.1:${behind}`,
    }),
    "payers-settings": node("payers-settings", "/repo/src/services/settings/service.mjs", ["--tenant", "evalpayers"], { SETTINGS_PORT: String(behind) }),
    "payers-broker": node("payers-broker", "/repo/src/services/secrets-broker/service.mjs", ["--tenant", "evalpayers"], { [BROKER_KEY_FILE_ENV]: brokerKeyFile(IN), [ASK_KEYS_DIR_ENV]: askKeysDir(IN) }),
    "payers-skills": spender("skills"),
    "payers-projects": spender("projects", { NODE_OPTIONS: "--import=/repo/tools/evals/payers/fast-ticks.mjs", PAYERS_TICKS: "120000" }),
    "payers-websearch": spender("websearch"),
  };
  return stringifyYaml({ services });
}

/** What the head and the services of the run share: the identity key, the proxy's two keys and every credential the tenant names. */
function prepare({ runDir, clientsDir, tenant, identityDir }) {
  const dir = join(runDir, "payers");
  for (const sub of ["config", "state"]) mkdirSync(join(dir, sub), { recursive: true });
  // The broker's keys, which `veractl render` makes on an installation.
  ensureBrokerKey(dir);
  for (const service of Object.keys(ASKING_SERVICES)) ensureAskKey(dir, service);
  const identity = randomBytes(32).toString("hex");
  writeFileSync(join(dir, "identity.key"), `${identity}\n`, { mode: 0o600 });
  chmodSync(join(dir, "identity.key"), 0o600);
  // The head's key pairs, where the services of the run look for them (their VERA_CONFIG_HOME).
  cpSync(identityDir, join(dir, "config", "identity"), { recursive: true });
  const head = { ...readSigningKey(signingKeyFile(tenant.id, "head", join(dir, "config"))), tenant: tenant.id };
  const root = credentialRootFor(tenant, clientsDir);
  mkdirSync(root, { recursive: true });
  const management = randomBytes(32).toString("hex");
  const client = randomBytes(32).toString("hex");
  writeFileSync(join(root, MANAGEMENT_KEY_FILE), `${management}\n`, { mode: 0o600 });
  writeFileSync(join(root, API_KEY_FILE), `${client}\n`, { mode: 0o600 });
  const gate = randomBytes(32).toString("hex");
  writeFileSync(join(root, MEMORY_GATE_KEY_FILE), `${gate}\n`, { mode: 0o600 });
  const credentials = Object.entries(tenant.credentials).map(([ref, value]) => [ref, readFileSync(resolveCredentialPath(clientsDir, tenant, value), "utf8").trim()]);
  return {
    identity,
    head,
    gate,
    credentials: Object.fromEntries(credentials),
    keys: { management, client, keyApi: Object.fromEntries(credentials).LLM_API_KEY },
    secrets: [`VERA_IDENTITY_KEY=${identity}`, `SUBSCRIPTION_PROXY_API_KEY=${client}`, `MEMORY_GATE_KEY=${gate}`, ...credentials.map(([ref, value]) => `${CREDENTIAL_ENV_ALIASES[ref] ?? ref}=${value}`)],
  };
}

/**
 * Boots the stack, signs the five people up, gives each their accounts and hands the runner its doors in:
 * `inside(url, options)` sends a request from inside the api container's namespace, `mongo(js)` runs a mongosh expression.
 */
export async function startPayerStack({ base, apiPort, keep = false } = {}) {
  process.env.VERA_SUBSCRIPTION_PROXY_PORT = String(PROXY_PORT);
  let prepared;
  const stack = await startDetStack({
    base,
    apiPort,
    keep,
    fixture: join(PAYERS_DIR, "tenant.payers.yaml"),
    people: Object.values(PEOPLE),
    // Six accounts in one run: the head's registration and sign-in limits are for strangers on the internet.
    extraEnv: { REGISTER_MAX: "100", LOGIN_MAX: "100" },
    extend: (context) => {
      prepared = prepare(context);
      // The base image's node with git, which the skills and projects stores are kept in.
      const tools = `${context.project}-tools`;
      const dir = join(context.runDir, "payers", "tools");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "Dockerfile"), `FROM ${context.base}\nUSER root\nRUN apk add --no-cache git\n`);
      sh("docker", ["build", "-q", "-t", tools, dir]);
      return {
        secrets: prepared.secrets,
        overlay: payersOverlay({ ...context, uid: `${process.getuid()}:${process.getgid()}`, keys: prepared.keys, tools, settingsPort: context.tenant.settings.port }),
        services: SERVICES,
        cleanup: () => sh("docker", ["image", "rm", "-f", tools], { allowFail: true, capture: true }),
      };
    },
  });
  try {
    const { project, runDir } = stack;
    writeFileSync(join(runDir, "payers", "agents.json"), `${JSON.stringify(stack.agentIds)}\n`);
    // The head knows a voice by its agent's id, which it learns from the rendered `librechat.yaml`, as after `sync-agents`: render
    // again with the ids and restart it, and with it the containers that share its network namespace.
    writeFileSync(join(runDir, "state", "librechat.yaml"), patchLibrechatYaml(renderLibrechat(stack.tenant, { agentIds: stack.agentIds, subscriptionProxyPort: PROXY_PORT }), { origin: stack.origin, keepServers: true, withoutMemory: true }));
    stack.compose(["restart", "api"], { capture: true });
    stack.compose(["restart", "aimock", ...SERVICES], { capture: true });
    await waitForHealth(`${stack.origin}/health`, 180_000);
    await waitForChatReady(stack.origin, stack.headers);

    /** `fetch` from the tools container: `{ status, text }`. */
    const inside = (url, { method = "GET", headers = {}, body } = {}) => {
      const out = stack.compose(
        ["exec", "-T", "payers-tools", "node", "-e",
          "const [url, init] = JSON.parse(process.argv[1]); fetch(url, init).then(async (r) => process.stdout.write(JSON.stringify({ status: r.status, text: await r.text() })), (e) => process.stdout.write(JSON.stringify({ status: 0, text: String(e.cause?.message ?? e.message) })))",
          JSON.stringify([url, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }])],
        { capture: true },
      );
      return JSON.parse(out.stdout);
    };
    const double = (path, options) => {
      const { status, text } = inside(`http://127.0.0.1:${PROXY_PORT}/__double${path}`, options);
      if (status !== 200) throw new Error(`the proxy double answered ${status} to ${path}: ${text}`);
      return JSON.parse(text);
    };
    const mongo = (js) => {
      const out = stack.compose(["exec", "-T", "mongodb", "mongosh", "--quiet", "LibreChat", "--eval", `JSON.stringify((${js}))`], { capture: true });
      return JSON.parse(out.stdout.trim().split("\n").at(-1));
    };

    // The agents are the owner's; the members see them through their head role, as `sync-agents` shares a voice.
    for (const id of Object.values(stack.agentIds)) {
      const agent = await (await fetch(`${stack.origin}/api/agents/${id}`, { headers: stack.headers })).json();
      const res = await fetch(`${stack.origin}/api/permissions/agent/${agent._id}`, { method: "PUT", headers: { ...stack.headers, ...SYNC_HEADERS }, body: JSON.stringify({ updated: [{ type: "role", id: "USER", accessRoleId: "agent_viewer" }], removed: [], public: false }) });
      if (!res.ok) throw new Error(`sharing an agent answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }

    const people = {};
    for (const [kind, email] of Object.entries(PEOPLE)) {
      const { headers, creds } = stack.people[email];
      const me = await (await fetch(`${stack.origin}/api/user`, { headers })).json();
      people[kind] = { email, id: me.id ?? me._id, headers, creds };
    }
    for (const account of ACCOUNTS) {
      const person = people[account.person];
      const note = poolNote({ uid: person.id, email: person.email, grants: [{ who: person.email, models: ["*"] }] });
      const { name } = double("/accounts", { method: "POST", headers: { "content-type": "application/json" }, body: { provider: account.service, email: `${account.id}@example.com`, note } });
      account.name = name;
      // What the head sends the proxy in front of the model, for a call on this account.
      account.prefix = accountPrefix(prepared.identity, name);
    }
    return { ...stack, head: prepared.head, gate: prepared.gate, credentials: prepared.credentials, inside, proxy: double, mongo, people, accounts: ACCOUNTS };
  } catch (error) {
    stack.stop();
    throw error;
  }
}
