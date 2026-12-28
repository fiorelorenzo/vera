// The tenant an install starts from. `veractl install` asks a handful of questions
// (domain, how the head is reached, the model, the first admin) and this turns the answers into
// the tenant directory (`tenant.yaml`, prompts, legal stubs, a mark) and the list of credentials
// the tenant names, which `secrets.mjs` then generates. Everything else about the deployment is a
// setting the admin changes later from the head's Settings area; nothing here is a decision the
// product makes for them that they cannot take back.
//
// Pure: no filesystem, no network, no randomness (a secret is a name and a recipe here, never a
// value). The result is validated by `TenantSchema` in the tests, so a schema change that this
// file no longer satisfies fails there rather than at somebody's first install.
import { stringify } from "yaml";
import { ARTIFACTS_CREDENTIAL, ARTIFACTS_WRITE_TOOLS, DEFAULT_PLANNING_PORT, FEATURE_KEYS, OIDC_CREDENTIAL_REFS, OIDC_PROVIDERS, OIDC_SESSION_SECRET_REF, WORKSPACE_CREDENTIAL } from "../tenant/tenant.mjs";
import { MEMORY_GATE_PORT } from "../services/memory-gate/gate-key.mjs";
import { acmeAddressProblem, isPrivateAddress, isProxyRange, listenAddresses } from "../tenant/compose-profile.mjs";
import { isAnthropicBedrockModel } from "../providers/bedrock-invoke.mjs";

export const INGRESS_KINDS = ["acme", "internal", "private", "none"];
export const FEATURE_PRESETS = ["minimal", "standard", "full"];
/** The kinds of provider an installation can start on; every other is added from Settings. */
export const START_PROVIDERS = ["anthropic", "bedrock", "openai-compatible"];

/** The user id every inbox sender carries until the first admin exists and the install learns theirs. */
export const PLACEHOLDER_USER_ID = "000000000000000000000000";

const ID = /^[a-z][a-z0-9-]{0,30}$/;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * What an install asks for, with the neutral default of each optional answer.
 *
 * @typedef {Object} Answers
 * @property {string} [id] - the tenant id; names directories, containers and the image.
 * @property {string} [persona] - Vera's name.
 * @property {string} domain - the hostname the head is served on.
 * @property {string} [locale] - BCP 47, one of the languages the head ships.
 * @property {{ kind: "acme"|"internal"|"private"|"none", email?: string, address?: string | string[], port?: number, trustedProxies?: string[], appsHost?: string }} [ingress]
 * @property {string} [anthropicBaseUrl] - an Anthropic-compatible endpoint in front of the model (a proxy, a test double); the key itself is a credential, never an answer stored here.
 * @property {"minimal"|"standard"|"full"} [features]
 * @property {false} [memory] - `false`: the preset with memory off (no Hindsight, no memory gate); omitted, the preset decides.
 * @property {boolean} [offline] - the host reaches no internet: what only the internet can answer is not checked.
 * @property {string[]} [browserEgress] - hosts the chat voice's browser may reach (only with `full`); empty means none until the admin lists some.
 * @property {{ kind: "oidc", provider: "google"|"entra"|"generic", issuer?: string, tenantId?: string, allowedDomains: string[], joinPolicy?: "domain"|"roster", label?: string }} [auth] - company sign-in; omitted, `email-only` (the first admin gets a password).
 * @property {{ kind: "anthropic"|"bedrock"|"openai-compatible", region?: string, baseURL?: string, residency?: "eu" }} [provider] - the provider the installation starts on; omitted, `anthropic`.
 * @property {string} [chatModel] - the model id of the chat voice (default claude-opus-5; no default on another provider than anthropic).
 * @property {string} [titlesModel] - the cheaper model id titles and the memory agent use (default claude-sonnet-5; on another provider, the chat model).
 * @property {number} [maxContextTokens] - `models.defaults` (default 200000, 128000 on openai-compatible).
 * @property {number} [maxOutputTokens] - `models.defaults` (default 32000, 16000 on openai-compatible).
 * @property {string} [adminUserId] - the head user the services post as; the placeholder until the admin exists.
 * @property {string} adminEmail - the first admin's sign-in: the installation's owner (`access.owner`).
 */

/** Every problem with the answers, each one sentence naming the answer. Empty when they are usable. */
export function checkAnswers(a) {
  const problems = [];
  if (a.id !== undefined && !ID.test(a.id)) problems.push(`the tenant id "${a.id}" must be lowercase letters, digits and hyphens, starting with a letter (31 characters at most)`);
  if (typeof a.domain !== "string" || !HOSTNAME.test(a.domain)) problems.push(`the domain "${a.domain ?? ""}" is not a hostname (for example vera.example.com)`);
  const ingress = a.ingress ?? { kind: "acme" };
  if (!INGRESS_KINDS.includes(ingress.kind)) problems.push(`the access kind "${ingress.kind}" is not one of ${INGRESS_KINDS.join(", ")}`);
  if (ingress.email !== undefined && !EMAIL.test(ingress.email)) problems.push(`the certificate contact "${ingress.email}" is not an email address`);
  if (ingress.appsHost !== undefined) {
    if (!HOSTNAME.test(ingress.appsHost) || ingress.appsHost.toLowerCase() === String(a.domain).toLowerCase()) problems.push(`the apps host "${ingress.appsHost}" is not a hostname other than the domain (for example apps.vera.example.com)`);
  }
  if (ingress.email !== undefined && ingress.kind !== "acme") problems.push(`a certificate contact only makes sense with access kind acme (it is ${ingress.kind})`);
  if (ingress.kind === "private") {
    if (!isPrivateAddress(ingress.address ?? "")) problems.push(`access kind private needs a private address of this machine to listen on (--listen-address), not "${ingress.address ?? ""}"`);
    if (!ingress.trustedProxies?.length) problems.push("access kind private needs the load balancer's address ranges (--trusted-proxy, repeatable)");
    for (const range of ingress.trustedProxies ?? []) if (!isProxyRange(range)) problems.push(`the trusted proxy "${range}" is not a range such as 10.0.0.0/24`);
    if (ingress.port !== undefined && !(Number.isInteger(ingress.port) && ingress.port > 0 && ingress.port < 65536)) problems.push(`the port "${ingress.port}" is not a port`);
  } else {
    if (ingress.port !== undefined || ingress.trustedProxies !== undefined) problems.push(`--listen-port and --trusted-proxy only make sense with access kind private (it is ${ingress.kind})`);
    if (ingress.address !== undefined && ingress.kind !== "acme") problems.push(`--listen-address only makes sense with access kind acme or private (it is ${ingress.kind})`);
    else if (ingress.address !== undefined) {
      const addresses = listenAddresses(ingress);
      const problem = addresses.length > 2 ? "--listen-address takes one address, or one IPv4 and one IPv6" : acmeAddressProblem(addresses);
      if (problem) problems.push(`--listen-address: ${problem}`);
    }
  }
  if (a.anthropicBaseUrl !== undefined) {
    try {
      if (!["http:", "https:"].includes(new URL(a.anthropicBaseUrl).protocol)) throw new Error();
    } catch {
      problems.push(`the Anthropic address "${a.anthropicBaseUrl}" is not an http or https URL`);
    }
  }
  if (a.features !== undefined && !FEATURE_PRESETS.includes(a.features)) problems.push(`the feature preset "${a.features}" is not one of ${FEATURE_PRESETS.join(", ")}`);
  problems.push(...checkProviderAnswers(a));
  for (const host of a.browserEgress ?? []) if (!HOSTNAME.test(host.replace(/^\*\./, ""))) problems.push(`the browser host "${host}" is not a hostname or *.suffix`);
  if (a.auth !== undefined) problems.push(...checkAuthAnswers(a.auth, a.adminEmail));
  return problems;
}

/** Every problem with the provider the installation starts on: what its kind needs, and what belongs to another kind. */
function checkProviderAnswers(a) {
  const p = a.provider ?? { kind: "anthropic" };
  const problems = [];
  if (!START_PROVIDERS.includes(p.kind)) return [`the provider "${p.kind}" is not one of ${START_PROVIDERS.join(", ")} (others are added from Settings)`];
  if (p.region !== undefined && p.kind !== "bedrock") problems.push("--region belongs to --provider bedrock");
  if (p.residency !== undefined && p.kind !== "bedrock") problems.push("--residency belongs to --provider bedrock");
  if (p.residency !== undefined && p.residency !== "eu") problems.push(`--residency ${p.residency}: the one there is, is eu`);
  if (p.baseURL !== undefined && p.kind !== "openai-compatible") problems.push("--base-url belongs to --provider openai-compatible (an Anthropic-compatible one is --anthropic-base-url)");
  for (const [option, value] of [["--max-context-tokens", a.maxContextTokens], ["--max-output-tokens", a.maxOutputTokens]]) {
    if (value !== undefined && !(Number.isInteger(value) && value > 0)) problems.push(`${option} takes a whole number of tokens`);
  }
  if (p.kind === "anthropic") return problems;
  if (a.anthropicBaseUrl !== undefined) problems.push(`--anthropic-base-url belongs to --provider anthropic (it is ${p.kind})`);
  if (!a.chatModel) problems.push(`--provider ${p.kind} needs --chat-model: the ${p.kind === "bedrock" ? "model or inference profile id" : "model the endpoint serves"}`);
  const small = a.titlesModel ?? a.chatModel;
  const memory = presetFeatures(a.features ?? "standard").memory && a.memory !== false;
  if (p.kind === "bedrock") {
    if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(p.region ?? "")) problems.push(`--provider bedrock needs --region, an AWS region such as eu-central-1, not "${p.region ?? ""}"`);
    if (memory && small && !isAnthropicBedrockModel(small)) problems.push(`memory speaks to Anthropic models only on Bedrock, and "${small}" is not one: name one with --titles-model, or pass --no-memory`);
    return problems;
  }
  let url;
  try {
    url = new URL(p.baseURL);
  } catch {
    url = null;
  }
  if (!url || !["http:", "https:"].includes(url.protocol)) problems.push(`--provider openai-compatible needs --base-url, an http or https address, not "${p.baseURL ?? ""}"`);
  else if (memory && /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname)) problems.push(`memory runs on a bridge of its own and cannot reach ${url.hostname}: give the model server's address on the network, or pass --no-memory`);
  return problems;
}

/** Every problem with the sign-in answers: the provider's own fields, and that the first admin (the owner) could sign in with them. */
export function checkAuthAnswers(auth, adminEmail) {
  const problems = [];
  if (auth.kind !== "oidc") return [`the sign-in kind "${auth.kind}" is not oidc (leave it out for email and password)`];
  if (!OIDC_PROVIDERS.includes(auth.provider)) problems.push(`the sign-in provider "${auth.provider ?? ""}" is not one of ${OIDC_PROVIDERS.join(", ")}`);
  if (auth.provider === "generic") {
    if (!auth.issuer) problems.push("provider generic needs the provider's issuer address (--oidc-issuer https://idp.example.com)");
    else if (!/^https:\/\/[^\s?#]+$/.test(auth.issuer)) problems.push(`the issuer "${auth.issuer}" must be an https address without a query or a fragment`);
  } else if (auth.issuer) problems.push(`provider ${auth.provider} has a fixed issuer: --oidc-issuer belongs to provider generic`);
  if (auth.provider === "entra" && !auth.tenantId) problems.push("provider entra needs the directory (tenant) id (--oidc-tenant-id)");
  else if (auth.provider === "entra" && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(auth.tenantId)) problems.push(`the directory "${auth.tenantId}" is not a directory (tenant) id: use the GUID shown in the app's overview, since a domain makes Entra's discovery document name another issuer`);
  if (auth.provider !== "entra" && auth.tenantId) problems.push("--oidc-tenant-id belongs to provider entra");
  if (auth.joinPolicy !== undefined && auth.joinPolicy !== "domain" && auth.joinPolicy !== "roster") problems.push(`--join-policy must be roster or domain, not "${auth.joinPolicy}"`);
  const domains = auth.allowedDomains ?? [];
  if (domains.length === 0) problems.push("company sign-in needs at least one allowed email domain (--allowed-domain example.com): without one, anyone with an account at the provider could sign in");
  for (const domain of domains) if (!HOSTNAME.test(domain)) problems.push(`the allowed domain "${domain}" is not an email domain (for example example.com)`);
  if (typeof adminEmail === "string" && EMAIL.test(adminEmail) && domains.length > 0 && !domains.includes(adminEmail.trim().toLowerCase().split("@")[1])) {
    problems.push(`the first admin ${adminEmail} is the owner and signs in through the provider, so their domain must be one of the allowed domains (${domains.join(", ")})`);
  }
  return problems;
}

/** The feature flags a preset turns on; every other flag is false. */
export function presetFeatures(preset) {
  // Every flag the schema knows, off: a flag the schema gains is off here until a preset names it. `teams` is left out of a new file until it can be turned
  // on, so that the release before still loads one.
  const base = Object.fromEntries(FEATURE_KEYS.filter((flag) => flag !== "teams").map((flag) => [flag, false]));
  if (preset === "minimal") return base;
  // Memory is Hindsight, a service of the install with its database in a volume of its own, and the tenant's memory model to extract with.
  const standard = { ...base, settings: true, escalation: true, inboxPush: true, pages: true, artifacts: true, watch: true, routineNotify: true, memory: true, selfMonitor: true };
  if (preset === "standard") return standard;
  // `full`: every service that needs nothing from outside the box. The skills loop (a private git repository to push to) is left to Settings.
  return { ...standard, browser: true, browserPanel: true, budgetGuard: true, workspace: true };
}

const PORTS = { escalation: 8321, websearch: 8320, watch: 8324, pages: 8325, projects: 8335, planning: DEFAULT_PLANNING_PORT, workspace: 8330, artifacts: 8327, browser: 9391, memory: MEMORY_GATE_PORT };

/** The credentials a tenant carries, by ref: the file name each lives in and how its value is made. */
const CREDENTIAL_FILES = {
  CREDS_KEY: { file: "creds-key.secret", recipe: "hex32" },
  CREDS_IV: { file: "creds-iv.secret", recipe: "hex16" },
  JWT_SECRET: { file: "jwt-secret.secret", recipe: "hex32" },
  JWT_REFRESH_SECRET: { file: "jwt-refresh-secret.secret", recipe: "hex32" },
  TENANT_PUSH_PUBLIC_KEY: { file: "push-public-key.secret", recipe: "vapid-public" },
  INBOX_TOKEN: { file: "inbox.token", recipe: "hex32" },
  // Not written for a new install. An installation made before the coding agents left keeps these two in its tenant file, and `credentialPlan` reads their recipes.
  DISPATCH_API_KEY: { file: "dispatch.token", recipe: "hex32" },
  DISPATCH_INBOX_TOKEN: { file: "dispatch-inbox.token", recipe: "hex32" },
  WEBSEARCH_API_KEY: { file: "websearch.token", recipe: "hex32" },
  WATCH_API_KEY: { file: "watch.token", recipe: "hex32" },
  PAGES_API_KEY: { file: "pages.token", recipe: "hex32" },
  PROJECTS_API_KEY: { file: "projects.token", recipe: "hex32" },
  PLANNING_API_KEY: { file: "planning.token", recipe: "hex32" },
  CODE_READER_API_KEY: { file: "code-reader.token", recipe: "hex32" },
  [WORKSPACE_CREDENTIAL]: { file: "workspace.token", recipe: "hex32" },
  [ARTIFACTS_CREDENTIAL]: { file: "artifacts.token", recipe: "hex32" },
  SETTINGS_API_KEY: { file: "settings.token", recipe: "hex32" },
  // Hindsight's own key: the one the memory gate presents to it, and Hindsight accepts (`hindsight.env`, `HINDSIGHT_API_TENANT_API_KEY`).
  HINDSIGHT_API_KEY: { file: "hindsight.token", recipe: "hex32" },
  MONGO_PASSWORD: { file: "mongo-password.secret", recipe: "hex32" },
  // The key of an `openai-compatible` provider an installation starts on.
  MODEL_API_KEY: { file: "model-api-key.secret", recipe: "given" },
  ANTHROPIC_API_KEY: { file: "anthropic-api-key.secret", recipe: "given" },
  ANTHROPIC_ENDPOINT_URL: { file: "anthropic-endpoint.secret", recipe: "given" },
  BROWSER_TOKEN_CHAT: { file: "browser-chat.token", recipe: "derived-browser-token" },
  // Company sign-in: the OAuth client made at the provider (given, or left for Settings), and the key the head signs its sign-in session with (made here, like JWT_SECRET).
  OIDC_CLIENT_ID: { file: "oidc-client-id.secret", recipe: "given" },
  OIDC_CLIENT_SECRET: { file: "oidc-client-secret.secret", recipe: "given" },
  [OIDC_SESSION_SECRET_REF]: { file: "openid-session-secret.secret", recipe: "hex32" },
};

/** The master secret of the browser containers: a file under the credential root that is NOT a `credentials:` entry (docs/develop/servers/browser-container.md). */
export const BROWSER_MASTER_FILE = "browser-master";

// The one provider a new installation declares; more are added from Settings. `bedrock` is a name the head keeps for its own endpoint.
const PROVIDER_IDS = { anthropic: "claude", bedrock: "aws", "openai-compatible": "models" };
const PROVIDER_LABELS = { anthropic: "Claude", bedrock: "Amazon Bedrock", "openai-compatible": "Models" };

/**
 * The tenant as the object `tenant.yaml` is written from.
 * @param {Answers} answers
 */
export function buildTenant(answers, overrides = {}) {
  const problems = checkAnswers(answers);
  // `requireComplete` reports a missing admin email with the other answers; this is the guard for a caller that skips it.
  if (typeof answers.adminEmail !== "string" || !EMAIL.test(answers.adminEmail)) problems.push(`the admin email "${answers.adminEmail ?? ""}" is not an email address: the first admin is the installation's owner`);
  if (problems.length) throw new Error(`install: ${problems.join("; ")}`);
  const id = answers.id ?? "vera";
  const persona = answers.persona ?? "Vera";
  const features = { ...presetFeatures(answers.features ?? "standard"), ...(answers.memory === false ? { memory: false } : {}), ...overrides };
  const ingress = answers.ingress ?? { kind: "acme" };
  const baseUrl = answers.anthropicBaseUrl?.replace(/\/+$/, "");
  const userId = answers.adminUserId ?? PLACEHOLDER_USER_ID;
  // The model ids the head offers: whatever the endpoint behind it serves. The defaults are the ids the example tenant uses.
  const provider = answers.provider ?? { kind: "anthropic" };
  const own = provider.kind === "anthropic";
  const providerId = PROVIDER_IDS[provider.kind];
  const chatModel = answers.chatModel ?? "claude-opus-5";
  const titlesModel = answers.titlesModel ?? (own ? "claude-sonnet-5" : chatModel);
  const compatible = provider.kind === "openai-compatible";
  const credentials = {};
  const need = (ref) => { credentials[ref] = CREDENTIAL_FILES[ref].file; };
  // MONGO_PASSWORD is not a variable the head reads: it is the password of the database's one user, which the render puts in the head's connection string
  // (compose.env) and in the copies of the few services that read the database. It is a `credentials:` entry so the Settings area can show it exists and so it is
  // vault-aware like any other; the head's `secrets.env` carries it under the same name, which LibreChat ignores.
  for (const ref of ["CREDS_KEY", "CREDS_IV", "JWT_SECRET", "JWT_REFRESH_SECRET", "TENANT_PUSH_PUBLIC_KEY", "WEBSEARCH_API_KEY", "MONGO_PASSWORD"]) need(ref);

  const header = (name, port, extra = {}) => ({
    name,
    transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` },
    auth: { kind: "header", header: "Authorization", ref: `${name.toUpperCase()}_API_KEY`, scheme: "Bearer" },
    chatMenu: false,
    timeout: 60000,
    identity: id,
    ...extra,
  });
  const servers = [];
  const mounts = [];
  const mount = (server) => { servers.push(server); mounts.push(server.name); };

  // Reading the web: always on (the websearch service has no flag), the one server every voice may mount.
  // The healthcheck is a real call that needs no model and no search provider: reading one page (`web_search` would run omp, which a
  // fresh install has no key for until the person gives one).
  // A host with no internet (`answers.offline`) has no page to read: the check would fail every `doctor`, so it is left out.
  mount(header("websearch", PORTS.websearch, { timeout: 600000, ...(answers.offline ? {} : { healthcheck: { tool: "web_fetch", args: { url: "https://example.com/" } } }) }));
  if (features.settings) need("SETTINGS_API_KEY");
  if (features.codeReader) need("CODE_READER_API_KEY");
  // The handoff tools (`request_handoff`, `end_handoff`, `list_browser_profiles`): the escalation service's own server, reached with the head's key, so no credential is named.
  if (features.escalation) mount(header("escalation", PORTS.escalation, { auth: { kind: "none" } }));
  if (features.watch) { need("WATCH_API_KEY"); mount(header("watch", PORTS.watch, { healthcheck: { tool: "watch_list", args: {} } })); }
  if (features.pages) { need("PAGES_API_KEY"); mount(header("pages", PORTS.pages, { auth: { kind: "header", header: "Authorization", ref: "PAGES_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "page_list", args: {} } })); }
  if (features.projects) { need("PROJECTS_API_KEY"); mount(header("projects", PORTS.projects, { auth: { kind: "header", header: "Authorization", ref: "PROJECTS_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "list_projects", args: {} } })); }
  if (features.planning) { need("PLANNING_API_KEY"); mount(header("planning", PORTS.planning, { healthcheck: { tool: "plan_status", args: {} }, writeTools: [] })); }
  if (features.workspace) { need(WORKSPACE_CREDENTIAL); mount(header("workspace", PORTS.workspace, { timeout: 360000, auth: { kind: "header", header: "Authorization", ref: WORKSPACE_CREDENTIAL, scheme: "Bearer" }, healthcheck: { tool: "workspace_list", args: {} } })); }
  if (features.artifacts) { need(ARTIFACTS_CREDENTIAL); mount(header("artifacts", PORTS.artifacts, { auth: { kind: "header", header: "Authorization", ref: ARTIFACTS_CREDENTIAL, scheme: "Bearer" }, healthcheck: { tool: "list_artifacts", args: {} }, writeTools: [...ARTIFACTS_WRITE_TOOLS] })); }
  if (features.memory) {
    need("HINDSIGHT_API_KEY");
    for (const server of memoryServers(id)) mount(server);
  }
  if (features.browser) {
    need("BROWSER_TOKEN_CHAT");
    servers.push({
      name: "browser",
      transport: { kind: "stdio", command: "node", args: ["/app/browser-guard/mcp-shim.mjs", "--", "node", "/app/browser-guard/mcp-http-client.mjs", "--browserUrl", `http://127.0.0.1:${PORTS.browser}`], env: { BROWSER_TOKEN: "BROWSER_TOKEN_CHAT" } },
      auth: { kind: "none" },
      chatMenu: false,
      timeout: 120000,
      // The Chrome profile this mount drives is the voice's own (`containerBrowser.voices.chat`): `mountOfProfile` and a screen handoff look it up by that name.
      identity: "chat",
      owner: answers.adminEmail.trim().toLowerCase(),
    });
    mounts.push("browser");
  }

  const tenant = {
    id,
    persona: { name: persona, pronoun: "they/them", description: "A daily-driver assistant that asks instead of assuming, and gets on with the work it is given." },
    brand: {
      palette: {
        graphite: { fg: "#1f2328", bg: "#eaeef2", ring: "#1f2328", dark: { fg: "#e6edf3", bg: "#2d333b", ring: "#e6edf3" } },
        // The product's own mark: the white V on petrol, the same in light and dark.
        petrol: { fg: "#ffffff", bg: "#0f6b59", ring: "#0f6b59", dark: { fg: "#ffffff", bg: "#0f6b59", ring: "#0f6b59" } },
      },
      mark: { kind: "glyph", glyph: "check", hue: "petrol" },
      pwa: { name: persona, shortName: persona.slice(0, 12), themeColor: "#111111", backgroundColor: "#ffffff" },
    },
    domain: answers.domain,
    locale: answers.locale ?? "en-US",
    legal: { privacy: "legal/privacy.md", terms: "legal/terms.md" },
    welcome: "Hi. Ask me anything, or tell me what you would like me to remember.",
    footer: `${persona} · a daily-driver agent platform`,
    auth: answers.auth === undefined ? { kind: "email-only" } : authBlock(answers.auth),
    models: {
      ...(provider.residency ? { residency: provider.residency } : {}),
      providers: [{
        id: providerId,
        kind: provider.kind,
        ...(own && baseUrl ? { baseURL: baseUrl } : {}),
        ...(provider.kind === "bedrock" ? { region: provider.region } : {}),
        ...(compatible ? { baseURL: provider.baseURL.replace(/\/+$/, ""), credential: "MODEL_API_KEY" } : {}),
        label: PROVIDER_LABELS[provider.kind],
        models: [...new Set([chatModel, titlesModel])].map((id) => ({ id, label: id })),
      }],
      routing: { chat: `${providerId}/${chatModel}`, memoryAgent: `${providerId}/${titlesModel}` },
      titles: { language: "conversation" },
      // The cheaper model titles; research needs a provider with a native search tool, which Bedrock, a compatible endpoint and an endpoint in front of a key may not carry.
      services: {
        titles: { model: `${providerId}/${titlesModel}` },
        ...(!own || baseUrl ? {} : { research: { model: `${providerId}/${chatModel}` } }),
      },
      defaults: { maxContextTokens: answers.maxContextTokens ?? (compatible ? 128000 : 200000), maxOutputTokens: answers.maxOutputTokens ?? (compatible ? 16000 : 32000) },
    },
    servers,
    voices: [
      {
        id: "chat",
        label: persona,
        description: "The everyday agent: asks instead of assuming, and uses the tools it is given.",
        softDefault: true,
        prompt: "prompts/voice/chat.md",
        avatar: { kind: "initial", hue: "graphite" },
        model: `${providerId}/${chatModel}`,
        servers: mounts,
        deny: {},
        keep: features.memory ? memoryKeep() : {},
        eager: [],
        ceiling: 20000,
      },
    ],
    // The first admin owns the installation. `ownerUserId` is theirs in the head: known once they exist, so `veractl install` adds it then.
    // A fresh installation: nobody but an administrator connects an account of their own until given the permission (`capabilities.mjs`, `UNGATED_BEFORE`).
    access: { owner: answers.adminEmail.trim().toLowerCase(), ...(answers.adminUserId ? { ownerUserId: answers.adminUserId } : {}), ownAccounts: "by-permission" },
    features,
    credentials,
    deploy: { ingress: ingressBlock(ingress, credentials, need) },
    ...(features.inboxPush ? { inbox: { senders: [{ name: "inbox", tokenRef: "INBOX_TOKEN", userId, email: answers.adminEmail.trim().toLowerCase() }] } } : {}),
  };
  if (features.inboxPush) need("INBOX_TOKEN");
  if (baseUrl) need("ANTHROPIC_ENDPOINT_URL");
  if (features.browser) {
    tenant.containerBrowser = { secretFile: BROWSER_MASTER_FILE, voices: { chat: { port: PORTS.browser, egress: [...(answers.browserEgress ?? [])] } } };
  }
  if (own) need("ANTHROPIC_API_KEY");
  if (compatible) need("MODEL_API_KEY");
  if (answers.auth !== undefined) for (const ref of [...OIDC_CREDENTIAL_REFS, OIDC_SESSION_SECRET_REF]) need(ref);
  tenant.credentials = Object.fromEntries(Object.entries(credentials).sort(([a], [b]) => a.localeCompare(b)));
  return tenant;
}

/** The `auth` block of a tenant that signs in through a provider: only what the answers name, in the schema's order. */
function authBlock(auth) {
  return {
    kind: "oidc",
    provider: auth.provider,
    ...(auth.issuer ? { issuer: auth.issuer } : {}),
    ...(auth.tenantId ? { tenantId: auth.tenantId } : {}),
    allowedDomains: [...new Set(auth.allowedDomains.map((domain) => domain.trim().toLowerCase()))],
    joinPolicy: auth.joinPolicy ?? "roster",
    ...(auth.label ? { label: auth.label } : {}),
  };
}

// The tools of Hindsight a voice keeps, by mount: the reads, and the three that change memory (`retain`, `update_memory`, `invalidate_memory`). The rest of its
// 39 tools are definitions paid for on every message of a conversation that has the server attached (docs/develop/servers/hindsight.md).
const MEMORY_KEEP_TOOLS = ["recall", "reflect", "list_tags", "list_memories", "get_memory", "retain", "update_memory", "invalidate_memory"];
const memoryKeep = () => Object.fromEntries(["memory", "team-memory"].map((server) => [server, MEMORY_KEEP_TOOLS.map((tool) => `${tool}_mcp_${server}`)]));

/**
 * The two memory servers of a tenant with memory: the person's own archive (one bank per person: the owner's is `<id>-owner`, anyone else's `<id>-owner-<user key>`)
 * and the installation's group archive (`<id>-team`, written only through the head's approval card). The owner's name is not the tenant's id on purpose: the
 * loader refuses a group bank named like a personal one or starting with its name and a hyphen, and `<id>-team` would start with `<id>-`. Both go through the memory gate, which holds Hindsight's key and binds a caller
 * to one bank (docs/develop/servers/hindsight.md).
 */
function memoryServers(id) {
  const gate = (bank) => ({
    transport: { kind: "streamable-http", url: `http://127.0.0.1:${PORTS.memory}/mcp/${bank}/` },
    auth: { kind: "header", header: "Authorization", ref: "HINDSIGHT_API_KEY", scheme: "Bearer" },
    timeout: 60000,
    identity: bank,
  });
  return [
    { name: "memory", memory: "personal", scope: "user", ...gate(`${id}-owner`), chatMenu: true, serverInstructions: true },
    { name: "team-memory", memory: "group", scope: "install", title: "Group memory", ...gate(`${id}-team`), chatMenu: false, gateUnclassified: true, readTools: ["recall", "reflect", "list_memories", "get_memory", "list_tags"] },
  ];
}

function ingressBlock(ingress, credentials, need) {
  const block = { kind: ingress.kind };
  if (ingress.kind === "acme" && ingress.email) block.email = ingress.email;
  if (ingress.appsHost) block.appsHost = ingress.appsHost;
  if (ingress.kind === "acme" && ingress.address) block.address = ingress.address;
  if (ingress.kind === "private") Object.assign(block, { address: ingress.address, ...(ingress.port === undefined ? {} : { port: ingress.port }), trustedProxies: ingress.trustedProxies });
  return block;
}

/** The port a stdio browser mount drives (`--browserUrl http://127.0.0.1:<port>`), or null. */
function browserPortOf(server) {
  const args = server.transport?.args ?? [];
  const at = args.indexOf("--browserUrl");
  const port = at >= 0 ? Number(String(args[at + 1] ?? "").match(/:(\d+)\/?$/)?.[1]) : NaN;
  return Number.isInteger(port) ? port : null;
}

/** `{ ref: voice }` for the credentials that hold a browser voice's bearer: the `BROWSER_TOKEN` of a mount whose `--browserUrl` is that voice's port. */
function browserTokenVoices(tenant) {
  const byPort = new Map(Object.entries(tenant.containerBrowser?.voices ?? {}).map(([voice, v]) => [v.port, voice]));
  const out = {};
  for (const server of tenant.servers ?? []) {
    const ref = server.transport?.env?.BROWSER_TOKEN;
    const voice = byPort.get(browserPortOf(server));
    if (ref && voice) out[ref] = voice;
  }
  return out;
}

/**
 * `{ ref, file, recipe, profile? }` for every credential of `tenant` the installer makes or keeps, in file order. The file is the one the tenant names: a
 * tenant that came from somewhere else (a restored devbox) keeps its own file names. A `{ path }` reference lives in a directory the installer does not own and is left
 * alone. A reference the installer has no recipe for (a vendor's token, a key someone typed) is `given`: kept when its file exists, a marker for the person to
 * replace when it does not, and reported. A browser voice's bearer is derived from the master secret for that voice.
 */
export function credentialPlan(tenant) {
  const voices = browserTokenVoices(tenant);
  const plan = [];
  for (const [ref, value] of Object.entries(tenant.credentials)) {
    if (typeof value !== "string") continue;
    if (voices[ref]) plan.push({ ref, file: value, recipe: "derived-browser-token", profile: voices[ref] });
    else plan.push({ ref, file: value, recipe: CREDENTIAL_FILES[ref]?.recipe ?? "given" });
  }
  return plan;
}

const CHAT_PROMPT = `Talk like a calm colleague: two or three plain sentences, no preamble, no closing summary.
Ask one question when a decision is the person's; otherwise get on with it and say what you did.
You reach the tools this tenant mounts for the agent you are speaking as, and nothing else.
Before something leaves in the person's name (a message, a ticket comment, a shared document), show the draft and wait for a yes, unless the tool raises its own approval card that shows it: then call it and ask nothing first.
Reading and searching need no confirmation. If a task needs a surface you do not have, say which one and stop.
`;
const SURFACES = `Before anything leaves in the owner's name, or a payment is placed, show the draft and wait for a yes, unless the tool raises its own approval card that shows it: then call it and ask nothing first. In a browser, act without asking first: the guard in front of it asks for you when a click would change something.
`;
const MEMORY = `This deployment keeps no long-term memory. Do not claim to remember anything beyond the conversation in front of you.
`;
// What a voice is told of the memory this installation has (the rules of memory come from the product, `memoryRules`; this is what is true of the install).
const MEMORY_ON = `The rules above are the product's, the same for every surface. What follows is what is true of this installation: your memory is the Hindsight
service it runs, one archive for each person and one for the group.

### Two archives

- **The person's archive** (\`memory\`) holds what the agents working for them have learned: preferences, decisions, people, projects. It is one archive with no
  \`bank_id\`; every agent of the person reads and writes all of it. Memories carry tags (\`client:<name>\`,
  \`project:<repo>\`); a write by an agent that works for a client gets \`client:<name>\` automatically. To narrow a recall pass \`tags\` with \`tags_match: any\`; never filter by default.
- **The group archive** (\`team-memory\`) is what everyone on this installation shares. Read it when a question is about shared work. Writing there always shows
  the approval card and happens only on the person's tap: a "yes" typed in the chat is not a yes. Propose a group memory only for shared work (a convention, a
  decision, a contact everyone needs), never for a fact about one person. When you recall from it, say it comes from the group.

### In every agent

- At the start of every conversation, before you answer, make one \`recall\` on the person's archive whose query holds the names and the topic of their first message.
- Always retain what they ask you to remember, and what they say they want done differently from now on. Retain in their words where you can.
- When a retain succeeds, say "Saved" and nothing more. When it returns an error, say so in one line, retry once, and if the retry fails too, say it was not saved.
  Never say it was saved after an error.
- Never store a credential, a token or a password: the archive is read by every agent working for the person, for good.
`;
const LEGAL = (title, persona) => `# ${title}

This is the default text of a new installation of ${persona}. It says nothing about your data practices. Replace it with your own before other people use this deployment.
`;
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#1f2328"/></svg>\n';

/** The files of the tenant directory, by path relative to it. */
export function tenantFiles(tenant) {
  return {
    "tenant.yaml": stringify(tenant, { lineWidth: 0 }),
    "prompts/voice/chat.md": CHAT_PROMPT,
    "prompts/surfaces.md": SURFACES,
    "prompts/memory.md": tenant.features.memory ? MEMORY_ON : MEMORY,
    "legal/privacy.md": LEGAL("Privacy", tenant.persona.name),
    "legal/terms.md": LEGAL("Terms", tenant.persona.name),
    "brand/logo.svg": LOGO,
  };
}
