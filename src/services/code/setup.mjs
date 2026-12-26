// What Settings, Code asks the service while an administrator sets it up (docs/develop/servers/code.md, "Setting it up from Settings"): the trip to
// Linear that connects Vera's app, and whether what was saved works. The head asks with its key, in the name of the signed-in person.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { tokenProblem } from "./github-check.mjs";

/** How long the approval page in Linear may take. */
const STATE_MS = 10 * 60_000;
/** What was found of GitHub is asked again after this. */
const CHECKS_MS = 60_000;

export const callbackUrl = (domain) => `https://${domain}/api/tenant/code/linear/callback`;

/** Whether a person is an administrator by the tenant file as it is now, so one appointed or dismissed counts at once; nobody where it does not load. */
export const administersFrom = (load, can) => (email) => {
  try {
    const tenant = load();
    return ["settings.write", "credentials.write", "users.manage"].every((capability) => can(tenant, email, capability));
  } catch {
    return false;
  }
};

const digest = (text) => createHash("sha256").update(String(text)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));

/**
 * @param {object} deps
 * @param {string} deps.domain - the installation's.
 * @param {Map<string, ReturnType<typeof import("./linear-app.mjs").createLinearApp>>} deps.linear - Vera's app of each Linear installation.
 * @param {(email: string) => boolean} deps.administers
 * @param {ReturnType<typeof import("./github-app.mjs").createGitHubApp> | null} deps.app - the runs' GitHub App.
 * @param {object[]} deps.projects
 * @param {(project: object) => string} deps.tokenOf - a project's delivery token, read now.
 */
export function createSetup({ domain, linear, administers, app, projects, tokenOf, fetch: send = fetch, now = Date.now, log = () => {} }) {
  /** Trips to Linear under way, by the state each was given: in memory, so a restart ends them and each is begun again. */
  const trips = new Map();
  let refusedAt = null;
  let checked = null;

  const redirectUri = callbackUrl(domain);

  /** `{ installation, person, binding, at }` of the state, which is spent whatever comes of it. */
  function take(state) {
    const trip = trips.get(state);
    trips.delete(state);
    return trip && now() - trip.at < STATE_MS ? trip : null;
  }

  async function connected(app) {
    try {
      await app.accessToken();
      return true;
    } catch (error) {
      // A token Linear did not answer about is not one that was refused.
      return error.kind === "transient";
    }
  }

  async function repository(project, { repo, branch }) {
    const found = { project: project.id, repo, installed: null, protected: null, token: null };
    let token = null;
    try {
      token = tokenOf(project);
    } catch {
      found.token = "token_missing";
    }
    if (token) found.token = (await tokenProblem(token, repo, { fetch: send })) ?? "ok";
    if (!app) return found;
    try {
      found.protected = await app.protects(repo, branch);
      found.installed = true;
    } catch (error) {
      // Minting a token for a repository the App is not installed on is what GitHub answers 404 to.
      if (error.status === 404) found.installed = false;
    }
    return found;
  }

  async function github() {
    let problem = null;
    if (app) {
      try {
        await app.itself();
      } catch (error) {
        problem = error.status === 401 || error.status === 404 ? "app_refused" : "unreachable";
      }
    }
    const repositories = [];
    for (const project of projects) for (const repo of project.repos) repositories.push(await repository(project, repo));
    return { app: app ? { ok: !problem, ...(problem ? { problem } : {}) } : null, repositories };
  }

  const OPS = {
    /** The page of Linear where the app is approved. `binding` is what the head keeps in the administrator's browser. */
    "linear/start"({ email, installation, binding, host }) {
      // Linear sends the browser back to the main domain, where a cookie set on another of the installation's addresses is not.
      if (typeof host !== "string" || host.toLowerCase() !== domain.toLowerCase()) return [409, { error: "main_domain", domain }];
      const vera = linear.get(installation);
      if (!vera) return [404, { error: "no such installation" }];
      if (typeof binding !== "string" || binding.length < 32) return [400, { error: "a binding is required" }];
      for (const [state, trip] of trips) if (now() - trip.at >= STATE_MS || trip.person === email) trips.delete(state);
      const state = randomBytes(24).toString("hex");
      trips.set(state, { installation, person: email, binding, at: now() });
      return [200, { url: vera.authorizeUrl({ state, redirectUri }) }];
    },

    /** What Linear sent the browser back with: taken once, from the same person in the same browser, within ten minutes. */
    async "linear/finish"({ email, binding, state, code, error }) {
      const trip = typeof state === "string" ? take(state) : null;
      if (!trip || trip.person !== email || !same(trip.binding, binding)) return [409, { error: "expired" }];
      if (error || typeof code !== "string" || !code) return [200, { connected: false, problem: "denied" }];
      try {
        const answer = await linear.get(trip.installation).connect(code, { redirectUri });
        return [200, { connected: true, workspace: answer.workspace }];
      } catch (failure) {
        log({ level: "warn", msg: "linear was not connected", installation: trip.installation, error: failure.message });
        return [200, { connected: false, problem: failure.kind === "auth" ? "keys" : "unreachable" }];
      }
    },

    async checks() {
      if (!checked || now() - checked.at >= CHECKS_MS) checked = { at: now(), answer: github() };
      const trackers = [];
      for (const [id, vera] of linear) trackers.push({ id, connected: await connected(vera) });
      return [200, { redirectUri, linear: trackers, webhookRefusedAt: refusedAt, github: await checked.answer }];
    },
  };

  return {
    /** A delivery Linear sent that no signing secret signed. */
    refused() {
      refusedAt = new Date(now()).toISOString();
    },

    async handle(op, body) {
      if (!Object.hasOwn(OPS, op)) return [404, { error: "not found" }];
      if (typeof body?.email !== "string" || !body.email || !administers(body.email)) return [403, { error: "for an administrator" }];
      return OPS[op](body);
    },
  };
}
