// `web_research`: the websearch service's multi-round research, run as the person who asked (`research.mjs` is the loop; this is what it runs on).
//
// What it runs on, and whose it is:
//   model + search  the research model (`models.services.research`, the model `web_search` searches with), through the provider client. An API-key
//                   provider is called with the tenant's key; a plan (`subscription`) is called with the accounts GIVEN TO THE PERSON who asked, in the
//                   order the Settings service's route answers (`/v1/accounts/route`, the signed identity of that person, the same read the head and the
//                   agents' relay make), never the accounts given to the research service: a research run spends the plan of the person who started it.
//   pages           `readPageText` (web-fetch.mjs): the same reader and the same address policy as `web_fetch`. A run cannot open an address the policy refuses.
//   who             the signed identity header of the call (audience `websearch`, `identityServers`), never an argument: a call with none is refused.
//
// A run is bounded (rounds, pages, tokens, seconds: `models.services.research.limits`, defaults in `research.mjs`) and answers with its report or, when
// a cap cut it short, the partial report. The MCP framing of this server is a single JSON answer per call, so there is no progress to stream: the wall-time
// cap is what makes a long run end with something instead of the client's timeout ending it with nothing (the server entry's `timeout` must stay above it).
import { randomBytes } from "node:crypto";
import { credentialRootFor } from "../../render/render-env.mjs";
import { ServiceUnavailableError } from "../../providers/service-subscription.mjs";
import { readApiKey, subscriptionProxyUrl } from "../../providers/subscription-proxy.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";
import { readServiceIdentityKey } from "../../secrets/identity-service.mjs";
import { clientsDir, subscriptionProxyPort } from "../../tenant/install.mjs";
import { DEFAULT_SETTINGS_PORT, SETTINGS_CREDENTIAL } from "../../tenant/tenant.mjs";
import { PLAN_NAME, PoolRouteError, createPoolRoute, unavailableSentence } from "../dispatch/pool-route.mjs";
import { researchTarget, searchSources } from "./provider-search.mjs";
import { runResearch } from "./research.mjs";
import { readPageText } from "./web-fetch.mjs";

/** The runs a service takes at once: each one is up to a dozen page reads and a few dozen model calls of a person's plan. */
export const MAX_CONCURRENT_RUNS = 3;
export const MAX_QUESTION_CHARS = 4_000;
export const MAX_CONTEXT_CHARS = 8_000;

const fail = (text) => ({ isError: true, text });

/**
 * The accounts of a plan the PERSON may spend, in the order to try them, as the provider client asks for them (`plan.prefixes(service)`).
 * A refusal says why, in the words the agents' relay uses: no account given to them, or the ones they hold are not working.
 */
export function personSubscription({ route, proxyUrl, apiKey, person, modelId }) {
  return {
    url: proxyUrl,
    apiKey,
    async prefixes(service) {
      let answer;
      try {
        answer = await route.route({ userId: person.userId, email: person.email, service, model: modelId });
      } catch (err) {
        if (err instanceof PoolRouteError) throw new ServiceUnavailableError(err.message, "route_unavailable");
        throw err;
      }
      if (answer.accounts.length === 0) {
        const plan = PLAN_NAME[service] ?? service;
        throw new ServiceUnavailableError(unavailableSentence(plan, answer.unavailable) ?? `No ${plan} account is given to you, so a research run has nothing to spend. Ask an administrator to give you one under Settings, Models and accounts.`, "no_account");
      }
      return answer.accounts;
    },
  };
}

/**
 * The route to the Settings service, the proxy's address and its client key, for one tenant, from the files and ports this service is given.
 * A service not given them (no Settings key, no proxy key) fails the first call that needs a plan, with the reason; an API-key model needs none of it.
 */
export function tenantPlanAccess(tenant, env = process.env) {
  return {
    route: createPoolRoute({
      settingsUrl: () => `http://127.0.0.1:${tenant.settings?.port ?? DEFAULT_SETTINGS_PORT}`,
      bearer: () => credentialReader(tenant, env)(SETTINGS_CREDENTIAL),
      identityKey: () => readServiceIdentityKey(tenant.id),
    }),
    proxyUrl: subscriptionProxyUrl(subscriptionProxyPort(env)),
    apiKey: () => {
      const key = readApiKey(credentialRootFor(tenant, clientsDir(env)));
      if (!key) throw new ServiceUnavailableError("the research service cannot reach the subscription proxy: its client key is not set up for this service", "proxy_not_configured");
      return key;
    },
  };
}

/**
 * @param {object} deps
 * @param {() => import("../../tenant/tenant.mjs").Tenant} deps.tenant - the tenant, read at each call (a limit changed in Settings applies to the next run).
 * @param {(headers: Record<string, unknown>) => { ok: true, caller: { userId: string, email: string } } | { ok: false, reason: string }} deps.authorize - the signed identity of the call.
 * @param {(tenant: object) => (name: string) => string} [deps.readCredentialFor]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {(tenant: object) => { route: { route: Function }, proxyUrl: string, apiKey: () => string }} [deps.planAccessFor]
 * @param {object} [deps.pageOptions] - `readPageText`'s test options (`transport`, `resolver`).
 * @param {typeof readPageText} [deps.readPage]
 * @param {() => number} [deps.now]
 * @param {(line: string) => void} [deps.log]
 */
export function createWebResearch({ tenant: tenantNow, authorize, readCredentialFor = credentialReader, fetchImpl, planAccessFor = tenantPlanAccess, pageOptions = {}, readPage = readPageText, now = Date.now, log = (line) => process.stderr.write(`${line}\n`) }) {
  let active = 0;
  return {
    /** The tool body: `{ isError, text }`. */
    async webResearch(args, headers = {}) {
      const question = String(args?.question ?? "").trim();
      if (!question) return fail("question is required");
      if (question.length > MAX_QUESTION_CHARS) return fail(`the question is longer than ${MAX_QUESTION_CHARS} characters: state what to find out, and put what is already known in context`);
      const context = String(args?.context ?? "").trim();
      if (context.length > MAX_CONTEXT_CHARS) return fail(`context is longer than ${MAX_CONTEXT_CHARS} characters`);

      const checked = authorize(headers);
      if (!checked.ok) return fail(`web_research acts as the signed-in person and this call names none (${checked.reason})`);
      const person = { userId: checked.caller.userId, email: checked.caller.email };

      let tenant;
      try {
        tenant = tenantNow();
      } catch (err) {
        return fail(String(err?.message ?? err));
      }
      const target = researchTarget(tenant, {
        readCredential: readCredentialFor(tenant),
        fetchImpl,
        subscriptionFor: (modelId) => personSubscription({ ...planAccessFor(tenant), person, modelId }),
      });
      if (target.error) return target.error;

      if (active >= MAX_CONCURRENT_RUNS) return fail(`${MAX_CONCURRENT_RUNS} research runs are already in progress: try again when one has finished`);
      active += 1;
      const id = randomBytes(3).toString("hex");
      try {
        const result = await runResearch({
          question,
          context,
          limits: tenant.models.services.research?.limits,
          complete: (request) => target.client.call({ model: target.modelId, ...request }),
          search: ({ query, timeoutMs }) => searchSources(target, { query, timeoutMs }),
          readPage: (url, options) => readPage(url, { ...pageOptions, ...options }),
          now,
          log: (line) => log(`[websearch] research ${id} ${line}`),
        });
        log(`[websearch] research ${id} ended: ${result.stop}, ${result.rounds} rounds, ${result.sources.length} pages, ${result.tokens} tokens, ${Math.round(result.elapsedMs / 1000)} s`);
        return { isError: false, text: result.markdown };
      } catch (err) {
        // What reaches here is a run that could do nothing (a refused page is recorded in the report, never an error of the run).
        return fail(String(err?.message ?? err));
      } finally {
        active -= 1;
      }
    },
  };
}
