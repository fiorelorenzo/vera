// A person's own WhatsApp and Telegram (docs/develop/servers/settings.md, "Linked accounts"). Each person links their own accounts from the Connections page, on an install that hosts the servers
// (`hosted: { kind: openwa | telegram }`): a person's account is a server of the tenant file with their email as its `owner` and an `account` of theirs inside the one container (an OpenWA session,
// a directory of the Telegram volume). The state shown on a row is read back from the server every time, never from a record of having linked.
//
// Adding. `add` makes the server for the caller (the catalog's entry builds it, `connector-catalog`; the name is `whatsapp-<key>` or `telegram-<key>`, the key a slug of their email) and mounts it on the voices
// they may use as any connector of their own is (`planOps`), as the service's own change (`change` with `internal`): whoever holds the kind's permission may (`accountAccess`), and the change goes through the
// pipeline every other change does (schema, commit as the person, apply job, audit). The service writes what the person could not type: OpenWA's first-start key when the installation has none, and the door of
// the account (an empty credential file for OpenWA, which the first link fills; a random bearer for Telegram's gate).
//
// WhatsApp. OpenWA's own REST API, on the loopback port the install publishes it on, with the key the install seeded it with (`hosted.adminKeyFile`, a file of the credential root): create (or find) the person's
// session, start it, read the QR code OpenWA draws (or ask it for a pairing code for a phone number), and watch the session's status until it is `ready`. The QR is a PNG data URL that OpenWA rotates; every read of
// the flow fetches the current one. Once linked, an operator key limited to that one session is minted and written to the credential the server's door (`auth.ref`) names, so the head, and nobody else's key, reads
// that person's chats (`allowedSessions`: another person's key is refused on this session by OpenWA itself).
//
// Telegram. telegram-mcp refuses to prompt over its transport, so the sign-in runs `sidecars/telegram/pair.py` in the install's idle `telegram-login` container (`docker exec -i`, through the settings guard), whose
// whole interface is one JSON object per line on stdin and stdout, on the person's own session (`/app/data/<account>/telegram`). The phone number, the code and the two-step password go to that stdin and are
// dropped: they are in no view, no log, no audit entry, no job. The API id and hash of the Telegram application (the installation's one, entered once by an administrator) are written to the two files
// `hosted.apiIdFile` and `hosted.apiHashFile` name, which is what `veractl render` reads them from. The account's process (`sidecars/telegram/accounts.py`) starts on the session by itself.
//
// Who may: a person links, links again and removes their own account and no one else's, whatever role anyone holds; adding one is refused without the kind's permission (`accountAccess`); saving the Telegram application is
// `settings.write` and `credentials.write`. Seeing everyone's accounts, read only and with their owner, is `settings.read` (the Settings area's overview). One open flow per account: a person's own flow is theirs
// alone, and another person cannot read or answer it.
import { execFile, spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accountAccess, normalizeEmail } from "../../tenant/capabilities.mjs";
import { ACCOUNT_ID, OPENWA_ADMIN_KEY_FILE, OPENWA_PORT, TELEGRAM_API_HASH_FILE, TELEGRAM_API_ID_FILE, TELEGRAM_DATA_DIR, TELEGRAM_PORT, doorCredential, freeAccount, hostedOf, personKeyOf } from "../../tenant/hosted-servers.mjs";
import { clientsDir as installClientsDir } from "../../tenant/install.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { credentialAad, readCredential, writeFileAtomic, writeVaultCredential } from "../../secrets/vault.mjs";
import { ChangeError } from "./changes.mjs";
import { catalog as shippedCatalog } from "./connector-catalog/index.mjs";
import { planOps } from "./connections.mjs";
import { CAPABILITY } from "./fields.mjs";
import { refusedMessage } from "./own-accounts.mjs";
import { assertWhatsappRoom, createOwnChangeCount } from "./member-limits.mjs";

const READ = "settings.read";
const WRITE = "settings.write";
const KEYS = "credentials.write";
/** A flow is open for this long. */
export const FLOW_TTL_MS = 10 * 60_000;
const KEEP_MS = 15 * 60_000;
const TELEGRAM_CONTAINERS = { server: "vera-telegram-mcp", gate: "vera-telegram-gate", login: "vera-telegram-login" };
const QR_PNG = /^data:image\/png;base64,[A-Za-z0-9+/=]{16,200000}$/;
const PAIR_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "sidecars", "telegram", "pair.py");
const UNLINK_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "sidecars", "telegram", "unlink.py");

/** What each kind of account is: the hosted kind of its server, its catalog entry and the word its server is named with. */
const KINDS = {
  whatsapp: { hosted: "openwa", entry: "whatsapp", word: "whatsapp" },
  telegram: { hosted: "telegram", entry: "telegram", word: "telegram" },
};
const kindOfServer = (server) => (server.hosted.kind === "openwa" ? "whatsapp" : "telegram");

const fail = (message, code, status) => new ChangeError(message, { code, status });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digits = (text) => String(text ?? "").replace(/[^0-9]/g, "");

/** The `docker` CLI as a promise: `{ code, stdout }`, never a throw. */
function dockerRun(args, { timeout = 20_000 } = {}) {
  return new Promise((resolve) => {
    execFile("docker", args, { timeout, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout ?? "") }));
  });
}

/**
 * @param {{
 *   audit: { record: Function },
 *   can: (tenant: object|null, email: string|null, capability: string) => boolean,
 *   tenantNow: () => Promise<object|null>,
 *   change: Function,
 *   catalog?: { get: Function, serverFor: Function },
 *   jobs?: { enqueue: Function, get: Function },
 *   env?: NodeJS.ProcessEnv,
 *   fetch?: typeof fetch,
 *   spawn?: typeof nodeSpawn,
 *   docker?: typeof dockerRun,
 *   openwaUrl?: string, telegramUrl?: string, pairScript?: string, unlinkScript?: string,
 *   now?: () => number, ttlMs?: number, pollMs?: number, log?: (line: object) => void,
 * }} options
 */
export function createLinkedAccounts({ ownChanges = createOwnChangeCount(), audit, can, tenantNow, change, catalog = shippedCatalog, jobs, env = process.env, fetch: fetchImpl = globalThis.fetch, spawn = nodeSpawn, docker = dockerRun, openwaUrl = `http://127.0.0.1:${OPENWA_PORT}`, telegramUrl = `http://127.0.0.1:${TELEGRAM_PORT}/mcp`, pairScript, unlinkScript, now = () => Date.now(), ttlMs = FLOW_TTL_MS, pollMs = 1000, log = () => {} }) {
  /** flow id -> the open or recently ended flow (process memory only: a restart ends every open one). */
  const flows = new Map();
  let keyJob = null;
  const script = () => pairScript ?? readFileSync(PAIR_SCRIPT, "utf8");
  const unlinkText = () => unlinkScript ?? readFileSync(UNLINK_SCRIPT, "utf8");

  async function tenantOrThrow(caller, action) {
    const tenant = await tenantNow();
    if (tenant === null) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "the configuration does not load" } });
      throw fail("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", "broken", 409);
    }
    return tenant;
  }

  function need(tenant, caller, capability, action, target) {
    if (can(tenant, caller.email, capability)) return;
    audit.record({ actor: caller, action, target, outcome: "denied", detail: { capability } });
    throw fail(`this needs the ${capability} capability`, "forbidden", 403);
  }

  const fileOf = (tenant, name) => resolveCredentialPath(installClientsDir(env), tenant, name);
  /** A file of the credential root, or null when it is not there or empty. */
  function readFileOf(tenant, name, aad) {
    if (!name) return null;
    try {
      const value = readCredential(fileOf(tenant, name), { aad, tenant, env });
      return value === "" ? null : value;
    } catch {
      return null;
    }
  }
  const credentialSet = (tenant, ref) => {
    const entry = tenant.credentials?.[ref];
    if (typeof entry !== "string") return false;
    try {
      return statSync(fileOf(tenant, entry)).size > 0;
    } catch {
      return false;
    }
  };
  const readRef = (tenant, ref) => {
    const entry = tenant.credentials?.[ref];
    return typeof entry === "string" ? readFileOf(tenant, entry, credentialAad(tenant.id, ref)) : null;
  };

  // ---- whose account is whose -----------------------------------------------------------------------------------------------

  const ownerOf = (caller) => caller.userId ?? caller.email;
  const emailOf = (caller) => normalizeEmail(caller?.email);
  const accountsOf = (tenant) => [...hostedOf(tenant, "openwa"), ...hostedOf(tenant, "telegram")];
  /** The server of `kind` that is `email`'s own, or undefined. */
  const mineOf = (tenant, kind, email) => (email === "" ? undefined : hostedOf(tenant, KINDS[kind].hosted).find((server) => normalizeEmail(server.owner) === email));
  const serverNamed = (tenant, name, email) => accountsOf(tenant).find((server) => server.name === name && normalizeEmail(server.owner) === email);

  /** The files the installation's container of a kind is started with: what its servers name (they all name the same), else the product's own names. */
  function filesOf(tenant) {
    const [openwa] = hostedOf(tenant, "openwa");
    const [telegram] = hostedOf(tenant, "telegram");
    return {
      adminKeyFile: openwa ? openwa.hosted.adminKeyFile : OPENWA_ADMIN_KEY_FILE,
      apiIdFile: telegram?.hosted.apiIdFile ?? TELEGRAM_API_ID_FILE,
      apiHashFile: telegram?.hosted.apiHashFile ?? TELEGRAM_API_HASH_FILE,
    };
  }

  /**
   * The tools the voices keep from a server: the union of the `keep` lists of the voices that mount it, or `all` when one voice mounts it whole (a bare name,
   * or an entry with no `keep`), which is how a person's own voices mount their account.
   */
  function toolsOf(tenant, name) {
    const found = new Set();
    let all = false;
    for (const voice of tenant.voices ?? []) {
      for (const entry of voice.servers ?? []) {
        if (entry === name) all = true;
        else if (entry && typeof entry === "object" && entry.name === name) {
          if (Array.isArray(entry.keep)) for (const tool of entry.keep) found.add(String(tool));
          else all = true;
        }
      }
    }
    return { tools: [...found].sort(), allTools: all };
  }

  // ---- OpenWA ---------------------------------------------------------------------------------------------------------------

  const adminKeyOf = (tenant) => readFileOf(tenant, filesOf(tenant).adminKeyFile);

  /** One call to OpenWA's REST API with `key`; `{ ok, status, body }`, never a throw. Nothing of the request or the answer is logged. */
  async function openwa(key, method, path, body) {
    try {
      const response = await fetchImpl(`${openwaUrl}/api${path}`, {
        method,
        headers: { "x-api-key": key, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      let parsed = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      return { ok: response.ok, status: response.status, body: parsed };
    } catch {
      return { ok: false, status: 0, body: null };
    }
  }

  const listOf = (body) => (Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.sessions) ? body.sessions : []);
  const sessionOf = (body) => (body && typeof body === "object" && typeof body.id === "string" ? body : body?.data && typeof body.data.id === "string" ? body.data : null);
  /** The name a person's session and the key made for it carry. */
  const keyNameOf = (account) => `mcp-${account}`;

  /** The session of the account `account`: null when OpenWA has none by that name, `undefined` when it did not answer. Never another person's: a session is found by its name alone. */
  async function findSession(key, account) {
    const answer = await openwa(key, "GET", "/sessions");
    if (!answer.ok) return undefined;
    return listOf(answer.body).find((s) => s.name === account) ?? null;
  }

  const whatsappAs = (session) => (digits(session?.phone) ? `+${digits(session.phone)}` : null);

  /** The state of one WhatsApp account, read from OpenWA. */
  async function whatsappState(tenant, server) {
    const admin = adminKeyOf(tenant);
    const key = admin ?? readRef(tenant, server.auth?.ref);
    const blocked = admin ? null : "no-admin-key";
    if (!key) return { state: "not-linked", as: null, blocked };
    const session = await findSession(key, server.hosted.account);
    if (session === undefined) return { state: "not-running", as: null, blocked };
    if (session === null) return { state: "not-linked", as: null, blocked };
    if (session.status === "ready") return { state: "linked", as: whatsappAs(session), blocked };
    if (["disconnected", "failed", "action_required"].includes(session.status) && (session.phone || session.connectedAt)) return { state: "expired", as: null, blocked };
    return { state: "not-linked", as: null, blocked };
  }

  /** Revokes the keys OpenWA holds under the name of this account's (best effort: a key that cannot be listed is left, and is useless once its session is gone). */
  async function revokeKeys(key, account) {
    const listed = await openwa(key, "GET", "/auth/api-keys");
    if (!listed.ok) return;
    for (const entry of listOf(listed.body)) if (entry?.name === keyNameOf(account) && typeof entry.id === "string") await openwa(key, "DELETE", `/auth/api-keys/${entry.id}`);
  }

  // ---- Telegram -------------------------------------------------------------------------------------------------------------

  const telegramKeys = (tenant) => {
    const { apiIdFile, apiHashFile } = filesOf(tenant);
    return { apiId: readFileOf(tenant, apiIdFile), apiHash: readFileOf(tenant, apiHashFile) };
  };
  const needsKey = (tenant) => {
    const { apiId, apiHash } = telegramKeys(tenant);
    return !apiId || !apiHash;
  };

  const running = async (name) => {
    const answer = await docker(["inspect", "-f", "{{.State.Running}}", name]);
    return answer.code === 0 && answer.stdout.trim() === "true";
  };
  const homeOf = (server) => `${TELEGRAM_DATA_DIR}/${server.hosted.account}`;
  /** The `docker exec` arguments that run a script in the login container as one person's session. */
  const loginExec = (server, { interactive = false } = {}) => [
    "exec",
    ...(interactive ? ["-i"] : []),
    "-e",
    `TELEGRAM_SESSION_NAME=${homeOf(server)}/telegram`,
    "-e",
    `TELEGRAM_DATA_DIR=${TELEGRAM_DATA_DIR}`,
    ...(server.hosted.expectedUsername ? ["-e", `TELEGRAM_EXPECTED_USERNAME=${server.hosted.expectedUsername}`] : []),
    TELEGRAM_CONTAINERS.login,
  ];

  /** `get_me` through the gate with the person's bearer: `{ as }`, or `null` when the server does not answer as a signed-in account. */
  async function telegramMe(tenant, server) {
    const token = readRef(tenant, server.auth?.ref);
    if (!token) return null;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const call = async (payload, extra = {}) => {
      const response = await fetchImpl(telegramUrl, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000) });
      const text = await response.text();
      return { response, text };
    };
    const message = (text) => {
      for (const part of text.split(/\r?\n\r?\n/)) {
        const data = part.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        try {
          return JSON.parse(data || part);
        } catch {
          // not this chunk
        }
      }
      return null;
    };
    try {
      const init = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vera-settings", version: "1" } } });
      if (!init.response.ok) return null;
      const session = init.response.headers.get("mcp-session-id");
      const extra = session ? { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" } : {};
      await call({ jsonrpc: "2.0", method: "notifications/initialized" }, extra).catch(() => {});
      const me = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_me", arguments: {} } }, extra);
      const result = message(me.text)?.result;
      if (!result || result.isError) return null;
      const text = (result.content ?? []).map((c) => c.text ?? "").join("");
      const profile = JSON.parse(text);
      const handle = profile.username ? `@${profile.username}` : [profile.first_name, profile.last_name].filter(Boolean).join(" ") || null;
      return handle ? { as: handle } : null;
    } catch {
      return null;
    }
  }

  /** The state of one Telegram account, read from the server. `expired`: the person's session is in the volume and the server does not answer as signed in on it. */
  async function telegramState(tenant, server) {
    if (needsKey(tenant)) return { state: "not-linked", as: null };
    const me = await telegramMe(tenant, server);
    if (me) return { state: "linked", as: me.as };
    if (!(await running(TELEGRAM_CONTAINERS.login))) return { state: "not-running", as: null };
    const session = await docker(["exec", TELEGRAM_CONTAINERS.login, "test", "-f", `${homeOf(server)}/telegram.session`]);
    return { state: session.code === 0 ? "expired" : "not-linked", as: null };
  }

  // ---- flows ----------------------------------------------------------------------------------------------------------------

  const purge = () => {
    for (const [id, entry] of flows) if (entry.endedAt !== null && now() - entry.endedAt > KEEP_MS) flows.delete(id);
  };
  /** The open flow of the account `server` (a person's own account has one flow at a time). */
  const openFlow = (server) => [...flows.values()].find((entry) => entry.server === server && entry.endedAt === null);

  function newFlow(kind, caller, server, extra = {}) {
    const entry = {
      id: randomBytes(12).toString("hex"),
      kind,
      server,
      owner: ownerOf(caller),
      method: null,
      status: "starting",
      awaiting: null,
      qr: null,
      pairingCode: null,
      codeVia: null,
      as: null,
      chats: null,
      errorCode: null,
      waitSeconds: null,
      startedAt: now(),
      expiresAt: now() + ttlMs,
      endedAt: null,
      ...extra,
    };
    flows.set(entry.id, entry);
    return entry;
  }

  const view = (e) => ({ id: e.id, kind: e.kind, method: e.method, status: e.status, awaiting: e.awaiting, qr: e.qr, pairingCode: e.pairingCode, codeVia: e.codeVia, as: e.as, chats: e.chats, errorCode: e.errorCode, waitSeconds: e.waitSeconds, expiresAt: new Date(e.expiresAt).toISOString() });

  function end(entry, status, errorCode = null, waitSeconds = null) {
    if (entry.endedAt !== null) return;
    entry.status = status;
    entry.awaiting = null;
    entry.qr = null;
    entry.pairingCode = status === "linked" ? null : entry.pairingCode;
    entry.errorCode = errorCode;
    entry.waitSeconds = waitSeconds;
    entry.endedAt = now();
    clearTimeout(entry.timer);
    entry.cleanup?.();
  }

  function own(caller, id) {
    purge();
    const entry = typeof id === "string" ? flows.get(id) : undefined;
    if (!entry || entry.owner !== ownerOf(caller)) throw fail("There is no such link.", "not_found", 404);
    return entry;
  }

  const watchdog = (entry) => {
    entry.timer = setTimeout(() => {
      end(entry, "expired");
    }, ttlMs);
    entry.timer.unref?.();
  };

  /** The server a flow is for, read fresh (the tenant file may have moved since the flow began), or undefined when it is gone. */
  async function serverOfFlow(entry) {
    const tenant = await tenantNow();
    const server = tenant === null ? undefined : accountsOf(tenant).find((s) => s.name === entry.server);
    return { tenant, server };
  }

  // ---- WhatsApp flow ------------------------------------------------------------------------------------------------------

  async function startWhatsapp(tenant, caller, server, body, action) {
    const key = adminKeyOf(tenant);
    if (!key) throw fail("This installation gave OpenWA no admin key file (`hosted.adminKeyFile`), so WhatsApp cannot be linked from here.", "no_admin_key", 409);
    const method = body.method === "code" ? "code" : body.method === "qr" || body.method === undefined ? "qr" : null;
    if (method === null) throw fail("Say whether to link with a QR code or a phone number.", "invalid", 400);
    let phone = null;
    if (method === "code") {
      phone = digits(body.phone);
      if (!/^[0-9]{6,15}$/.test(phone)) throw fail("That does not look like a phone number with its country code.", "bad_phone", 422);
    }
    const account = server.hosted.account;
    let session = await findSession(key, account);
    if (session === undefined) throw fail("OpenWA does not answer. Check that its container is running.", "not_running", 409);
    if (session?.status === "ready") {
      if (body.replace !== true) throw fail("WhatsApp is already linked.", "already_linked", 409);
      const out = await openwa(key, "POST", `/sessions/${session.id}/logout`);
      if (!out.ok) throw fail("OpenWA did not unlink the current account.", "unreachable", 502);
    }
    // A session made now is one the person's operator key has not been minted for: the key is made when it is linked (a session that was there keeps the one it has).
    const fresh = session === null;
    if (fresh) {
      const made = await openwa(key, "POST", "/sessions", { name: account });
      session = sessionOf(made.body);
      if (!made.ok || !session) throw fail("OpenWA did not create the session.", "unreachable", 502);
    }
    const started = await openwa(key, "POST", `/sessions/${session.id}/start`);
    // 400 is "already started": the session is on its way, which is what is wanted.
    if (!started.ok && started.status !== 400) throw fail("OpenWA did not start the session.", "unreachable", 502);
    const entry = newFlow("whatsapp", caller, server.name, { method, sessionId: session.id, phone, codeRequested: false, key, fresh, account });
    entry.cleanup = () => {
      entry.key = null;
      entry.phone = null;
    };
    watchdog(entry);
    audit.record({ actor: caller, action, target: server.name, outcome: "ok", detail: { kind: "whatsapp", method } });
    return entry;
  }

  /** One look at OpenWA for the flow: moves it to the step OpenWA's session is at. Never a throw. */
  async function advanceWhatsapp(entry) {
    if (entry.endedAt !== null || entry.busy) return;
    entry.busy = true;
    try {
      if (now() > entry.expiresAt) return end(entry, "expired");
      const key = entry.key;
      const answer = await openwa(key, "GET", `/sessions/${entry.sessionId}`);
      if (!answer.ok) {
        if (answer.status === 0 || answer.status >= 500) entry.errorCode = "unreachable";
        return;
      }
      entry.errorCode = null;
      const session = sessionOf(answer.body) ?? answer.body;
      const status = session?.status;
      if (status === "ready") return await finishWhatsapp(entry, session);
      if (status === "failed") return end(entry, "failed", "failed");
      if (status === "authenticating") {
        entry.status = "checking";
        entry.qr = null;
        return;
      }
      if (status === "qr_ready" || status === "action_required") {
        if (entry.method === "qr") {
          const qr = await openwa(key, "GET", `/sessions/${entry.sessionId}/qr`);
          const image = qr.ok ? qr.body?.qrCode ?? qr.body?.data?.qrCode : null;
          if (typeof image === "string" && QR_PNG.test(image)) {
            entry.qr = image;
            entry.status = "qr";
          }
          return;
        }
        if (!entry.codeRequested) {
          entry.codeRequested = true;
          const code = await openwa(key, "POST", `/sessions/${entry.sessionId}/pairing-code`, { phoneNumber: entry.phone });
          const text = code.ok ? code.body?.pairingCode ?? code.body?.data?.pairingCode : null;
          if (typeof text === "string" && /^[A-Za-z0-9-]{6,12}$/.test(text)) {
            entry.pairingCode = text;
            entry.status = "code";
          } else {
            entry.codeRequested = false;
            if (code.status === 400) return end(entry, "failed", "bad_phone");
          }
        }
        return;
      }
      if (status === "disconnected" && now() - entry.startedAt > 20_000) return end(entry, "failed", "failed");
      entry.status = entry.pairingCode ? "code" : "starting";
    } finally {
      entry.busy = false;
    }
  }

  async function finishWhatsapp(entry, session) {
    entry.status = "checking";
    entry.as = whatsappAs(session);
    const { tenant, server } = await serverOfFlow(entry);
    const ref = server?.auth?.ref;
    // The door the head uses: an operator key limited to this person's session, minted once (again when the session is a new one), written where the server's `auth.ref` reads it.
    if (tenant && ref && typeof tenant.credentials?.[ref] === "string" && (entry.fresh || !credentialSet(tenant, ref))) {
      if (entry.fresh) await revokeKeys(entry.key, entry.account);
      const minted = await openwa(entry.key, "POST", "/auth/api-keys", { name: keyNameOf(entry.account), role: "operator", allowedSessions: [entry.sessionId] });
      const plain = minted.body?.key ?? minted.body?.apiKey ?? minted.body?.data?.key ?? minted.body?.data?.apiKey;
      if (minted.ok && typeof plain === "string" && plain.length >= 16) {
        writeVaultCredential(fileOf(tenant, tenant.credentials[ref]), plain, { aad: credentialAad(tenant.id, ref), tenant, env });
        jobs?.enqueue({ restart: "render", summary: "WhatsApp linked", doctor: false });
      } else {
        log({ level: "error", msg: "OpenWA did not mint the operator key", status: minted.status });
        return end(entry, "failed", "failed");
      }
    }
    end(entry, "linked");
    entry.as = whatsappAs(session);
    audit.record({ actor: { email: null }, action: "linked-account.end", target: entry.server, outcome: "ok", detail: { kind: "whatsapp" } });
  }

  // ---- Telegram flow ----------------------------------------------------------------------------------------------------

  async function startTelegram(tenant, caller, server, body, action) {
    if (needsKey(tenant)) throw fail("Telegram needs the API id and hash of the installation's own application first.", "needs_key", 409);
    if (!(await running(TELEGRAM_CONTAINERS.login))) throw fail("The Telegram service is not running. Wait a minute after adding the account or saving the key, or check its container.", "not_running", 409);
    if (body.replace !== true && (await telegramMe(tenant, server))) throw fail("Telegram is already linked.", "already_linked", 409);
    const entry = newFlow("telegram", caller, server.name);
    let buffer = "";
    let child;
    try {
      child = spawn("docker", [...loginExec(server, { interactive: true }), "python", "-u", "-c", script()], { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      end(entry, "failed", "no_docker");
      return entry;
    }
    entry.child = child;
    entry.cleanup = () => {
      try {
        child.stdin?.end();
      } catch {
        // already closed
      }
      child.kill("SIGTERM");
    };
    child.stdin?.on("error", () => {});
    child.on("error", () => end(entry, "failed", "no_docker"));
    child.stdout?.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at;
      while ((at = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        telegramEvent(entry, event);
      }
    });
    child.on("close", () => {
      if (entry.endedAt === null && entry.status !== "checking") end(entry, "failed", "failed");
    });
    watchdog(entry);
    audit.record({ actor: caller, action, target: server.name, outcome: "ok", detail: { kind: "telegram" } });
    return entry;
  }

  function telegramEvent(entry, event) {
    if (entry.endedAt !== null || !event || typeof event !== "object") return;
    switch (event.event) {
      case "ready":
        entry.status = "number";
        entry.awaiting = "phone";
        break;
      case "code":
        entry.status = "code";
        entry.awaiting = "code";
        entry.codeVia = ["app", "sms", "call"].includes(event.via) ? event.via : "other";
        break;
      case "password":
        entry.status = "password";
        entry.awaiting = "password";
        break;
      case "error": {
        const soft = { bad_phone: "number", bad_code: "code", bad_password: "password", code_expired: "code" }[event.code];
        if (soft) {
          entry.status = soft;
          entry.awaiting = { number: "phone", code: "code", password: "password" }[soft];
          entry.errorCode = event.code;
        } else {
          const code = ["bad_key", "wait", "wrong_account"].includes(event.code) ? event.code : "failed";
          end(entry, "failed", code, code === "wait" ? Math.max(0, Math.min(86_400, Number(event.wait) || 0)) : null);
        }
        break;
      }
      case "signed-in":
        entry.status = "checking";
        entry.awaiting = null;
        entry.chats = Number.isInteger(event.chats) ? event.chats : null;
        void finishTelegram(entry);
        break;
      default:
    }
  }

  /** The session is in the person's directory: their process (`accounts.py`) starts on it by itself, and the gate already routes their bearer. Wait until the server itself says who is signed in. */
  async function finishTelegram(entry) {
    const limit = now() + 180_000;
    while (entry.endedAt === null && now() < limit) {
      const { tenant, server } = await serverOfFlow(entry);
      const me = tenant && server ? await telegramMe(tenant, server) : null;
      if (me) {
        entry.as = me.as;
        end(entry, "linked");
        audit.record({ actor: { email: null }, action: "linked-account.end", target: entry.server, outcome: "ok", detail: { kind: "telegram" } });
        return;
      }
      await sleep(pollMs);
    }
    if (entry.endedAt === null) end(entry, "failed", "timeout");
  }

  const SHAPES = {
    phone: (value) => {
      const text = String(value ?? "").trim();
      if (!/^\+?[0-9 ()-]{6,24}$/.test(text)) return null;
      const d = digits(text);
      return d.length >= 6 && d.length <= 15 ? `+${d}` : null;
    },
    code: (value) => {
      const d = digits(value);
      return /^[0-9]{3,8}$/.test(d) && /^[0-9 -]+$/.test(String(value)) ? d : null;
    },
    password: (value) => (typeof value === "string" && value.length >= 1 && value.length <= 256 ? value : null),
  };

  // ---- the surface ------------------------------------------------------------------------------------------------------

  /**
   * What the Connections page and the Connectors overview of Settings draw. A person's own accounts are listed whole, with their state read from the server, the open flow and what they may do; with `settings.read`
   * every other person's are listed too, by name, owner and state, and with no way to change them. `may` is what the caller may add, and the Telegram application's own state (one key for the installation).
   */
  async function list(caller) {
    const tenant = await tenantOrThrow(caller, "linked-account.list");
    purge();
    const email = emailOf(caller);
    const sees = can(tenant, caller.email, READ);
    const mayKey = can(tenant, caller.email, WRITE) && can(tenant, caller.email, KEYS);
    const accounts = [];
    const flowOf = (name) => {
      const flow = [...flows.values()].find((e) => e.server === name && e.owner === ownerOf(caller) && e.endedAt === null);
      return flow ?? null;
    };
    for (const server of accountsOf(tenant)) {
      const mine = normalizeEmail(server.owner) === email;
      if (!mine && !sees) continue;
      const kind = kindOfServer(server);
      const read = kind === "whatsapp" ? await whatsappState(tenant, server) : await telegramState(tenant, server);
      const flow = mine ? flowOf(server.name) : null;
      if (flow && kind === "whatsapp") await advanceWhatsapp(flow);
      accounts.push({
        kind,
        server: server.name,
        owner: normalizeEmail(server.owner),
        mine,
        state: read.state,
        as: mine ? read.as : null,
        blocked: mine ? (read.blocked ?? null) : null,
        canLink: mine && !(kind === "whatsapp" && read.blocked) && !(kind === "telegram" && needsKey(tenant) && !mayKey),
        canRemove: mine,
        ...(mine ? toolsOf(tenant, server.name) : { tools: [], allTools: false }),
        flow: flow ? view(flow) : null,
      });
    }
    const pending = keyJob && jobs?.get(keyJob) ? ["queued", "running"].includes(jobs.get(keyJob).status) : false;
    const adds = (kind) => email !== "" && accountAccess(tenant, email, kind) !== null && !mineOf(tenant, kind, email);
    return {
      accounts,
      may: { add: { whatsapp: adds("whatsapp"), telegram: adds("telegram") } },
      telegram: { needsKey: needsKey(tenant), keyPending: pending, canSaveKey: mayKey },
    };
  }

  /** The accounts that already exist in the container beyond the tenant file (a session or a directory a removed or hand-made account left): the names a new account does not take. Best effort. */
  async function leftovers(tenant, kind) {
    const found = new Set();
    try {
      if (kind === "whatsapp") {
        const key = adminKeyOf(tenant);
        const listed = key ? await openwa(key, "GET", "/sessions") : null;
        if (listed?.ok) for (const session of listOf(listed.body)) if (typeof session?.name === "string") found.add(session.name);
      } else if (await running(TELEGRAM_CONTAINERS.login)) {
        const listed = await docker(["exec", TELEGRAM_CONTAINERS.login, "ls", "-1", TELEGRAM_DATA_DIR]);
        if (listed.code === 0) for (const name of listed.stdout.split("\n")) if (ACCOUNT_ID.test(name.trim())) found.add(name.trim());
      }
    } catch {
      // nothing is known of the container: the names in the tenant file are the ones to avoid
    }
    return found;
  }

  /**
   * Adds the caller's own WhatsApp or Telegram account: the server in the tenant file (named after them, theirs alone, mounted on the voices they may use) and what it needs to exist. Nothing is linked yet:
   * the person links it from the answer's server with `start`, once the job that applies the change has started the container.
   */
  async function add(caller, body = {}) {
    const action = "linked-account.add";
    const tenant = await tenantOrThrow(caller, action);
    const kind = typeof body.kind === "string" && Object.hasOwn(KINDS, body.kind) ? body.kind : null;
    if (kind === null) throw fail("Say which account to add.", "invalid", 400);
    if (accountAccess(tenant, caller.email, kind) === null) {
      audit.record({ actor: caller, action, target: kind, outcome: "denied", detail: { reason: "no permission" } });
      throw fail(refusedMessage(tenant, kind), "forbidden", 403);
    }
    const email = emailOf(caller);
    if (email === "") throw fail("This needs a signed-in person.", "forbidden", 403);
    const entry = catalog.get(KINDS[kind].entry);
    if (!entry) throw fail("This product does not list that account.", "not_available", 409);
    if (mineOf(tenant, kind, email)) throw fail("You already have that account here.", "already_added", 409);
    if (kind === "whatsapp") assertWhatsappRoom(tenant, caller.email);
    ownChanges.assertRoom(tenant, caller.email);
    if (kind === "telegram" && needsKey(tenant)) throw fail("Telegram needs the API id and hash of the installation's own application first: an administrator saves them once.", "needs_key", 409);

    const files = filesOf(tenant);
    const key = personKeyOf(email);
    const account = freeAccount(key, new Set([...hostedOf(tenant, KINDS[kind].hosted).map((s) => s.hosted.account), ...(await leftovers(tenant, kind))]));
    const name = freeAccount(`${KINDS[kind].word}-${key}`, new Set(tenant.servers.map((s) => s.name)), 36);
    const door = doorCredential(KINDS[kind].hosted, account);
    const server = catalog.serverFor(entry, { name, account, refs: { key: door.ref }, files });

    // What the install is started on, which a person cannot type: OpenWA's first key when the installation has none (a volume that has its keys ignores it), and the door of the account.
    if (kind === "whatsapp") {
      if (!adminKeyOf(tenant)) writeFileAtomic(fileOf(tenant, files.adminKeyFile), `${randomBytes(32).toString("hex")}\n`);
      // The door holds nothing until the first link mints the operator key; the file has to be there for the render (the same state a fresh install is in).
      writeFileAtomic(fileOf(tenant, door.file), "");
    }
    const credentials = kind === "telegram" ? [{ ref: door.ref, action: "set", value: randomBytes(32).toString("hex") }] : [];
    const plan = (cur) => {
      // Read under the lock: two people adding at once do not both take the last number.
      if (kind === "whatsapp") assertWhatsappRoom(cur.tenant, caller.email);
      const names = new Set((cur.config?.servers ?? []).map((s) => s?.name));
      if (names.has(name) || (cur.config?.servers ?? []).some((s) => s?.hosted?.kind === KINDS[kind].hosted && (s.hosted.account === account || normalizeEmail(s.owner) === email))) {
        throw fail("Someone else just added an account: try again.", "conflict", 409);
      }
      return planOps(cur, { ops: [{ op: "append", path: ["servers"], value: server }, { op: "set", path: ["credentials", door.ref], value: door.file }] }, caller.email);
    };
    const result = await change(caller, { credentials, note: `${entry.name} added` }, { internal: { action, plan } });
    audit.record({ actor: caller, action: "linked-account.add.end", target: name, outcome: "ok", detail: { kind } });
    return { account: { kind, server: name, owner: email, mine: true, state: "not-linked", as: null }, job: result?.job ? { id: result.job.id } : null };
  }

  /**
   * Removes the caller's own account: signs it out and deletes what the container holds of it (WhatsApp: the session and the key made for it; Telegram: the login at Telegram and the person's directory of the
   * volume), then takes the server, its door and its mounts out of the tenant file. Another person's account is "not found", whoever asks.
   */
  async function remove(caller, name) {
    const action = "linked-account.remove";
    const tenant = await tenantOrThrow(caller, action);
    const email = emailOf(caller);
    const server = serverNamed(tenant, name, email);
    if (!server) {
      audit.record({ actor: caller, action, target: String(name).slice(0, 60), outcome: "denied", detail: { reason: "not the caller's own account" } });
      throw fail("There is no such account of yours.", "not_found", 404);
    }
    // Before anything is signed out: the change that takes the account out of the file is counted, and would be refused after.
    ownChanges.assertRoom(tenant, caller.email);
    const kind = kindOfServer(server);
    const account = server.hosted.account;
    for (const entry of flows.values()) if (entry.server === name && entry.endedAt === null) end(entry, "cancelled");
    if (kind === "whatsapp") {
      const key = adminKeyOf(tenant) ?? readRef(tenant, server.auth?.ref);
      if (key) {
        const session = await findSession(key, account);
        if (session === undefined) throw fail("OpenWA does not answer, so the account was not signed out. Check that its container is running and try again.", "not_running", 409);
        if (session !== null) {
          if (session.status === "ready") await openwa(key, "POST", `/sessions/${session.id}/logout`);
          const gone = await openwa(key, "DELETE", `/sessions/${session.id}`);
          if (!gone.ok && gone.status !== 404) throw fail("OpenWA did not delete the session.", "unreachable", 502);
        }
        await revokeKeys(key, account);
      }
    } else {
      if (!(await running(TELEGRAM_CONTAINERS.login))) throw fail("The Telegram service is not running, so the account was not signed out. Check its container and try again.", "not_running", 409);
      const out = await docker([...loginExec(server), "python", "-u", "-c", unlinkText()], { timeout: 60_000 });
      if (out.code !== 0) throw fail("Telegram's service did not sign the account out. Try again in a minute.", "unreachable", 502);
    }
    const ref = server.auth?.ref;
    const plan = (cur) => {
      const index = (cur.config?.servers ?? []).findIndex((s) => s?.name === name && normalizeEmail(s.owner) === email);
      if (index < 0) throw fail("There is no such account of yours.", "not_found", 404);
      return planOps(cur, { ops: [{ op: "unset", path: ["servers", index] }, ...(ref && Object.hasOwn(cur.config?.credentials ?? {}, ref) ? [{ op: "unset", path: ["credentials", ref] }] : [])] }, caller.email);
    };
    const result = await change(caller, { credentials: ref ? [{ ref, action: "remove" }] : [], note: `${name} removed` }, { internal: { action, plan } });
    audit.record({ actor: caller, action: "linked-account.remove.end", target: name, outcome: "ok", detail: { kind } });
    return { removed: true, job: result?.job ? { id: result.job.id } : null };
  }

  /** Starts the link of the caller's own account of `body.kind`. */
  async function start(caller, body = {}) {
    const action = "linked-account.start";
    const tenant = await tenantOrThrow(caller, action);
    const kind = typeof body.kind === "string" && Object.hasOwn(KINDS, body.kind) ? body.kind : null;
    if (kind === null) throw fail("Say which account to link.", "invalid", 400);
    const server = mineOf(tenant, kind, emailOf(caller));
    if (!server) {
      audit.record({ actor: caller, action, target: kind, outcome: "denied", detail: { reason: "no account of theirs" } });
      throw fail("You have no such account yet: add it first.", "not_found", 404);
    }
    purge();
    const prior = openFlow(server.name);
    if (prior) return { flow: view(prior) };
    const entry = kind === "whatsapp" ? await startWhatsapp(tenant, caller, server, body, action) : await startTelegram(tenant, caller, server, body, action);
    return { flow: view(entry) };
  }

  async function status(caller, id) {
    await tenantOrThrow(caller, "linked-account.status");
    const entry = own(caller, id);
    if (entry.kind === "whatsapp") await advanceWhatsapp(entry);
    if (entry.endedAt === null && now() > entry.expiresAt) end(entry, "expired");
    return { flow: view(entry) };
  }

  /** Hands the number, the code or the password to the sign-in that asked for it. The value is written to the helper's stdin and forgotten. */
  async function input(caller, id, body = {}) {
    const action = "linked-account.input";
    await tenantOrThrow(caller, action);
    const entry = own(caller, id);
    if (entry.kind !== "telegram") throw fail("This link takes no typed answer.", "not_waiting", 409);
    if (entry.endedAt !== null || entry.awaiting === null || body.field !== entry.awaiting) throw fail("This link is not waiting for that.", "not_waiting", 409);
    const value = SHAPES[body.field]?.(body.value);
    if (value === null || value === undefined) {
      const code = { phone: "bad_phone", code: "bad_code", password: "bad_password" }[body.field];
      throw fail(body.field === "phone" ? "That does not look like a phone number with its country code." : body.field === "code" ? "That does not look like the code Telegram sent." : "Type the password.", code, 422);
    }
    const awaiting = entry.awaiting;
    entry.awaiting = null;
    entry.errorCode = null;
    try {
      entry.child.stdin.write(`${JSON.stringify({ cmd: awaiting, value })}\n`);
    } catch {
      end(entry, "failed", "failed");
    }
    audit.record({ actor: caller, action, target: entry.server, outcome: "ok", detail: { step: awaiting } });
    return { flow: view(entry) };
  }

  async function cancel(caller, id) {
    const action = "linked-account.cancel";
    await tenantOrThrow(caller, action);
    const entry = own(caller, id);
    if (entry.endedAt === null) {
      if (entry.kind === "whatsapp" && entry.key) void openwa(entry.key, "POST", `/sessions/${entry.sessionId}/stop`);
      end(entry, "cancelled");
      audit.record({ actor: caller, action, target: entry.server, outcome: "ok", detail: { kind: entry.kind } });
    }
    return { flow: view(entry) };
  }

  /**
   * Saves the installation's Telegram application (the API id and hash) where the render reads them, and starts the Telegram service with them when an account is already waiting for it. The values are not
   * returned, logged or audited. One application serves every person's account, so an administrator enters it once.
   */
  async function saveKey(caller, body = {}) {
    const action = "linked-account.key";
    const tenant = await tenantOrThrow(caller, action);
    need(tenant, caller, WRITE, action, "telegram");
    need(tenant, caller, KEYS, action, "telegram");
    const apiId = typeof body.apiId === "string" ? body.apiId.trim() : "";
    const apiHash = typeof body.apiHash === "string" ? body.apiHash.trim().toLowerCase() : "";
    if (!/^[0-9]{3,12}$/.test(apiId) || !/^[0-9a-f]{32}$/.test(apiHash)) throw fail("The API id is a number and the API hash is 32 letters and digits, as my.telegram.org shows them.", "bad_key", 422);
    const files = filesOf(tenant);
    writeFileAtomic(fileOf(tenant, files.apiIdFile), `${apiId}\n`);
    writeFileAtomic(fileOf(tenant, files.apiHashFile), `${apiHash}\n`);
    // With no Telegram account in the tenant file nothing is hosted yet: the next account that is added renders with the key.
    const job = hostedOf(tenant, "telegram").length > 0 ? (jobs?.enqueue({ restart: "render", actor: caller, summary: "Telegram key saved", doctor: false }) ?? null) : null;
    keyJob = job?.id ?? null;
    audit.record({ actor: caller, action, target: "telegram", outcome: "ok", detail: {} });
    return { saved: true, job: job ? { id: job.id } : null };
  }

  function close() {
    for (const entry of flows.values()) {
      clearTimeout(entry.timer);
      if (entry.endedAt === null) end(entry, "cancelled");
    }
  }

  return { list, add, remove, start, status, input, cancel, saveKey, close };
}
