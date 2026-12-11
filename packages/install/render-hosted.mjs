// LOR-766: what `assistant render` writes for the servers an install hosts (`hosted` on a server of the tenant file, `packages/core/hosted-servers.mjs`). Every file is under
// the state directory, which no service of the project mounts; a container reads only the file its compose block names.
//
//   gws-accounts.json   the accounts `packages/gws/accounts.py` starts: a name, a port and the name of an OAuth client file each (0644: names and ports, no secret)
//   openwa.env          OpenWA's settings, and the key it is first started with when the tenant names one (0600)
//   telegram.env        the installation's Telegram application (API id and hash), what telegram-mcp registers, and each person's bearer of the gate (0600)
//   telegram/Caddyfile  the gate: each person's bearer is proxied to that person's own telegram-mcp process, anything else is a 401
//   telegram/accounts.json  the accounts `packages/telegram/accounts.py` supervises: a directory of the data volume, a port and the username it must be signed in as each (0644: no secret)
//
// The client file of each Google account reaches its container as a copy of its own (`svc/gws-accounts/credentials`, `render-compose.mjs`), and the accounts' stores are
// directories of the install's data that are created here, as the render user, so docker never makes them root-owned.
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveCredentialPath } from "@assistant/core/render-env.mjs";
import { credentialAad, readCredential } from "@assistant/core/vault.mjs";
import { GWS_ACCOUNTS_FILE, GWS_TOOLS, OPENWA_ENV_FILE, OPENWA_PORT, TELEGRAM_ACCOUNTS_FILE, TELEGRAM_CADDYFILE, TELEGRAM_DATA_DIR, TELEGRAM_ENV_FILE, TELEGRAM_EXPOSED_TOOLS, TELEGRAM_PORT, hostedAccounts, hostedOf, telegramAccounts } from "@assistant/core/hosted-servers.mjs";

export const gwsAccountsPath = (outDir) => join(outDir, GWS_ACCOUNTS_FILE);
export const openwaEnvPath = (outDir) => join(outDir, OPENWA_ENV_FILE);
export const telegramEnvPath = (outDir) => join(outDir, TELEGRAM_ENV_FILE);
export const telegramCaddyfilePath = (outDir) => join(outDir, TELEGRAM_CADDYFILE);
export const telegramAccountsPath = (outDir) => join(outDir, TELEGRAM_ACCOUNTS_FILE);

/** The accounts file, as `packages/gws/accounts.py` reads it. */
export function gwsAccountsConfig(tenant) {
  return {
    tenant: tenant.id,
    tools: GWS_TOOLS,
    credentialsDir: "/run/assistant/credentials",
    storeDir: "/app/store_creds",
    accounts: hostedAccounts(tenant).map(({ name, port, clientFile, email }) => ({ name, port, clientFile, email: email ?? null })),
  };
}

/** Whether a line of an env file may be written: a value with a newline would write a second variable. */
function line(name, value) {
  const text = String(value);
  if (/[\r\n]/.test(text)) throw new Error(`render: ${name} holds a line break, which an env file cannot carry`);
  return `${name}=${text}`;
}

/**
 * OpenWA's settings (`packages/openwa/openwa.env.example`, which says why each is set). The first-start admin key is read only when the tenant names a file for it and the
 * file exists: a volume carried over already has its keys, and the key seeds only a volume that has none.
 *
 * @param {import("@assistant/core/tenant.mjs").Tenant} tenant
 * @param {{ readFile: (name: string) => string | null }} deps `readFile` answers a file of the credential root, or null when it is not there.
 */
export function openwaEnv(tenant, { readFile }) {
  const [server] = hostedOf(tenant, "openwa");
  const lines = [
    "# Written by `assistant render` (packages/install/render-hosted.mjs). Not edited by hand: the next render replaces it.",
    line("NODE_ENV", "production"),
    line("PORT", OPENWA_PORT),
    line("TZ", tenant.locale?.timezone ?? "UTC"),
    // whatsapp-web.js drives a real headless Chromium that looks like ordinary WhatsApp Web traffic (upstream rates it the lower ban risk), and it is the only engine whose `MessageHistory` can read a chat.
    line("ENGINE_TYPE", "whatsapp-web.js"),
    // Re-link the authenticated session after a container restart, so a reboot does not leave the assistant without WhatsApp until somebody notices.
    line("AUTO_START_SESSIONS", "true"),
    // Upstream documents that seeding status@broadcast right after pairing can make WhatsApp unlink a freshly paired companion.
    line("STATUS_SEED_ON_READY", "false"),
    // The MCP endpoint the assistant talks to, on POST /mcp. The write tier is mounted; the confirmation in front of every send is `approval.ask` on the server in the tenant file.
    line("MCP_ENABLED", "true"),
    line("MCP_READONLY", "false"),
    // Since 0.32.0 OpenWA cuts every MCP result at 100 KB unless told otherwise, and a photo `MessageHistory` returns with `includeMedia` is larger than that: 0 keeps results whole.
    line("MCP_MAX_RESULT_BYTES", "0"),
    // Plain HTTP on loopback: without this the browser upgrades the dashboard's own scripts to https and renders a blank page.
    line("CSP_UPGRADE_INSECURE_REQUESTS", "false"),
  ];
  const adminKey = server?.hosted.adminKeyFile ? readFile(server.hosted.adminKeyFile) : null;
  if (adminKey) {
    if (adminKey.length < 32) throw new Error(`render: the OpenWA admin key (${server.hosted.adminKeyFile}) is shorter than the 32 characters OpenWA needs`);
    lines.push(line("API_MASTER_KEY", adminKey));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * telegram-mcp's settings and the gate's tokens. The installation holds one Telegram application (the API id and hash an administrator entered, named by every telegram server alike); each person's
 * bearer is the credential their own server's `auth.ref` names (the one the head sends), and it must not be empty, since an empty one would let a bare "Bearer " through the gate. Two accounts
 * may not share a bearer: the gate sends a request to the first account that bearer names.
 *
 * @param {import("@assistant/core/tenant.mjs").Tenant} tenant
 * @param {{ read: (ref: string) => string, readFile: (name: string) => string | null }} deps `read` opens a credential by its name in `credentials:`.
 */
export function telegramEnv(tenant, { read, readFile }) {
  const servers = hostedOf(tenant, "telegram");
  const accounts = telegramAccounts(tenant);
  const [first] = servers;
  const need = (file) => {
    const value = readFile(file);
    if (!value) throw new Error(`render: the Telegram file ${file} is missing or empty under the credential root`);
    return value;
  };
  const apiId = need(first.hosted.apiIdFile);
  if (!/^\d+$/.test(apiId)) throw new Error(`render: the Telegram API id (${first.hosted.apiIdFile}) is a number`);
  const apiHash = need(first.hosted.apiHashFile);
  if (!/^[0-9a-f]{32}$/.test(apiHash)) throw new Error(`render: the Telegram API hash (${first.hosted.apiHashFile}) is 32 hexadecimal characters`);
  const lines = [
    "# Written by `assistant render` (packages/install/render-hosted.mjs). Not edited by hand: the next render replaces it.",
    line("TELEGRAM_API_ID", apiId),
    line("TELEGRAM_API_HASH", apiHash),
    // What the server registers at all: upstream's read-only set plus the four sends the assistant may make. Every tool upstream marks destructive stays unregistered for every client.
    line("TELEGRAM_EXPOSED_TOOLS", TELEGRAM_EXPOSED_TOOLS),
    // A voice message is not sent anywhere to be transcribed (the default engine is a hosted API).
    line("TELEGRAM_TRANSCRIBE", "off"),
    line("TELEGRAM_DEVICE_MODEL", "Assistant"),
  ];
  const seen = new Map();
  const bearer = (name, variable, value, where) => {
    if (!value) throw new Error(`render: the bearer ${where} of the Telegram gate is empty`);
    if (seen.has(value)) throw new Error(`render: the Telegram bearers of "${seen.get(value)}" and "${name}" are the same value: each bearer is one person's account and is rotated alone`);
    seen.set(value, name);
    lines.push(line(variable, value));
  };
  servers.forEach((server, index) => {
    const account = accounts[index];
    bearer(server.name, account.tokenVar, read(server.auth.ref), server.auth.ref);
    if (server.hosted.userTokenFile) bearer(server.name, account.userTokenVar, need(server.hosted.userTokenFile), server.hosted.userTokenFile);
  });
  return `${lines.join("\n")}\n`;
}

/**
 * The gate: each person's bearer (and, when their server names `hosted.userTokenFile`, a second one for the tools of the same machine) is proxied to that person's own telegram-mcp process on its
 * network, anything else answers 401. Two lines on one header field are OR-ed, so either passes and each is rotated alone. The bearers are read from the gate's environment, never written
 * here. Plain HTTP on loopback, so no certificates and no admin API.
 *
 * @param {ReturnType<typeof telegramAccounts>} accounts
 */
export function telegramCaddyfile(accounts) {
  const route = ({ tokenVar, userTokenVar, port }, index) => [
    `\t@account${index} {`,
    `\t\theader Authorization "Bearer {$${tokenVar}}"`,
    ...(userTokenVar ? [`\t\theader Authorization "Bearer {$${userTokenVar}}"`] : []),
    "\t}",
    `\thandle @account${index} {`,
    `\t\treverse_proxy telegram-mcp:${port}`,
    "\t}",
  ];
  return [
    "# Written by `assistant render` (packages/install/render-hosted.mjs). Not edited by hand: the next render replaces it.",
    "{",
    "\tadmin off",
    "\tauto_https off",
    "\tpersist_config off",
    "}",
    "",
    `:${TELEGRAM_PORT} {`,
    ...accounts.flatMap(route),
    "\thandle {",
    "\t\trespond \"unauthorized\" 401",
    "\t}",
    "}",
    "",
  ].join("\n");
}

/** The accounts file, as `packages/telegram/accounts.py` reads it. */
export function telegramAccountsConfig(tenant) {
  return {
    dataDir: TELEGRAM_DATA_DIR,
    accounts: telegramAccounts(tenant).map(({ account, port, expectedUsername }) => ({ account, port, expectedUsername })),
  };
}

function put(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
  return path;
}

/**
 * Writes the files of every kind the tenant hosts and removes the ones of a kind it no longer does (a file with a login's keys goes with the container it served).
 *
 * @param {import("@assistant/core/tenant.mjs").Tenant} tenant
 * @param {{ outDir: string, data: string, clientsDir: string }} where the service credential copies are `renderComposeProfile`'s, not this render's.
 * @returns {string[]} the files written.
 */
export function renderHosted(tenant, { outDir, data, clientsDir }) {
  const wrote = [];
  const readFile = (name) => {
    const from = resolveCredentialPath(clientsDir, tenant, name);
    try {
      return readCredential(from);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw new Error(`render: ${name} cannot be read at ${from} (${err?.message ?? err})`);
    }
  };
  const read = (ref) => {
    const file = tenant.credentials[ref];
    const from = resolveCredentialPath(clientsDir, tenant, file);
    try {
      return readCredential(from, { aad: credentialAad(tenant.id, ref) });
    } catch (err) {
      throw new Error(`render: the credential ${ref} cannot be read at ${from} (${err?.code ?? err?.message ?? err})`);
    }
  };

  if (hostedOf(tenant, "google-workspace").length) {
    wrote.push(put(gwsAccountsPath(outDir), `${JSON.stringify(gwsAccountsConfig(tenant), null, 2)}\n`, 0o644));
    // The root of the stores, made as the render user (uid 1000): docker would create a missing bind source root-owned and the container could not write a refreshed token.
    mkdirSync(join(data, "gws-accounts"), { recursive: true });
  } else {
    rmSync(gwsAccountsPath(outDir), { force: true });
  }
  if (hostedOf(tenant, "openwa").length) wrote.push(put(openwaEnvPath(outDir), openwaEnv(tenant, { readFile }), 0o600));
  else rmSync(openwaEnvPath(outDir), { force: true });
  if (hostedOf(tenant, "telegram").length) {
    wrote.push(put(telegramEnvPath(outDir), telegramEnv(tenant, { read, readFile }), 0o600));
    wrote.push(put(telegramCaddyfilePath(outDir), telegramCaddyfile(telegramAccounts(tenant)), 0o644));
    wrote.push(put(telegramAccountsPath(outDir), `${JSON.stringify(telegramAccountsConfig(tenant), null, 2)}\n`, 0o644));
  } else {
    rmSync(telegramEnvPath(outDir), { force: true });
    rmSync(telegramCaddyfilePath(outDir), { force: true });
    rmSync(telegramAccountsPath(outDir), { force: true });
  }
  return wrote;
}
