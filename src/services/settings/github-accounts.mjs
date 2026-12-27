// People's sign-ins to the installation's GitHub App, and the making of that App from a manifest (docs/develop/servers/code-access.md).
//
// A person's user token is sealed with that person's key (`src/secrets/vault.mjs`) and kept in the head's database (`veragithubaccounts`, one document per
// person), so it is in the backup and more than one process can use it. A sign-in or a manifest in progress is a document of
// `veragithubflows`, consumed once and tied to the browser that started it by a value only that browser holds. No timer: what expired
// is removed when the next flow starts.
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { authorizeUrl, createGitHubUser, GITHUB_WEB } from "../code/github-user.mjs";
import { openSealed, resealEnvelope, sealFor } from "../../secrets/vault.mjs";
import { ObjectId } from "mongodb";
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { ChangeError } from "./changes.mjs";
import { CAPABILITY } from "./fields.mjs";
import { refusedMessage } from "./own-accounts.mjs";
import { accountAccess } from "../../tenant/capabilities.mjs";

export const ACCOUNTS = "veragithubaccounts";
export const FLOWS = "veragithubflows";
const FLOW_MS = 10 * 60_000;
/** A manifest is filled in on GitHub by a person, who has an hour. */
const APP_FLOW_MS = 60 * 60_000;
/** A token this close to its end is renewed first. */
const RENEW_MS = 5 * 60_000;
/** The pages of the head a sign-in may come back to: a project's (`?code=link` reopens its repository dialog) or Settings. */
const RETURN_TO = /^\/(projects\/[0-9a-f]{24}(\?code=link)?|settings(\?area=[a-z-]{1,30})?)?$/;
const ORGANIZATION = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const ADMIN = [CAPABILITY.write, CAPABILITY.credentials, CAPABILITY.users];

const random = () => randomBytes(32).toString("base64url");
const hashOf = (value) => createHash("sha256").update(String(value ?? "")).digest();
const invalid = (message, code = "invalid", status = 422) => new ChangeError(message, { code, status });

/** The App of the installation and what it can do: `signIn` once it has the two values a person's sign-in takes. */
export function appOf(tenant) {
  const app = tenant?.code?.githubApp;
  return app ? { ...app, signIn: Boolean(app.clientId && app.clientSecret) } : null;
}

/** The head's public address, which GitHub redirects back to. */
export const publicBase = (tenant) => `https://${tenant.domain}`;

const signInAad = (tenantId, userId) => `${tenantId}/github-user/${userId}`;

/**
 * Seals every stored sign-in that is not under its person's key with it: what an update and a rekey owe the database, as they owe the files. A document somebody
 * changed meanwhile is left for the next run. `{ moved, failed: [{ id, error }] }`.
 */
export async function resealSignIns({ db, tenantId, env = process.env }) {
  const accounts = db.collection(ACCOUNTS);
  const report = { moved: 0, failed: [] };
  for (const doc of await accounts.find({ sealed: { $exists: true } }).toArray()) {
    try {
      // Their address too, so the key that holds their other secrets holds this one.
      const user = ObjectId.isValid(doc._id) ? await db.collection("users").findOne({ _id: new ObjectId(doc._id) }, { projection: { email: 1 } }) : null;
      const next = resealEnvelope(doc.sealed, { aad: signInAad(tenantId, doc._id), env, also: user?.email ? { email: normalizeEmail(user.email) } : undefined });
      if (next !== null) report.moved += (await accounts.updateOne({ _id: doc._id, sealed: doc.sealed }, { $set: { sealed: next } })).matchedCount;
    } catch (error) {
      report.failed.push({ id: `github-sign-in/${doc._id}`, error: error.message });
    }
  }
  return report;
}

/**
 * @param {object} deps
 * @param {() => Promise<object | null>} deps.tenantNow - the tenant file as it is.
 * @param {(tenant: object, ref: string) => string} deps.credential - the value of a credential the file declares.
 * @param {{ db: () => Promise<object> }} deps.mongo
 * @param {(userId: string) => Promise<{ userId: string, email: string } | null>} deps.person - null for who left or is a guest.
 * @param {(tenant: object, email: string, capability: string) => boolean} deps.can
 * @param {(caller: object, made: object) => Promise<unknown>} deps.keepApp - writes the App GitHub made into the configuration (`code-setup.mjs`).
 * @param {{ record: (entry: object) => void }} deps.audit
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {typeof fetch} [deps.fetch] - GitHub's, injected by tests.
 * @param {() => number} [deps.now]
 */
export function createGitHubAccounts({ tenantNow, credential, mongo, person, can, keepApp, audit, env = process.env, fetch: send = fetch, now = Date.now }) {
  const github = createGitHubUser({ fetch: send });
  /** One renewal per person at a time in this process: GitHub takes a refresh token once. */
  const renewing = new Map();

  const collection = async (name) => (await mongo.db()).collection(name);
  const aad = (tenant, userId) => signInAad(tenant.id, userId);
  const sealed = (tenant, userId, tokens, email) => sealFor(JSON.stringify(tokens), { aad: aad(tenant, userId), tenant, env, also: email ? { email: normalizeEmail(email) } : undefined });

  async function signInApp() {
    const tenant = await tenantNow();
    const app = appOf(tenant);
    if (!app?.signIn) throw invalid("this installation has no GitHub App people can sign in to", "not_configured", 404);
    return { tenant, app, clientId: app.clientId, clientSecret: credential(tenant, app.clientSecret) };
  }

  /** The signed-in person, refused for who left the installation or is a guest. */
  async function member(caller) {
    const found = caller?.userId ? await person(caller.userId) : null;
    if (!found) throw invalid("not found", "not_found", 404);
    return found;
  }

  async function start(flow, ttl) {
    const flows = await collection(FLOWS);
    await flows.deleteMany({ expiresAt: { $lt: new Date(now()) } });
    const state = random();
    const binding = random();
    await flows.insertOne({ _id: state, ...flow, binding: hashOf(binding).toString("hex"), expiresAt: new Date(now() + ttl) });
    return { state, binding };
  }

  /** The flow `state` names, once, and only for the browser that started it. */
  async function consume(kind, state, binding) {
    const flows = await collection(FLOWS);
    const flow = typeof state === "string" && typeof binding === "string" ? await flows.findOne({ _id: state, kind }) : null;
    if (!flow || flow.expiresAt.getTime() < now() || !timingSafeEqual(Buffer.from(flow.binding, "hex"), hashOf(binding))) throw invalid("this sign-in was not started in this browser, or took too long: start again", "stale_flow", 403);
    const { deletedCount } = await flows.deleteOne({ _id: state });
    if (deletedCount !== 1) throw invalid("this sign-in was already used", "stale_flow", 403);
    return flow;
  }

  const forgetAccount = async (userId) => void (await (await collection(ACCOUNTS)).deleteOne({ _id: userId }));

  /** The person's live token with who they are on GitHub, or null where they have to sign in (again). */
  async function tokenFor(userId) {
    const doc = await (await collection(ACCOUNTS)).findOne({ _id: userId });
    if (!doc) return null;
    const tenant = await tenantNow();
    let tokens;
    try {
      tokens = JSON.parse(openSealed(doc.sealed, { aad: aad(tenant, userId), env }));
    } catch {
      return null;
    }
    const who = { githubId: doc.githubId, login: doc.login };
    if (tokens.accessExpiresAt === null || tokens.accessExpiresAt - now() > RENEW_MS) return { ...who, token: tokens.access };
    let renewal = renewing.get(userId);
    if (!renewal) {
      renewal = renew(userId, doc, tokens).finally(() => renewing.delete(userId));
      renewing.set(userId, renewal);
    }
    const access = await renewal;
    return access ? { ...who, token: access } : null;
  }

  async function renew(userId, doc, tokens) {
    const { tenant, clientId, clientSecret } = await signInApp();
    const accounts = await collection(ACCOUNTS);
    if (!tokens.refresh || (tokens.refreshExpiresAt !== null && tokens.refreshExpiresAt <= now())) {
      await accounts.deleteOne({ _id: userId, sealed: doc.sealed });
      return null;
    }
    let fresh;
    try {
      fresh = await github.refresh({ clientId, clientSecret, refresh: tokens.refresh }, now());
    } catch (error) {
      if (!error.refused) throw error;
      // Another process may have renewed it a moment ago, which ends this refresh token and not the person's sign-in.
      const current = await accounts.findOne({ _id: userId });
      if (current && current.sealed !== doc.sealed) return JSON.parse(openSealed(current.sealed, { aad: aad(tenant, userId), env })).access;
      await accounts.deleteOne({ _id: userId, sealed: doc.sealed });
      return null;
    }
    const next = sealed(tenant, userId, fresh);
    const { matchedCount } = await accounts.updateOne({ _id: userId, sealed: doc.sealed }, { $set: { sealed: next } });
    if (matchedCount === 0) {
      // The document was sealed again while GitHub was asked (a move to a new key). The refresh token just used is spent, so the new one still has to be written.
      const current = await accounts.findOne({ _id: userId });
      if (current?.sealed && JSON.parse(openSealed(current.sealed, { aad: aad(tenant, userId), env })).refresh === tokens.refresh) {
        await accounts.updateOne({ _id: userId, sealed: current.sealed }, { $set: { sealed: next } });
      }
    }
    return fresh.access;
  }

  /**
   * Signs the person out: the App's authorisation is taken back on GitHub where it can be, and the token is deleted here. Where it could not
   * be taken back, that alone stays written (`unrevoked`), so that erasing the person later says so.
   */
  async function signOut(userId) {
    const accounts = await collection(ACCOUNTS);
    if (!(await accounts.findOne({ _id: userId }))) return;
    let revoked = false;
    try {
      const held = await tokenFor(userId);
      if (held) {
        const { clientId, clientSecret } = await signInApp();
        await github.revoke({ clientId, clientSecret, access: held.token });
        revoked = true;
      }
    } catch {
      // The copy here is what a chat could use: it goes whether or not GitHub answered.
    }
    await (revoked ? forgetAccount(userId) : keepUnrevoked(userId));
  }

  /** Of a sign-in that could not be taken back, only that: the token and the GitHub name go. */
  const keepUnrevoked = async (userId) => void (await (await collection(ACCOUNTS)).updateOne({ _id: userId }, { $set: { unrevoked: true }, $unset: { sealed: "", githubId: "", login: "", connectedAt: "" } }, { upsert: true }));

  return {
    github,
    tokenFor,
    /** A token GitHub refused is no sign-in any more. */
    refused: forgetAccount,

    /** `resealSignIns` over this installation's database, asked only where people can sign in at all. */
    async reseal() {
      const tenant = await tenantNow();
      return appOf(tenant)?.signIn ? resealSignIns({ db: await mongo.db(), tenantId: tenant.id, env }) : { moved: 0, failed: [] };
    },

    async status(caller) {
      const found = await member(caller);
      const tenant = await tenantNow();
      const app = appOf(tenant);
      const doc = app?.signIn ? await (await collection(ACCOUNTS)).findOne({ _id: found.userId }) : null;
      return {
        app: app ? { signIn: app.signIn, installUrl: app.slug ? `${GITHUB_WEB}/apps/${app.slug}/installations/new` : null } : null,
        account: doc?.login ? { login: doc.login } : null,
        canSetUp: ADMIN.every((capability) => can(tenant, found.email, capability)),
      };
    },

    async startSignIn(caller, { returnTo } = {}) {
      const found = await member(caller);
      const { tenant, clientId } = await signInApp();
      // Signing in again where one is signed in already is not connecting a new account.
      if (accountAccess(tenant, found.email, "github") === null && !(await (await collection(ACCOUNTS)).findOne({ _id: found.userId }))?.login) {
        audit.record({ actor: caller, action: "github.sign_in", outcome: "denied", detail: { reason: "not allowed here" } });
        throw invalid(refusedMessage(tenant, "github"), "forbidden", 403);
      }
      const verifier = random();
      const { state, binding } = await start({ kind: "user", userId: found.userId, verifier, returnTo: RETURN_TO.test(returnTo ?? "") ? returnTo : "/" }, FLOW_MS);
      return { url: authorizeUrl({ clientId, redirectUri: `${publicBase(tenant)}/api/tenant/github/callback`, state, verifier }), binding };
    },

    /** GitHub's answer as the head received it; the binding says whose it is. */
    async finishSignIn({ state, code, binding } = {}) {
      const flow = await consume("user", state, binding);
      // The person said no on GitHub's page: back where they were, signed in as before.
      if (typeof code !== "string" || code === "") return { returnTo: flow.returnTo };
      const found = await member({ userId: flow.userId });
      const { tenant, clientId, clientSecret } = await signInApp();
      const tokens = await github.exchange({ clientId, clientSecret, code, verifier: flow.verifier, redirectUri: `${publicBase(tenant)}/api/tenant/github/callback` }, now());
      const user = await github.get(tokens.access, "/user");
      await (await collection(ACCOUNTS)).updateOne({ _id: found.userId }, { $set: { githubId: user.id, login: user.login, sealed: sealed(tenant, found.userId, tokens, found.email), connectedAt: new Date(now()) }, $unset: { unrevoked: "" } }, { upsert: true });
      audit.record({ actor: { email: found.email }, action: "github.sign_in", outcome: "ok", detail: {} });
      return { returnTo: flow.returnTo };
    },

    async signOut(caller) {
      const found = await member(caller);
      await signOut(found.userId);
      audit.record({ actor: caller, action: "github.sign_out", outcome: "ok", detail: {} });
      return { signedOut: true };
    },

    /**
     * What GitHub's page for a new App is sent: the manifest of an App that reads code and files a plan's issues as the person who
     * approves it (and on their boards); it writes code and pull requests only where Vera Code already runs.
     */
    async startApp(caller, { organization } = {}) {
      const found = await member(caller);
      const tenant = await tenantNow();
      if (!ADMIN.every((capability) => can(tenant, found.email, capability))) throw invalid("only an administrator creates the GitHub App", "forbidden", 403);
      if (appOf(tenant)) throw invalid("this installation already has a GitHub App", "conflict", 409);
      if (organization && !ORGANIZATION.test(organization)) throw invalid("Organization: its name on GitHub, as in github.com/<name>");
      const base = publicBase(tenant);
      const code = tenant.features.code;
      const { state, binding } = await start({ kind: "app", userId: found.userId, email: found.email, returnTo: "/settings?area=code" }, APP_FLOW_MS);
      const manifest = {
        name: `Vera ${tenant.domain}`.slice(0, 34),
        url: base,
        redirect_url: `${base}/api/tenant/github/app/callback`,
        callback_urls: [`${base}/api/tenant/github/callback`],
        public: false,
        default_permissions: { contents: code ? "write" : "read", metadata: "read", issues: "write", pull_requests: code ? "write" : "read", organization_projects: "write" },
      };
      return { action: `${GITHUB_WEB}${organization ? `/organizations/${organization}` : ""}/settings/apps/new?state=${state}`, manifest: JSON.stringify(manifest), binding };
    },

    async finishApp({ state, code, binding } = {}) {
      const flow = await consume("app", state, binding);
      if (typeof code !== "string" || code === "") return { returnTo: flow.returnTo };
      const found = await member({ userId: flow.userId });
      const made = await github.convertManifest(code);
      await keepApp({ userId: found.userId, email: found.email }, { appId: made.id, privateKey: made.pem, slug: made.slug, clientId: made.client_id, clientSecret: made.client_secret });
      return { returnTo: flow.returnTo };
    },

    /** For a person whose access was ended: their token, taken back on GitHub where it can be, and what they had started. */
    async drop(userId) {
      await signOut(userId);
      await (await collection(FLOWS)).deleteMany({ userId });
    },

    /**
     * What erasing a person takes from here, asked strictly: `revoked` is false where GitHub was never made to take its authorisation
     * back. Where GitHub did not answer it throws and the token stays, so that it is asked again. What was not taken back stays written until
     * the erasure is over (`settle`), so a run cut off and taken up again still says so.
     * @returns {Promise<{ had: boolean, revoked: boolean }>}
     */
    async forget(userId) {
      await (await collection(FLOWS)).deleteMany({ userId });
      if (!(await (await collection(ACCOUNTS)).findOne({ _id: userId }))) return { had: false, revoked: true };
      let revoked = false;
      try {
        const held = await tokenFor(userId);
        if (held) {
          const { clientId, clientSecret } = await signInApp();
          // 404 is GitHub's answer for an authorisation that no longer stands, which is what was asked.
          await github.revoke({ clientId, clientSecret, access: held.token }).catch((error) => {
            if (error.status !== 404) throw error;
          });
          revoked = true;
        }
      } catch (error) {
        const unanswered = error.code !== "not_configured" && (error.status === undefined || error.status >= 500 || error.rateLimited);
        if (unanswered) throw error;
      }
      if (revoked) await forgetAccount(userId);
      else await keepUnrevoked(userId);
      return { had: true, revoked };
    },

    /** The erasure is over: what was left written of a sign-in that could not be taken back goes too. */
    async settle(userId) {
      await (await collection(ACCOUNTS)).deleteOne({ _id: userId, unrevoked: true });
    },
  };
}
