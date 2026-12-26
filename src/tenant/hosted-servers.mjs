// The MCP servers an installation runs itself. A server entry of `tenant.yaml` carries `hosted: { kind: ... }` when a
// container of the install's own compose project serves it, instead of a process of the box underneath: the several Google
// accounts (`gws-accounts`), WhatsApp (`openwa`) and Telegram (`telegram-mcp` behind its `telegram-gate`). The entry still names
// the address the head calls (`transport.url`); `hosted` is what turns the container on and says what it is made of.
// WhatsApp and Telegram are a person's own: one server per person and kind, each with its `owner` and an `account`, the name of that person's session inside the one container.
//
// This file is everything the product knows about those three, shared by the tenant schema (the fixed ports), the renderers
// (profiles, files), `doctor` (which container to ask, which ports are the install's) and the service table
// (`src/install/service-spec.mjs`, which a test keeps equal to `deploy/compose/compose.yml`). Pure: no I/O.

/** Every kind of hosted server. */
export const HOSTED_KINDS = ["google-workspace", "openwa", "telegram"];

/** The per-user authorization server of `deploy/compose/compose.yml` (`gws`, `auth.kind: oauth-user`): not a hosted server, but a port a hosted one must not take. */
export const GWS_USER_SERVER_PORT = 8780;

/**
 * The loopback ports the Settings area gives a Google account it adds: 8771 up to the port below the per-user authorization server's. A server of the tenant file may name
 * another port (the schema only asks it to be free), but only one in this range is what the catalog's Google entry produces, so a person who may add the supported connectors cannot
 * take the port of another service of the box.
 */
export const GWS_ACCOUNT_PORTS = Object.freeze({ from: 8771, to: GWS_USER_SERVER_PORT - 1 });

/** The Google accounts the whole installation holds (one port each), and how many of them one member may add. */
export const GOOGLE_ACCOUNTS = GWS_ACCOUNT_PORTS.to - GWS_ACCOUNT_PORTS.from + 1;
export const GOOGLE_PER_MEMBER = 2;

/** The WhatsApp numbers the installation links: every one is a session of 300 to 500 MB in the one `openwa` container, which `deploy/compose/compose.yml` limits to 2 GiB. */
export const WHATSAPP_ACCOUNTS = 4;

/** The browsers one member may make for themselves: each is a container, a volume and a port. */
export const BROWSERS_PER_MEMBER = 3;

/** The file under the credential root that holds the Google OAuth client of the account the Settings area adds as server `name`. Sealed by the vault under `<tenant>/<file>`. */
export const googleClientFileFor = (name) => `google-client-${name}.secret`;

/** The loopback ports the fixed hosted servers publish on. */
export const OPENWA_PORT = 2785;
export const TELEGRAM_PORT = 2786;

/** The port telegram-mcp's first account listens on inside its container (on the network it shares with the gate); the next accounts take the ports above it. */
export const TELEGRAM_ACCOUNT_PORT = 8801;

/**
 * The files of the credential root the installation holds once, whichever person links an account: the key OpenWA is first started with (the Settings service makes it when
 * the first WhatsApp account is added) and the API id and hash of the Telegram application an administrator enters. Every hosted server of a kind names the same file.
 */
export const OPENWA_ADMIN_KEY_FILE = "openwa-admin.secret";
export const TELEGRAM_API_ID_FILE = "telegram-api-id.secret";
export const TELEGRAM_API_HASH_FILE = "telegram-api-hash.secret";

/** An account of a hosted WhatsApp or Telegram server: a name in a path and in OpenWA's session list. Lowercase, so a person's key can be one. */
export const ACCOUNT_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The Google Workspace server's image, pinned by tag and digest: the same string `gws` carries (a test keeps both equal to the compose file). */
export const GWS_IMAGE = "ghcr.io/taylorwilsdon/google_workspace_mcp:1.28.0@sha256:56f120ec6d04bcf70176ebd2515572cffd00f3359955d2b0a5ef7437fc0c8856";

/** OpenWA (MIT), pinned by tag and by the digest of its manifest list (both arches). */
export const OPENWA_IMAGE = "ghcr.io/rmyndharis/openwa:0.34.0@sha256:8b236650c35cbd5bbfc373914c07a13f63388e18cf6b7fd4a76ede36a48c1fa3";

/**
 * telegram-mcp (Apache-2.0) v3.3.1 publishes no image: compose builds it from the exact commit of that tag, never a branch, and tags it. The container holds
 * a Telegram login, so an unreviewed upgrade is an unreviewed change to what can act as the person.
 */
export const TELEGRAM_IMAGE = "telegram-mcp:3.3.1-43e4eb3";
export const TELEGRAM_SOURCE = "https://github.com/chigwell/telegram-mcp.git#43e4eb3fee73f53ec491c71aef4fb878c0c57b35";

/** What telegram-mcp registers at all: upstream's read-only set plus the four sends Vera may make. Nothing upstream marks destructive is registered for any client. */
export const TELEGRAM_EXPOSED_TOOLS = "read-only+send_message,reply_to_message,forward_message,send_reaction";

/** The compose profile each kind turns on. */
export const HOSTED_PROFILES = { "google-workspace": "gws-accounts", openwa: "openwa", telegram: "telegram" };

/** The compose services of each kind: what `doctor` expects running. */
export const HOSTED_SERVICES = { "google-workspace": ["gws-accounts"], openwa: ["openwa"], telegram: ["telegram-mcp", "telegram-gate", "telegram-login"] };

/** The Google Workspace tools one account mounts (every service the single-account servers always served). */
export const GWS_TOOLS = ["gmail", "drive", "docs", "sheets", "slides", "forms", "calendar"];

/** Where the rendered files go under the state directory. */
export const GWS_ACCOUNTS_FILE = "gws-accounts.json";
export const OPENWA_ENV_FILE = "openwa.env";
export const TELEGRAM_ENV_FILE = "telegram.env";
export const TELEGRAM_CADDYFILE = "telegram/Caddyfile";
export const TELEGRAM_ACCOUNTS_FILE = "telegram/accounts.json";

/** The data volume's mount inside the Telegram containers: each person's login is a directory of it, named after their account. */
export const TELEGRAM_DATA_DIR = "/app/data";

/** A file name under the credential root: no directory, no dot-dot, never a path of the box. */
export const CREDENTIAL_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The servers of this kind, in the tenant's order. */
export function hostedOf(tenant, kind) {
  return (tenant.servers ?? []).filter((server) => server.hosted?.kind === kind);
}

/** The compose profiles the tenant's hosted servers turn on, each once. */
export function hostedProfiles(tenant) {
  return HOSTED_KINDS.filter((kind) => hostedOf(tenant, kind).length > 0).map((kind) => HOSTED_PROFILES[kind]);
}

/** The compose services `doctor` expects running for this tenant's hosted servers. */
export function hostedServices(tenant) {
  return HOSTED_KINDS.filter((kind) => hostedOf(tenant, kind).length > 0).flatMap((kind) => HOSTED_SERVICES[kind]);
}

/**
 * The key of a person in the names an installation gives what is theirs (`whatsapp-<key>`, the account of their session): the part of their email before the `@`, lowercase, anything
 * that is not a letter or a digit becoming one hyphen. Never empty, and it starts with a letter (`ACCOUNT_ID`). Two people can share a key (`ann@a.example`, `ann@b.example`): whoever
 * names an account makes it unique among the accounts of the installation (`freeAccount`).
 */
export function personKeyOf(email) {
  const local = String(email ?? "").trim().toLowerCase().split("@")[0] ?? "";
  const slug = local.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  if (slug === "") return "person";
  return /^[a-z]/.test(slug) ? slug : `p-${slug}`;
}

/** `key`, else `key-2`, `key-3`... the first that `taken` does not hold; `key` is cut to `max` characters to leave room for the number. */
export function freeAccount(key, taken, max = 29) {
  if (!taken.has(key)) return key;
  for (let n = 2; ; n += 1) {
    const candidate = `${key.slice(0, max)}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The credential (its name in `credentials:` and its file) that holds the door of the WhatsApp or Telegram server of `account`: a `CONN_*` credential, the kind the head lets a person's own connector name. */
export function doorCredential(kind, account) {
  const word = kind === "openwa" ? "whatsapp" : "telegram";
  return { ref: `CONN_${word.toUpperCase()}_${account.toUpperCase().replace(/-/g, "_")}`, file: `conn-${word}-${account}.secret` };
}

/** The loopback port of a streamable-http server's URL, or null. */
export function portOf(server) {
  if (server.transport?.kind !== "streamable-http") return null;
  try {
    const url = new URL(server.transport.url);
    return url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  } catch {
    return null;
  }
}

/**
 * The Telegram accounts of the tenant, in its order: each person's own account (`owner`), the directory of the data volume that is theirs (`account`), the port its telegram-mcp process
 * listens on inside the container, the names of the gate's environment variables that carry its bearers (`TELEGRAM_MCP_TOKEN_<ACCOUNT>`, and the optional second one) and the username it
 * must be signed in as. The supervisor (`sidecars/telegram/accounts.py`) and the gate's Caddyfile are both made from this one list.
 */
export function telegramAccounts(tenant) {
  return hostedOf(tenant, "telegram").map((server, index) => {
    const suffix = server.hosted.account.toUpperCase().replace(/-/g, "_");
    return {
      name: server.name,
      owner: server.owner,
      account: server.hosted.account,
      port: TELEGRAM_ACCOUNT_PORT + index,
      tokenVar: `TELEGRAM_MCP_TOKEN_${suffix}`,
      userTokenVar: server.hosted.userTokenFile ? `TELEGRAM_MCP_USER_TOKEN_${suffix}` : null,
      expectedUsername: server.hosted.expectedUsername ?? null,
    };
  });
}

/** `name -> port` of the Google accounts the tenant hosts. */
export function hostedAccounts(tenant) {
  return hostedOf(tenant, "google-workspace").map((server) => ({ name: server.name, port: portOf(server), clientFile: server.hosted.clientFile, email: server.hosted.email }));
}
