// LOR-641: `assistant install`'s command line, and the questions it asks for what the command line left out.
//
// A secret is never an argument (an argv is readable by every process of the machine): the model key, the
// tunnel token and the admin's password each come from a file (`--…-file`), from an
// environment variable, or from a prompt that does not echo. The rest are plain flags.
//
// Pure except `askMissing`, which takes the prompt functions as an argument.
import { FEATURE_PRESETS, INGRESS_KINDS, checkAnswers } from "./scaffold.mjs";

const FLAGS = {
  "--root": "root",
  "--id": "id",
  "--persona": "persona",
  "--domain": "domain",
  "--locale": "locale",
  "--ingress": "ingress",
  "--acme-email": "acmeEmail",
  "--tunnel-token-file": "tunnelTokenFile",
  "--anthropic-api-key-file": "anthropicKeyFile",
  "--anthropic-base-url": "anthropicBaseUrl",
  "--features": "features",
  "--browser-host": "browserHost",
  "--admin-email": "adminEmail",
  "--admin-name": "adminName",
  "--admin-password-file": "adminPasswordFile",
  "--head-image": "headImage",
  "--chat-model": "chatModel",
  "--titles-model": "titlesModel",
  "--registry": "registry",
};
const SWITCHES = { "--yes": "yes", "-y": "yes", "--dry-run": "dryRun", "--skip-up": "skipUp", "--no-memory": "noMemory", "--help": "help", "-h": "help" };

export class UsageError extends Error {}

export const INSTALL_USAGE = `usage: assistant install [options]

  Sets a machine with nothing but Docker up as an assistant: the head, every service of the product, a
  reverse proxy with TLS (or a tunnel), and the first admin. Asks for what you do not pass.

  --domain <host>            the hostname the head is served on
  --ingress <kind>           ${INGRESS_KINDS.join(" | ")}  (default acme)
  --acme-email <address>     contact of the certificate account (acme)
  --tunnel-token-file <f>    file holding the Cloudflare tunnel token (tunnel)
  --anthropic-api-key-file <f>   file holding the Anthropic API key; or ANTHROPIC_API_KEY in the environment
  --anthropic-base-url <url>     an Anthropic-compatible endpoint in front of the key (a proxy, a test double)
  --features <preset>        ${FEATURE_PRESETS.join(" | ")}  (default standard)
  --browser-host <host>      a host the chat voice's browser may reach (repeatable; full preset)
  --admin-email <address>    the first admin's sign-in
  --admin-name <name>        the first admin's display name
  --admin-password-file <f>  file holding the admin's password; or ASSISTANT_ADMIN_PASSWORD; else generated and printed once
  --chat-model <id>          the chat voice's model id (default claude-opus-5); --titles-model for titles (default claude-sonnet-5)
  --id <id>                  tenant id (default assistant)
  --persona <name>           the assistant's name (default Assistant)
  --locale <tag>             the head's default language (default en-US)
  --head-image <ref>         the head's base image to pull (default: the one in install.env)
  --root <dir>               where the box keeps its files (default /srv/assistant)
  --yes                      never ask: fail on a missing answer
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
  const opts = { root: env.ASSISTANT_ROOT ?? "/srv/assistant" };
  const browserHosts = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg in SWITCHES) { opts[SWITCHES[arg]] = true; continue; }
    const key = FLAGS[arg];
    if (!key) throw new UsageError(`unknown option "${arg}"\n${INSTALL_USAGE}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
    if (key === "browserHost") browserHosts.push(value);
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
  if (ingressKind === "tunnel") {
    const token = opts.tunnelTokenFile ? read(opts.tunnelTokenFile) : env.TUNNEL_TOKEN;
    if (token) secrets.tunnelToken = token;
  }
  const password = opts.adminPasswordFile ? read(opts.adminPasswordFile) : env.ASSISTANT_ADMIN_PASSWORD;
  if (password) secrets.adminPassword = password;

  const answers = {
    ...(opts.id ? { id: opts.id } : {}),
    ...(opts.persona ? { persona: opts.persona } : {}),
    ...(opts.domain ? { domain: opts.domain } : {}),
    ...(opts.locale ? { locale: opts.locale } : {}),
    ...(opts.chatModel ? { chatModel: opts.chatModel } : {}),
    ...(opts.titlesModel ? { titlesModel: opts.titlesModel } : {}),
    ingress: { kind: ingressKind, ...(opts.acmeEmail ? { email: opts.acmeEmail } : {}) },
    ...(opts.anthropicBaseUrl ? { anthropicBaseUrl: opts.anthropicBaseUrl } : {}),
    ...(opts.features ? { features: opts.features } : {}),
    ...(opts.noMemory ? { memory: false } : {}),
    browserEgress: browserHosts,
  };
  const missing = [];
  if (!answers.domain) missing.push("domain");
  if (!opts.adminEmail) missing.push("adminEmail");
  return { answers, secrets, admin: { email: opts.adminEmail, name: opts.adminName }, headImage: opts.headImage, missing };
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
    answers.domain = await again("The hostname the head is served on (for example assistant.example.com):", (v) => (checkAnswers({ domain: v }).find((p) => p.includes("domain")) ?? ""));
  }
  if (parsed.missing.includes("adminEmail")) {
    admin.email = await again("The first admin's email address (it is their sign-in):", (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? "" : "that is not an email address"));
  }
  return parsed;
}

/** Fails with every problem at once when the answers cannot be used; returns them otherwise. */
export function requireComplete(parsed) {
  const problems = [...parsed.missing.map((m) => `no value for ${m}`), ...checkAnswers({ ...parsed.answers, domain: parsed.answers.domain ?? "" })];
  const unique = [...new Set(problems)];
  if (parsed.admin.email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsed.admin.email)) unique.push(`the admin email "${parsed.admin.email}" is not an email address`);
  if (unique.length) throw new UsageError(`install: ${unique.join("; ")}`);
  return parsed;
}
