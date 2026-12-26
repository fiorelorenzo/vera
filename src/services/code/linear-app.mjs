#!/usr/bin/env node
// Vera's app in a Linear workspace (`actor=app`; docs/develop/servers/code.md, "Vera's app in Linear"): its OAuth tokens, kept sealed in the service's
// state and renewed one at a time. The app's client id and secrets are the tenant's credentials; the tokens are the service's own file,
// because Linear replaces the refresh token at every use.
//
//   node linear-app.mjs connect <installation>                       prints the address that installs the app in the workspace
//   node linear-app.mjs connect <installation> '<address or code>'   exchanges what the browser was sent back with
import { hkdfSync, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRun } from "../../install/run-service.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { open, seal, writeFileAtomic } from "../../secrets/vault.mjs";
import { clientsDir, loadInstallEnv } from "../../tenant/install.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { LINEAR_URL, createLinear } from "./linear.mjs";
import { TrackerError } from "./tracker.mjs";

export const TOKEN_URL = "https://api.linear.app/oauth/token";
export const AUTHORIZE_URL = "https://linear.app/oauth/authorize";
export const APP_SCOPES = "read,write,app:assignable,app:mentionable";
/** Registered in the app as its redirect URL. Nothing listens there: the person copies the address the browser ends up on. */
export const REDIRECT_URI = "http://localhost/vera/linear";
const REFRESH_AHEAD_MS = 3600_000;
const TIMEOUT_MS = 15_000;

/**
 * @param {{ id: string, stateDir: string, clientId: () => string, clientSecret: () => string, fetch?: typeof fetch, now?: () => number }} args
 *   `id` is the installation's; the two readers are asked at each use, so a new value applies without a restart.
 */
export function createLinearApp({ id, stateDir, clientId, clientSecret, fetch: send = fetch, now = Date.now }) {
  const file = join(stateDir, `linear-${id}.token`);
  const pending = join(stateDir, `linear-${id}.connect`);
  const aad = `code/linear/${id}`;
  // Sealed under a key of the client secret, so a copy of the state alone (a backup) holds no usable token.
  const key = () => Buffer.from(hkdfSync("sha256", clientSecret(), "vera-code", aad, 32));
  let refreshing = null;

  function read() {
    try {
      return JSON.parse(open(readFileSync(file, "utf8"), { key: key(), aad }));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new TrackerError("auth", `the stored tokens of the Linear app do not open (${error.message}): connect it again`);
    }
  }

  async function grant(form) {
    let res;
    let body;
    try {
      res = await send(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...form, client_id: clientId(), client_secret: clientSecret() }), signal: AbortSignal.timeout(TIMEOUT_MS) });
      body = await res.json().catch(() => null);
    } catch (error) {
      throw new TrackerError("transient", `Linear was not reached: ${error.message}`);
    }
    if (res.ok && body?.access_token && body.refresh_token) {
      const tokens = { access: body.access_token, refresh: body.refresh_token, expiresAt: now() + (body.expires_in ?? 3600) * 1000 };
      writeFileAtomic(file, `${seal(JSON.stringify(tokens), { key: key(), aad })}\n`);
      return tokens;
    }
    const refused = res.status >= 400 && res.status < 500 && res.status !== 429;
    throw new TrackerError(refused ? "auth" : "transient", `Linear gave no token (${res.status} ${body?.error ?? "no reason"})`);
  }

  async function refresh(old) {
    try {
      return (await grant({ grant_type: "refresh_token", refresh_token: old.refresh })).access;
    } catch (error) {
      // The app may have been connected again while Linear was asked.
      const current = read();
      if (current && current.refresh !== old.refresh) return current.access;
      // A token with time left still works: a Linear that did not answer is asked again at the next call.
      if (error.kind === "transient" && current?.expiresAt > now()) return current.access;
      throw error;
    }
  }

  /** The access token, renewed when it is about to end or when it is `stale`, the one Linear just refused. */
  async function accessToken({ stale } = {}) {
    const tokens = read();
    if (!tokens) throw new TrackerError("auth", "the Linear app is not connected");
    if (tokens.access !== stale && tokens.expiresAt - now() > REFRESH_AHEAD_MS) return tokens.access;
    // One renewal at a time: each replaces the refresh token the next one needs.
    refreshing ??= refresh(tokens).finally(() => (refreshing = null));
    return refreshing;
  }

  /** `fetch` for `createLinear`, signed with the app's token. No usable token reads as Linear refusing one. */
  async function signed(url, init) {
    const call = (token) => send(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
    try {
      const token = await accessToken();
      const res = await call(token);
      return res.status === 401 ? await call(await accessToken({ stale: token })) : res;
    } catch (error) {
      if (error.kind !== "auth") throw error;
      return new Response(JSON.stringify({ errors: [{ message: error.message }] }), { status: 401 });
    }
  }

  /** The tracker adapter of this installation. */
  const tracker = createLinear({ token: () => "", fetch: signed, url: LINEAR_URL });

  return {
    tracker,
    accessToken,

    /** The page that installs the app, where an administrator of the workspace picks its teams. Without a `state` it is the command line's, kept here for its `connect`. */
    authorizeUrl({ state = randomBytes(16).toString("hex"), redirectUri = REDIRECT_URI } = {}) {
      if (redirectUri === REDIRECT_URI) writeFileAtomic(pending, state);
      return `${AUTHORIZE_URL}?${new URLSearchParams({ client_id: clientId(), redirect_uri: redirectUri, response_type: "code", scope: APP_SCOPES, actor: "app", state, prompt: "consent" })}`;
    },

    /** Takes the address the browser was sent back to, or the code in it, and keeps the tokens. */
    async connect(answer, { redirectUri = REDIRECT_URI } = {}) {
      let code = answer.trim();
      if (code.includes("://")) {
        const { searchParams } = new URL(code);
        if (searchParams.get("state") !== readFileSync(pending, "utf8")) throw new Error("that address does not answer the last `connect` of this installation");
        code = searchParams.get("code") ?? "";
      }
      if (!code) throw new Error("there is no code in it");
      await grant({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
      rmSync(pending, { force: true });
      const { viewer, organization } = await tracker.call("query { viewer { name } organization { urlKey } }");
      return { app: viewer.name, workspace: organization.urlKey };
    },
  };
}

/** Reads a credential of the tenant from the copy the code service was given, on each call. */
export function credentialReader(tenant, name) {
  const file = resolveCredentialPath(clientsDir(), tenant, tenant.credentials[name]);
  return () => readFileSync(file, "utf8").trim();
}

/** The app of one installation of the tenant file (`code.installations`). */
export const appOf = (tenant, { id, app }, stateDir) => createLinearApp({ id, stateDir, clientId: credentialReader(tenant, app.clientId), clientSecret: credentialReader(tenant, app.clientSecret) });

async function main([command, id, answer]) {
  loadInstallEnv();
  const tenant = loadTenant(process.env.VERA_TENANT_DIR);
  const linear = tenant.code.installations.filter((each) => each.tracker === "linear");
  const installation = linear.find((each) => each.id === id);
  if (command !== "connect" || !installation) throw new Error(`usage: linear-app.mjs connect <${linear.map((each) => each.id).join("|") || "installation"}> [address or code]`);
  const app = appOf(tenant, installation, process.env.VERA_STATE_DIR ?? resolveRun("code").env.VERA_STATE_DIR);
  if (!answer) {
    process.stdout.write(`Open this as an administrator of the workspace, approve, then run the same command with the address you are sent to, in quotes:\n${app.authorizeUrl()}\n`);
    return;
  }
  const connected = await app.connect(answer);
  process.stdout.write(`Connected: ${connected.app} in ${connected.workspace}.\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[linear-app] ${error.message}`);
    process.exit(1);
  });
}
