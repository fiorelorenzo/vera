// The subscription proxy (docs/operate/subscription-proxy.md): CLIProxyAPI (router-for-me, MIT) running as a container of the compose
// project, signed in to each person's own Claude and ChatGPT plan, serving the head's `subscription` providers with no API key.
//
// This file is everything the product knows about it, and it is shared by the head's renderers, the Settings service (the Accounts
// API), the budget guard (the windows) and `doctor`:
//
//   - where it listens (`subscriptionProxyPort`, loopback only) and the image it runs, pinned by tag AND digest;
//   - the two generated keys and the config the render writes (`proxyConfig`): a client key the head presents, a management key only
//     host services hold, `force-model-prefix` on so a request that names no person's prefix is served by no account;
//   - whose an account is (the pool): each account carries a prefix of its own (`accountPrefix`) and a note naming who it is given to;
//     the Settings service tells the head, from the verified session user alone, which accounts (prefixes) that person's turn may try, and
//     the head puts one in front of the model name (`<prefix>/<model>`); the proxy then serves that turn from that account and no other;
//   - the proxy's management API, as one small client (`createProxyClient`): list, sign in (the provider's authorize page redirects
//     to a loopback address that does not load on the person's phone; the person pastes the whole address back), stamp, remove, and read
//     an account's 5-hour and weekly windows through the proxy's authenticated upstream call, so no token leaves the proxy.
//
// Pure of the product's other modules: it takes paths, keys and a fetch.
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ALL_MODELS, MAX_ACCOUNT_NAME, grantsToNote, normalizeGrants } from "./model-grants.mjs";

/** The image, pinned by tag and by the digest of its manifest list (both arches). `deploy/compose/compose.yml` carries the same string; a test keeps them equal. */
export const SUBSCRIPTION_PROXY_IMAGE = "eceasy/cli-proxy-api:v8.1.36@sha256:cc04dd9b0833ab67d6648d460adf6d8d8258aba7f13f86bf28df6e20bfa81417";

/** The loopback port of the proxy when the install does not set `VERA_SUBSCRIPTION_PROXY_PORT`. */
export const DEFAULT_SUBSCRIPTION_PROXY_PORT = 8331;

/** The proxy's own address for a host process or the head (host networking, loopback only). */
export const subscriptionProxyUrl = (port = DEFAULT_SUBSCRIPTION_PROXY_PORT) => `http://127.0.0.1:${port}`;

/** The credential files `veractl render` makes under the tenant's credential root (0600, never printed, never rotated by a render). */
export const API_KEY_FILE = "subscription-proxy-api.key";
export const MANAGEMENT_KEY_FILE = "subscription-proxy-management.key";

/** The environment variable the head reads the client key from (`secrets.env`, the head's side): the Authorization header of its subscription endpoints. */
export const API_KEY_ENV = "SUBSCRIPTION_PROXY_API_KEY";
/** The head's address of the proxy (`librechat.env`): `http://127.0.0.1:<port>`. */
export const URL_ENV = "TENANT_SUBSCRIPTION_PROXY_URL";

/** Where the proxy keeps its sign-ins inside its container (the host directory `<data dir>/subscription-proxy` is mounted there). */
export const PROXY_AUTH_DIR = "/auths";

const KEY_BYTES = 32;

function readKeyFile(file) {
  try {
    const key = readFileSync(file, "utf8").trim();
    return key.length >= KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

/** `{ apiKey, managementKey }` file paths under `root` (the tenant's credential root). */
export const proxyKeyPaths = (root) => ({ apiKey: join(root, API_KEY_FILE), managementKey: join(root, MANAGEMENT_KEY_FILE) });

/** The management key a host service presents, or null when the file is absent (the proxy is not set up on this box). */
export const readManagementKey = (root) => readKeyFile(proxyKeyPaths(root).managementKey);

/** The client key the head presents, or null. */
export const readApiKey = (root) => readKeyFile(proxyKeyPaths(root).apiKey);

function ensureKey(file) {
  const existing = readKeyFile(file);
  if (existing) {
    chmodSync(file, 0o600);
    return existing;
  }
  if (existsSync(file) && readFileSync(file, "utf8").trim() !== "") throw new Error(`${file} exists but holds no key (at least ${KEY_BYTES} characters); fix or remove it by hand`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const key = randomBytes(KEY_BYTES).toString("hex");
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return key;
}

/** Makes both keys under `root` when absent and returns them. Never rotates a key that exists. */
export function ensureProxyKeys(root) {
  const paths = proxyKeyPaths(root);
  return { apiKey: ensureKey(paths.apiKey), managementKey: ensureKey(paths.managementKey) };
}

/**
 * A person's prefix: what an account connected before the pool carries, which the Settings service still hands the head for
 * that account's connector alone. HMAC-SHA256 of the head's user id under the installation's identity key, so it is computed only by the
 * head and the host services (the holders of that key) and never shown to anyone. `uid` is the head's user id.
 */
export function subscriptionPrefix(identityKey, uid) {
  if (typeof identityKey !== "string" || identityKey.length < KEY_BYTES) throw new Error("the identity key is missing or shorter than 32 characters");
  if (typeof uid !== "string" || uid === "") throw new Error("a prefix is for a signed-in person: no user id");
  return `u${createHmac("sha256", identityKey).update(`subscription-prefix\0${uid}`).digest("hex").slice(0, 24)}`;
}

/**
 * An account's prefix: the name the proxy's credential carries and a turn's `model` starts with. One prefix per account, so the head can
 * name exactly one account per attempt and the Settings service decides which accounts a person may be sent to. HMAC-SHA256 of the
 * account's credential name under the installation's identity key, like a person's prefix: computed only by the head and the host
 * services and never shown to anyone.
 */
export function accountPrefix(identityKey, name) {
  if (typeof identityKey !== "string" || identityKey.length < KEY_BYTES) throw new Error("the identity key is missing or shorter than 32 characters");
  if (typeof name !== "string" || name === "") throw new Error("an account prefix is for a named account");
  return `a${createHmac("sha256", identityKey).update(`subscription-account-prefix\0${name}`).digest("hex").slice(0, 24)}`;
}

/**
 * The `note` of an account in the pool: `{"o":"<head user id of who connected it>","e":"<their email>","v":3,"n":"<name>","g":[...]}`.
 * `g` is who the account is given to and with which models (`model-grants.mjs`): a bare `who` string for every model, `{"w","m"}`
 * for a subset; `who` is an email (the verified session's email names a person to the Settings service), `role:<name>` or `service:<id>`.
 * `n` is the name the administrator gave the account ("Claude di Seaview"); left out when it has none. An empty `g` is an account nobody
 * spends. A note with `v: 2` (the pool before grants: `g` holds emails only, so every model) reads the same; a note with no `v` is an
 * earlier one (`{"o","e"}`): its account is the connector's alone and still carries the connector's person prefix until an administrator
 * gives it to someone.
 */
export const poolNote = ({ uid, email, name, grants }) => {
  const text = typeof name === "string" ? name.trim().slice(0, MAX_ACCOUNT_NAME) : "";
  return JSON.stringify({ o: uid, e: email, v: 3, ...(text === "" ? {} : { n: text }), g: grantsToNote(grants ?? []) });
};

/** `{ id, email }` of the person an account's `note` names, or null (no note, or one that is not ours). */
export function ownerOfNote(note) {
  try {
    const value = JSON.parse(note);
    if (typeof value?.o === "string" && value.o !== "") return { id: value.o, email: typeof value.e === "string" && value.e !== "" ? value.e : null };
  } catch {
    // An account nobody has stamped has no note, or a note someone typed by hand: unassigned either way.
  }
  return null;
}

/**
 * `{ owner, name, grants, holders }` of an account's note, or null when it is not ours (unassigned, or not a pool note). `grants` are who it is given to and
 * with which models (`[{ who, models }]`); `holders` are their `who`s.
 */
export function poolOfNote(note) {
  const owner = ownerOfNote(note);
  if (owner === null) return null;
  const value = JSON.parse(note);
  if (!((value.v === 2 || value.v === 3) && Array.isArray(value.g))) return null;
  const grants = normalizeGrants(value.g);
  const name = typeof value.n === "string" && value.n.trim() !== "" ? value.n.trim().slice(0, MAX_ACCOUNT_NAME) : null;
  return { owner, name, grants, holders: grants.map((grant) => grant.who) };
}

const q = (value) => JSON.stringify(String(value));

/**
 * The proxy's `config.yaml` (the v8 layout). Rendered by `veractl render`, 0600 (it holds both keys), mounted read-only.
 * Loopback only: with host networking the head and the host services reach it at 127.0.0.1 and nothing else does.
 * `force-model-prefix` is the isolation: a request whose model carries no prefix is served only by an account with no prefix, and
 * every account is stamped with a prefix of its own (`accountPrefix`) and the head names one per attempt. The management panel, its downloads and its updates are off.
 * So are two things newer proxies turn on by default: compression of its answers (the callers are on the loopback) and the on-disk
 * key-value store (`kv.db` in the sign-ins directory, which would then be written beside the tokens and backed up with them).
 * `commercial-mode` is the proxy's only switch for its request-logging middleware: without it every refused request is written whole,
 * the conversation included, to `logs/error-*.log` beside the sign-ins, whatever `request-log` says.
 * A Claude sign-in asks for the person's `user:*` scopes only, never `org:create_api_key`, which a newer proxy adds unless told not to.
 */
export function proxyConfig({ port = DEFAULT_SUBSCRIPTION_PROXY_PORT, apiKey, managementKey, authDir = PROXY_AUTH_DIR }) {
  if (!apiKey || !managementKey) throw new Error("the proxy config needs both keys");
  return [
    "# Rendered by `veractl render` from the product (src/providers/subscription-proxy.mjs). Do not edit: the next render replaces it.",
    "config-version: 8",
    "server:",
    '  host: "127.0.0.1"',
    `  port: ${Number(port)}`,
    "  commercial-mode: true",
    "  response-compression:",
    "    enabled: false",
    "  kv-store:",
    "    disabled: true",
    "management:",
    "  allow-remote: false",
    `  secret-key: ${q(managementKey)}`,
    "  disable-control-panel: true",
    "  disable-auto-update-panel: true",
    "access:",
    "  api-keys:",
    `    - ${q(apiKey)}`,
    "routing:",
    "  strategy: round-robin",
    "  force-model-prefix: true",
    "  retry:",
    "    request-retry: 1",
    "oauth:",
    `  auth-dir: ${q(authDir)}`,
    "  providers:",
    "    claude:",
    "      oauth-include-create-api-key: false",
    "observability:",
    "  logs:",
    "    debug: false",
    "    logging-to-file: false",
    "    request-log: false",
    "  usage:",
    "    usage-statistics-enabled: false",
    "",
  ].join("\n");
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

const entriesOf = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
};

/**
 * Deletes the proxy's receipts of ChatGPT renewals that belong to no account left in `authDir`. From v8.1.36 the proxy writes each renewal, its access, refresh and ID tokens,
 * to `.codex-refresh/<hash>/receipt` and never deletes it, so removing an account (which deletes its one JSON file) would leave its newest sign-in on disk and in every backup.
 * A receipt is kept while a ChatGPT account file has its `account_id` and `email` (members of one ChatGPT workspace share the id). A claim with no tokens yet, or a refused one,
 * is left. Returns how many were deleted.
 */
export function sweepRefreshReceipts(authDir) {
  const journal = join(authDir, ".codex-refresh");
  const claims = entriesOf(journal).filter((entry) => entry.isDirectory());
  if (claims.length === 0) return 0;
  const accounts = entriesOf(authDir)
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => readJson(join(authDir, entry.name)))
    .filter((account) => account?.type === "codex");
  const held = (tokens) => accounts.some((account) => ["account_id", "email"].every((key) => !tokens[key] || tokens[key] === account[key]) && Boolean(tokens.account_id || tokens.email));
  let deleted = 0;
  for (const claim of claims) {
    const dir = join(journal, claim.name);
    // The receipt, or the temporary file of one that was being written.
    if (!entriesOf(dir).some((entry) => { const tokens = readJson(join(dir, entry.name))?.value; return tokens && !held(tokens); })) continue;
    rmSync(dir, { recursive: true, force: true });
    deleted += 1;
  }
  return deleted;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The management API

/** The services the product signs in, as the proxy names them. */
export const PROXY_SERVICES = ["claude", "codex"];

/** What the proxy says an account is, as the Accounts API states it: `ok`, `expired` (signed out upstream), `disabled`, `error`. */
export function stateOfCredential(entry) {
  if (entry.disabled === true || entry.status === "disabled") return "disabled";
  if (entry.status === "error") return /expire|unauthor|401|invalid[ _]?grant|refresh|sign.?in|login/i.test(`${entry.status_message ?? ""}`) ? "expired" : "error";
  return "ok";
}

/**
 * What the proxy, or the provider through it, says of a sign-in that only a new sign-in mends. A passing failure (`token expired`, a network error) says nothing of this.
 * `refresh_outcome_unknown` is one: the proxy sent a ChatGPT refresh token, never learnt what came of it, and will not send it again.
 */
const REFUSED = /invalid[ _]?grant|refresh token (is )?(expired|invalid|revoked|reused)|refresh_token_reused|refresh_outcome_unknown|^unauthorized/i;

/** How long after a sign-in's last renewal the proxy is to have renewed it: a Claude access token lasts eight hours and the proxy renews it four hours ahead. */
const RENEWAL_DUE_MS = { claude: 4 * 3600_000 + 60_000 };

/** A renewal that failed for a passing reason is not asked for again before this. */
const ASK_AGAIN_MS = 10 * 60_000;

/**
 * Whether the renewal of an account is refused for good, while it may still answer for hours. The proxy's list says nothing of a refused renewal until the last access token has run
 * out, so an account whose renewal is overdue is asked to renew now and the refusal is read from the answer. An answer is remembered until the account is renewed or signed in again.
 *
 * @param {{ now?: () => number }} [options]
 * @returns {(client: { refresh: (name: string) => Promise<unknown> }, account: object) => Promise<boolean>}
 */
export function createRenewalCheck({ now = Date.now } = {}) {
  const asked = new Map();
  return async (client, account) => {
    if (account.state === "disabled") return false;
    if (account.refused) return true;
    const due = RENEWAL_DUE_MS[account.service];
    const renewedAt = Date.parse(account.lastRefresh ?? "");
    if (!due || !(now() - renewedAt >= due)) return false;
    const key = `${account.name} ${account.lastRefresh}`;
    const seen = asked.get(key);
    if (seen && (seen.refused || now() - seen.at < ASK_AGAIN_MS)) return seen.refused;
    let refused = false;
    try {
      await client.refresh(account.name);
    } catch (error) {
      // `refused` is the proxy refusing our key, not the provider refusing the account.
      refused = error.code !== "refused" && REFUSED.test(error.message);
    }
    asked.set(key, { at: now(), refused });
    return refused;
  };
}

/** `[{ name, authIndex, service, email, label, state, note, accountId, planType, addedAt, modifiedAt, lastRefresh, refused }]` of a `GET /credentials` answer, claude and codex only. */
export function accountsOfCredentials(answer) {
  const files = Array.isArray(answer?.files) ? answer.files : [];
  return files
    .filter((entry) => PROXY_SERVICES.includes(entry?.provider ?? entry?.type))
    .map((entry) => ({
      name: String(entry.name ?? entry.id),
      authIndex: entry.auth_index ?? null,
      service: entry.provider ?? entry.type,
      email: typeof entry.email === "string" && entry.email !== "" ? entry.email : null,
      label: typeof entry.label === "string" && entry.label !== "" ? entry.label : null,
      state: stateOfCredential(entry),
      note: typeof entry.note === "string" ? entry.note : "",
      accountId: entry.id_token?.chatgpt_account_id ?? null,
      planType: entry.id_token?.plan_type ?? entry.account_type ?? null,
      addedAt: entry.created_at ?? entry.modtime ?? entry.updated_at ?? null,
      modifiedAt: entry.modtime ?? entry.updated_at ?? entry.created_at ?? null,
      lastRefresh: entry.last_refresh ?? null,
      refused: entry.status === "error" && REFUSED.test(`${entry.status_message ?? ""}`),
    }));
}

const clamp01 = (value) => Math.min(1, Math.max(0, value));
const isoOf = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value * 1000).toISOString();
  if (typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
};

/**
 * Anthropic's `GET /api/oauth/usage` (`anthropic-beta: oauth-2025-04-20`) as windows. `five_hour` and `seven_day` carry
 * `utilization` in percent (0 to 100; 0.5 is half a percent, not half the window) and `resets_at` (ISO 8601 or null).
 */
export function claudeWindows(body) {
  const out = [];
  for (const [key, id, label] of [["five_hour", "5h", "5 hours"], ["seven_day", "7d", "Weekly"]]) {
    const window = body?.[key];
    const percent = Number(window?.utilization);
    if (window && Number.isFinite(percent)) out.push({ id, label, utilization: clamp01(percent / 100), resetsAt: isoOf(window.resets_at) });
  }
  return out;
}

/**
 * ChatGPT's `GET /backend-api/wham/usage` as windows: `rate_limit.primary_window` and `secondary_window`, each
 * `{ used_percent (0 to 100), limit_window_seconds, reset_after_seconds, reset_at (epoch seconds) }` (the shape OpenAI's own Codex client reads).
 * A window of 18000 seconds is `5h`, of 604800 `7d`, of 2592000 `30d` (the free plan's only window, measured 2026-10-23: a
 * 30-day primary window and no secondary); a source that omits the length is read as primary = 5h, secondary = 7d.
 */
export function codexWindows(body, now = Date.now()) {
  const limit = body?.rate_limit;
  const out = [];
  for (const [key, fallback] of [["primary_window", "5h"], ["secondary_window", "7d"]]) {
    const window = limit?.[key];
    const percent = Number(window?.used_percent);
    if (!window || !Number.isFinite(percent)) continue;
    const seconds = Number(window.limit_window_seconds);
    const id = seconds === 18000 ? "5h" : seconds === 604800 ? "7d" : seconds === 2592000 ? "30d" : fallback;
    const after = Number(window.reset_after_seconds);
    const resetsAt = isoOf(window.reset_at) ?? (Number.isFinite(after) ? new Date(now + after * 1000).toISOString() : null);
    out.push({ id, label: { "5h": "5 hours", "7d": "Weekly", "30d": "30 days" }[id], utilization: clamp01(percent / 100), resetsAt });
  }
  return out;
}

export class ProxyError extends Error {
  constructor(message, { status = 0, code = "proxy_error" } = {}) {
    super(message);
    this.name = "ProxyError";
    this.status = status;
    this.code = code;
  }
}

/**
 * The management API as methods. `fetch` is injectable (a test passes a fake proxy). Every call answers a value or throws a
 * `ProxyError` whose message never contains a key or a token (the proxy returns none: the credential list has no token, a sign-in
 * status no token, and the upstream call is made inside the proxy with `$TOKEN$`).
 */
export function createProxyClient({ port = DEFAULT_SUBSCRIPTION_PROXY_PORT, managementKey, fetch: fetchImpl = fetch, timeoutMs = 20_000, userAgent = "claude-code/2.1.0" } = {}) {
  if (!managementKey) throw new ProxyError("the proxy's management key is not set up on this box", { code: "not_configured" });
  const base = `${subscriptionProxyUrl(port)}/v8/management`;

  async function call(method, path, { body, query } = {}) {
    const url = `${base}${path}${query ? `?${new URLSearchParams(query)}` : ""}`;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: { authorization: `Bearer ${managementKey}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ProxyError(`the subscription proxy is not reachable (${err.cause?.code ?? err.name})`, { code: "unreachable" });
    }
    const text = await response.text();
    let json = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    if (!response.ok) throw new ProxyError(`the subscription proxy answered ${response.status}${typeof json?.error === "string" ? `: ${json.error}` : ""}`, { status: response.status, code: response.status === 401 || response.status === 403 ? "refused" : "proxy_error" });
    return json;
  }

  const upstream = async (authIndex, { url, headers }) => {
    const answer = await call("POST", "/requests/api-call", { body: { auth_index: authIndex, method: "GET", url, header: { authorization: "Bearer $TOKEN$", accept: "application/json", ...headers } } });
    if (answer?.status_code !== 200) throw new ProxyError(`the account's usage answered ${answer?.status_code ?? "nothing"}`, { status: answer?.status_code ?? 0, code: "usage_unavailable" });
    try {
      return JSON.parse(answer.body);
    } catch {
      throw new ProxyError("the account's usage was not JSON", { code: "usage_unavailable" });
    }
  };

  return {
    /** The accounts the proxy holds (claude and codex), no token among them. */
    async accounts() {
      return accountsOfCredentials(await call("GET", "/credentials"));
    },
    /** Renews the sign-in of one account now; throws with the provider's words when it cannot. */
    async refresh(name) {
      await call("POST", "/credentials/refresh", { body: { name } });
    },
    /** Turns one account off or on. Turning it off and on again is the one way the pinned proxy drops the error of an earlier sign-in from its record without a restart. */
    async setDisabled(name, disabled) {
      await call("PATCH", "/credentials/status", { body: { name, disabled } });
    },
    /** Starts a sign-in: `{ state, url, expiresIn }` (the proxy's sessions last five minutes). */
    async startSignIn(service) {
      if (!PROXY_SERVICES.includes(service)) throw new ProxyError(`no such service: ${service}`, { code: "bad_request" });
      const answer = await call("GET", "/oauth/auth-url", { query: { provider: service } });
      if (typeof answer?.url !== "string" || typeof answer?.state !== "string") throw new ProxyError("the proxy gave no sign-in address", { code: "proxy_error" });
      return { state: answer.state, url: answer.url, expiresIn: 300 };
    },
    /** Hands the pasted address back to the proxy. `{ status: "wait" | "ok" | "error", error? }`; a callback it refuses is `error` with its words. */
    async completeSignIn(state, redirectUrl) {
      try {
        await call("POST", "/oauth/callback", { body: { redirect_url: redirectUrl, state } });
      } catch (err) {
        if (err instanceof ProxyError && err.status >= 400 && err.status < 500) return { status: "error", error: err.message };
        throw err;
      }
      return { status: "wait" };
    },
    /** `{ status: "wait" | "ok" | "error", error? }` of a sign-in. */
    async signInStatus(state) {
      const answer = await call("GET", "/oauth/status", { query: { state } });
      return answer?.status === "ok" ? { status: "ok" } : answer?.status === "error" ? { status: "error", error: String(answer.error ?? "the sign-in failed") } : { status: "wait" };
    },
    async cancelSignIn(state) {
      await call("DELETE", "/oauth/session", { query: { state } });
    },
    /** Sets fields of one account's file (`prefix`, `note`): how an account is made someone's. */
    async stamp(name, fields) {
      await call("PATCH", "/credentials/fields", { body: { name, ...fields } });
    },
    async remove(name) {
      await call("DELETE", "/credentials", { query: { name } });
    },
    /** The account's windows (`[{ id, label, utilization 0..1, resetsAt }]`), asked of the provider by the proxy with the account's own token. */
    async windows(account, { now = Date.now() } = {}) {
      if (account.service === "claude") {
        return claudeWindows(await upstream(account.authIndex, { url: "https://api.anthropic.com/api/oauth/usage", headers: { "anthropic-beta": "oauth-2025-04-20", "user-agent": userAgent } }));
      }
      return codexWindows(await upstream(account.authIndex, { url: "https://chatgpt.com/backend-api/wham/usage", headers: { "user-agent": "codex-cli", ...(account.accountId ? { "chatgpt-account-id": account.accountId } : {}) } }), now);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The model list

/** A prefix as the proxy lists it in front of a model id: a person's (`u`, `subscriptionPrefix`) or a pooled account's (`a`, `accountPrefix`), then 24 hex digits. */
const LISTED_PREFIX = /^[ua][0-9a-f]{24}\//;
/** The service each upstream owner of a listed model belongs to. */
const SERVICE_OF_OWNER = { anthropic: "claude", openai: "codex" };
/** What the proxy lists that is not a chat model (an image generator): never offered by the catalog. */
const NOT_CHAT = /image/i;

/**
 * The models the proxy's accounts serve, read with the CLIENT key (`GET /v1/models`, the one the head presents; read only, no token
 * and no account detail in the answer). The proxy lists every model under each person's prefix (`force-model-prefix`), so the prefix is
 * stripped and the union over people is the installation's list: `[{ id, service, label? }]`, `service` from the listed owner (`claude`
 * or `codex`), deduplicated by service and id, sorted by id. A model of a service the product does not sign in (or an image model) is
 * left out. Throws a `ProxyError` (`unreachable`, `refused`, `proxy_error`); an answer with no usable model is `empty`.
 */
export async function listProxyModels({ port = DEFAULT_SUBSCRIPTION_PROXY_PORT, apiKey, fetch: fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  if (!apiKey) throw new ProxyError("the proxy's client key is not set up on this box", { code: "not_configured" });
  let response;
  try {
    response = await fetchImpl(`${subscriptionProxyUrl(port)}/v1/models`, { headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new ProxyError(`the subscription proxy is not reachable (${err.cause?.code ?? err.name})`, { code: "unreachable" });
  }
  if (!response.ok) throw new ProxyError(`the subscription proxy answered ${response.status}`, { status: response.status, code: response.status === 401 || response.status === 403 ? "refused" : "proxy_error" });
  let json = null;
  try {
    json = JSON.parse(await response.text());
  } catch {
    json = null;
  }
  if (!Array.isArray(json?.data)) throw new ProxyError("the subscription proxy's model list was not readable", { code: "proxy_error" });
  const seen = new Map();
  for (const entry of json.data) {
    const service = SERVICE_OF_OWNER[entry?.owned_by];
    const id = typeof entry?.id === "string" ? entry.id.replace(LISTED_PREFIX, "") : "";
    if (!service || id === "" || NOT_CHAT.test(id)) continue;
    seen.set(`${service}\0${id}`, { id, service, ...(typeof entry.display_name === "string" && entry.display_name !== "" ? { label: entry.display_name } : {}) });
  }
  if (seen.size === 0) throw new ProxyError("the subscription proxy lists no model: no account is signed in", { code: "empty" });
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
}
