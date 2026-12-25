// `veractl install`'s command line, and the questions it asks for what the command line left out.
//
// A secret is never an argument (an argv is readable by every process of the machine): the model key, the
// tunnel token and the admin's password each come from a file (`--…-file`), from an
// environment variable, or from a prompt that does not echo. The rest are plain flags.
//
// Pure except `askMissing`, which takes the prompt functions as an argument.
import { OIDC_PROVIDERS } from "../tenant/tenant.mjs";
import { FEATURE_PRESETS, INGRESS_KINDS, checkAnswers } from "./scaffold.mjs";

const FLAGS = {
  "--root": "root",
  "--id": "id",
  "--persona": "persona",
  "--domain": "domain",
  "--locale": "locale",
  "--ingress": "ingress",
  "--apps-host": "appsHost",
  "--listen-address": "listenAddress",
  "--listen-port": "listenPort",
  "--trusted-proxy": "trustedProxy",
  "--acme-email": "acmeEmail",
  "--tunnel-token-file": "tunnelTokenFile",
  "--anthropic-api-key-file": "anthropicKeyFile",
  "--anthropic-base-url": "anthropicBaseUrl",
  "--provider": "provider",
  "--region": "region",
  "--base-url": "baseUrl",
  "--model-api-key-file": "modelKeyFile",
  "--residency": "residency",
  "--max-context-tokens": "maxContextTokens",
  "--max-output-tokens": "maxOutputTokens",
  "--features": "features",
  "--browser-host": "browserHost",
  "--admin-email": "adminEmail",
  "--admin-name": "adminName",
  "--admin-password-file": "adminPasswordFile",
  "--head-image": "headImage",
  "--embedding-model": "embeddingModel",
  "--chat-model": "chatModel",
  "--titles-model": "titlesModel",
  "--registry": "registry",
  "--auth": "auth",
  "--oidc-provider": "oidcProvider",
  "--oidc-issuer": "oidcIssuer",
  "--oidc-tenant-id": "oidcTenantId",
  "--oidc-client-id-file": "oidcClientIdFile",
  "--oidc-client-secret-file": "oidcClientSecretFile",
  "--oidc-label": "oidcLabel",
  "--allowed-domain": "allowedDomain",
  "--join-policy": "joinPolicy",
};
const SWITCHES = { "--yes": "yes", "-y": "yes", "--dry-run": "dryRun", "--skip-up": "skipUp", "--no-memory": "noMemory", "--help": "help", "-h": "help" };

export class UsageError extends Error {}

export const INSTALL_USAGE = `usage: veractl install [options]

  Sets a machine with nothing but Docker up as Vera: the head, every service of the product, a
  reverse proxy with TLS (or a tunnel), and the first admin. Asks for what you do not pass.

  --domain <host>            the hostname the head is served on
  --ingress <kind>           ${INGRESS_KINDS.join(" | ")}  (default acme)
  --apps-host <host>         the second name MCP Apps views are served from (default apps.<domain>; private and none: passing it
                             says your balancer or proxy serves it, and turns Apps on)
  --listen-address <ip>      the address to listen on: private needs one private one; acme takes one, or an IPv4 and an IPv6
                             (repeatable), when something else holds port 80 or 443 on another address
  --listen-port <n>          the port on it (private; default 80)
  --trusted-proxy <range>    the load balancer's addresses, such as 10.0.0.0/24 (private; repeatable)
  --acme-email <address>     contact of the certificate account (acme)
  --tunnel-token-file <f>    file holding the Cloudflare tunnel token (tunnel)
  --anthropic-api-key-file <f>   file holding the Anthropic API key; or ANTHROPIC_API_KEY in the environment
  --anthropic-base-url <url>     an Anthropic-compatible endpoint in front of the key (a proxy, a test double)
  --provider <kind>          anthropic | bedrock | openai-compatible: what the models run on (default anthropic; more are added from Settings)
  --region <aws region>      the region Bedrock is called in (bedrock: the host's instance role is the credential)
  --residency eu             prompts stay in the EU: the models are eu. inference profiles in an EU region (bedrock)
  --base-url <url>           the address of the endpoint, such as http://10.0.0.20:8000/v1 (openai-compatible)
  --model-api-key-file <f>   file holding the endpoint's key; or MODEL_API_KEY; any text if the server asks for none (openai-compatible)
  --chat-model <id>          the chat voice's model (default claude-opus-5; required on bedrock and openai-compatible)
  --titles-model <id>        the small model: titles and memory (default claude-sonnet-5; else the chat model)
  --max-context-tokens <n>   what the models take (default 200000; openai-compatible 128000)
  --max-output-tokens <n>    what they write at most (default 32000; openai-compatible 16000)
  --features <preset>        ${FEATURE_PRESETS.join(" | ")}  (default standard)
  --browser-host <host>      a host the chat voice's browser may reach (repeatable; full preset)
  --admin-email <address>    the first admin's sign-in
  --admin-name <name>        the first admin's display name
  --admin-password-file <f>  file holding the admin's password; or VERA_ADMIN_PASSWORD; else generated and printed once
                             (with --auth oidc there is no admin password: the first admin signs in through the provider)
  --auth <kind>              email (the default: people get a password) | oidc (company sign-in through ${OIDC_PROVIDERS.join(" | ")})
  --oidc-provider <p>        ${OIDC_PROVIDERS.join(" | ")}   (with --auth oidc)
  --oidc-issuer <url>        the provider's https address (generic)
  --oidc-tenant-id <id>      the Microsoft Entra directory (tenant) id, a GUID (entra)
  --oidc-client-id-file <f>  file holding the OAuth client's id; or OIDC_CLIENT_ID; else left to Settings
  --oidc-client-secret-file <f>   file holding the OAuth client's secret; or OIDC_CLIENT_SECRET; else left to Settings
  --allowed-domain <domain>  an email domain whose accounts may sign in (repeatable, at least one); the admin's domain must be one
  --join-policy <p>          roster | domain: who may join (default roster: only people a role lists; domain: everyone of the allowed domains)
  --oidc-label <text>        the sign-in button's text (default: "Sign in with <provider>" in the head's language)
  --id <id>                  tenant id (default vera)
  --persona <name>           Vera's name (default Vera)
  --locale <tag>             the head's default language (default en-US)
  --head-image <ref>         the head's base image to pull (default: the one in install.env)
  --root <dir>               where the box keeps its files (default /srv/vera)
  --yes                      never ask: fail on a missing answer
  --embedding-model <dir>    memory's embedding model from local files, for a host with no internet (docs/install.md)
  --no-memory                the preset with memory off: no Hindsight and no memory gate
  --skip-up                  write the tenant and the credentials, start nothing
  --dry-run                  print the steps, change nothing
`;

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ opts: Record<string, any>, browserHosts: string[] }}
 */
export function parseInstallArgs(argv, env = process.env) {
  const opts = { root: env.VERA_ROOT ?? "/srv/vera" };
  const browserHosts = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg in SWITCHES) { opts[SWITCHES[arg]] = true; continue; }
    const key = FLAGS[arg];
    if (!key) throw new UsageError(`unknown option "${arg}"\n${INSTALL_USAGE}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
    if (key === "browserHost") browserHosts.push(value);
    else if (key === "allowedDomain") (opts.allowedDomains ??= []).push(value);
    else if (key === "listenAddress") (opts.listenAddresses ??= []).push(value);
    else if (key === "trustedProxy") (opts.trustedProxies ??= []).push(value);
    else opts[key] = value;
  }
  return { opts, browserHosts };
}

/**
 * What the flags and the environment already answer, in the shape `buildTenant` takes, plus the secrets read from where they live.
 * `readFile` is injected so a test needs no files.
 *
 * @returns {{ answers: Record<string, any>, secrets: { anthropicKey?: string, tunnelToken?: string, adminPassword?: string }, admin: { email?: string, name?: string }, headImage?: string, missing: string[] }}
 */
export function answersFromOptions({ opts, browserHosts }, env, readFile) {
  const read = (path) => readFile(path).trim();
  const secrets = {};
  const ingressKind = opts.ingress ?? "acme";
  const key = opts.anthropicKeyFile ? read(opts.anthropicKeyFile) : env.ANTHROPIC_API_KEY;
  if (key) secrets.anthropicKey = key;
  const modelKey = opts.modelKeyFile ? read(opts.modelKeyFile) : env.MODEL_API_KEY;
  if (modelKey) secrets.modelKey = modelKey;
  const provider = opts.provider !== undefined || opts.region !== undefined || opts.baseUrl !== undefined || opts.residency !== undefined;
  if (ingressKind === "tunnel") {
    const token = opts.tunnelTokenFile ? read(opts.tunnelTokenFile) : env.TUNNEL_TOKEN;
    if (token) secrets.tunnelToken = token;
  }
  const password = opts.adminPasswordFile ? read(opts.adminPasswordFile) : env.VERA_ADMIN_PASSWORD;
  if (password) secrets.adminPassword = password;
  // Company sign-in: its client is the OAuth client made at the provider; either is left for Settings when it is not given here.
  if (opts.auth !== undefined && !["email", "oidc"].includes(opts.auth)) throw new UsageError(`--auth ${opts.auth}: it is email or oidc`);
  if (opts.auth === "email" && opts.oidcProvider !== undefined) throw new UsageError("--auth email and --oidc-provider contradict each other");
  const oidc = opts.auth === "oidc" || opts.oidcProvider !== undefined;
  if (oidc) {
    const clientId = opts.oidcClientIdFile ? read(opts.oidcClientIdFile) : env.OIDC_CLIENT_ID;
    const clientSecret = opts.oidcClientSecretFile ? read(opts.oidcClientSecretFile) : env.OIDC_CLIENT_SECRET;
    if (clientId) secrets.oidcClientId = clientId;
    if (clientSecret) secrets.oidcClientSecret = clientSecret;
  }

  const answers = {
    ...(opts.id ? { id: opts.id } : {}),
    ...(opts.persona ? { persona: opts.persona } : {}),
    ...(opts.domain ? { domain: opts.domain } : {}),
    ...(opts.locale ? { locale: opts.locale } : {}),
    ...(opts.chatModel ? { chatModel: opts.chatModel } : {}),
    ...(opts.titlesModel ? { titlesModel: opts.titlesModel } : {}),
    ingress: {
      kind: ingressKind,
      ...(opts.acmeEmail ? { email: opts.acmeEmail } : {}),
      ...(opts.appsHost ? { appsHost: opts.appsHost } : {}),
      // One is written as it is, two as a list: which kinds take how many is `checkAnswers`'s to say.
      ...(opts.listenAddresses ? { address: opts.listenAddresses.length === 1 ? opts.listenAddresses[0] : opts.listenAddresses } : {}),
      ...(opts.listenPort ? { port: Number(opts.listenPort) } : {}),
      ...(opts.trustedProxies ? { trustedProxies: opts.trustedProxies } : {}),
    },
    ...(opts.anthropicBaseUrl ? { anthropicBaseUrl: opts.anthropicBaseUrl } : {}),
    ...(provider ? { provider: { kind: opts.provider ?? "anthropic", ...(opts.region ? { region: opts.region } : {}), ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}), ...(opts.residency ? { residency: opts.residency } : {}) } } : {}),
    ...(opts.maxContextTokens ? { maxContextTokens: Number(opts.maxContextTokens) } : {}),
    ...(opts.maxOutputTokens ? { maxOutputTokens: Number(opts.maxOutputTokens) } : {}),
    ...(opts.features ? { features: opts.features } : {}),
    ...(opts.noMemory ? { memory: false } : {}),
    browserEgress: browserHosts,
    ...(oidc
      ? {
          auth: {
            kind: "oidc",
            provider: opts.oidcProvider,
            ...(opts.oidcIssuer ? { issuer: opts.oidcIssuer } : {}),
            ...(opts.oidcTenantId ? { tenantId: opts.oidcTenantId } : {}),
            allowedDomains: opts.allowedDomains ?? [],
            ...(opts.joinPolicy ? { joinPolicy: opts.joinPolicy } : {}),
            ...(opts.oidcLabel ? { label: opts.oidcLabel } : {}),
          },
        }
      : {}),
  };
  if (!oidc && (opts.allowedDomains || opts.joinPolicy || opts.oidcIssuer || opts.oidcTenantId || opts.oidcLabel || opts.oidcClientIdFile || opts.oidcClientSecretFile)) {
    throw new UsageError("the --oidc-* and --allowed-domain options need --auth oidc");
  }
  const missing = [];
  if (!answers.domain) missing.push("domain");
  if (!opts.adminEmail) missing.push("adminEmail");
  return { answers, secrets, admin: { email: opts.adminEmail, name: opts.adminName }, headImage: opts.headImage, embeddingModel: opts.embeddingModel, missing };
}

/**
 * Asks, one prompt at a time, for each answer still missing, then returns the whole set once it passes `checkAnswers`.
 * `ask(question, { secret })` resolves to the typed text. A prompt that fails the check asks again, up to three times.
 */
export async function askMissing(parsed, ask) {
  const { answers, admin } = parsed;
  const again = async (question, valid, opts = {}) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const value = (await ask(question, opts)).trim();
      const why = valid(value);
      if (!why) return value;
      process.stderr.write(`  ${why}\n`);
    }
    throw new UsageError(`no usable answer to "${question}"`);
  };
  if (parsed.missing.includes("domain")) {
    answers.domain = await again("The hostname the head is served on (for example vera.example.com):", (v) => (checkAnswers({ domain: v }).find((p) => p.includes("domain")) ?? ""));
  }
  if (parsed.missing.includes("adminEmail")) {
    admin.email = await again("The first admin's email address (it is their sign-in):", (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? "" : "that is not an email address"));
  }
  return parsed;
}

/** Fails with every problem at once when the answers cannot be used; returns them otherwise. */
export function requireComplete(parsed) {
  const problems = [...parsed.missing.map((m) => `no value for ${m}`), ...checkAnswers({ ...parsed.answers, domain: parsed.answers.domain ?? "", adminEmail: parsed.admin.email })];
  const unique = [...new Set(problems)];
  if (parsed.admin.email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsed.admin.email)) unique.push(`the admin email "${parsed.admin.email}" is not an email address`);
  if (unique.length) throw new UsageError(`install: ${unique.join("; ")}`);
  return parsed;
}
