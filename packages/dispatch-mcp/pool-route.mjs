// How the dispatch service asks which accounts of the subscription pool a person may spend (LOR-811). There is ONE place that decides it, the Settings service's
// `GET /v1/accounts/route?service=claude|codex` (the signed identity of the person, audience `settings`): which accounts, in which order, and, with the person's automatic
// switch off, exactly the one they chose. The agents' relay (`agent-relay.mjs`) and the reservation of a run both ask it as the run's person; neither re-implements the
// order, so a change of what the route answers applies to coding agents with no change here.
//
// The identity is signed here, with the installation's identity key the host services already hold, from the user id and email a run's token or record carries
// (`signIdentity`): never from a request, a body or a model's output.
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { signIdentity } from "@assistant/core/identity.mjs";

export const ROUTE_TIMEOUT_MS = 5_000;
export const POOL_SERVICES = ["claude", "codex"];
/** A plan as the person knows it. */
export const PLAN_NAME = { claude: "Claude", codex: "ChatGPT" };

/** The Settings service could not say which accounts a person may spend. `status` is what to answer a caller with. */
export class PoolRouteError extends Error {
  constructor(message, status = 503) {
    super(message);
    this.name = "PoolRouteError";
    this.status = status;
  }
}

/**
 * @param {object} deps
 * @param {() => string} deps.settingsUrl - the Settings service's origin (`http://127.0.0.1:<port>`).
 * @param {() => string} deps.bearer - the key the Settings service wants of its callers (`SETTINGS_API_KEY`).
 * @param {() => string | null} deps.identityKey - the installation's identity key.
 * @param {typeof fetch} [deps.fetch]
 * @param {() => number} [deps.now]
 */
export function createPoolRoute({ settingsUrl, bearer, identityKey, fetch: fetchImpl = globalThis.fetch, now = Date.now }) {
  /**
   * The request's address and headers for one person and service: nothing a request or a model said goes into either, but the model of a run, which only narrows the
   * accounts (the Settings service returns the ones given to the person FOR THAT MODEL, LOR-835): it is a query value, encoded, and checked there against the grants.
   */
  function requestOf({ userId, email, service, model }) {
    if (!POOL_SERVICES.includes(service)) throw new PoolRouteError(`the pool has no "${service}" plan`, 500);
    let key = null;
    let token = null;
    try {
      key = identityKey();
      token = bearer();
    } catch {
      // A key that cannot be read (not provisioned, not copied to this service) is the same answer as no key: the person's accounts cannot be told.
    }
    if (!key || !token) throw new PoolRouteError("the Settings service cannot be asked which accounts are given to this person: this service holds no key for it", 503);
    return {
      url: `${settingsUrl()}/v1/accounts/route?service=${service}${typeof model === "string" && model !== "" ? `&model=${encodeURIComponent(model)}` : ""}`,
      headers: { accept: "application/json", authorization: `Bearer ${token}`, "x-assistant-identity": signIdentity({ uid: userId, email, aud: "settings" }, key, { now: now(), ttlSec: 30 }) },
    };
  }

  return {
    /**
     * `{ accounts: string[], autoSwitch: boolean, unavailable: [...] }`: the prefixes the person may spend on `service`, in the order to try them, and the accounts they hold that are not working now.
     * @throws {PoolRouteError}
     */
    async route({ userId, email, service, model }) {
      const { url, headers } = requestOf({ userId, email, service, model });
      let response;
      try {
        response = await fetchImpl(url, { headers, redirect: "error", signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS) });
      } catch {
        throw new PoolRouteError("the Settings service did not answer, so the accounts given to this person cannot be told", 503);
      }
      return answerOf(response.status, response.ok ? await response.json().catch(() => null) : null);
    },
    /**
     * What the route says of one plan for the person, `{ accounts, autoSwitch, unavailable }`, asked synchronously (the reservation of a run is not asynchronous), so the
     * question is the route's own and not a second reading of the pool. A Settings service that does not answer is `null`: the run is refused at reservation with the
     * sentence that says to get an account given, or goes on its installation key where there is one.
     */
    inspectSync({ userId, email, service, timeoutMs = ROUTE_TIMEOUT_MS }) {
      let request;
      try {
        request = requestOf({ userId, email, service });
      } catch (err) {
        if (err instanceof PoolRouteError && err.status === 503) return null;
        throw err;
      }
      const got = fetchJsonSync(request.url, request.headers, timeoutMs);
      if (got === null) return null;
      try {
        return answerOf(got.status, got.json);
      } catch {
        return null;
      }
    },
    /** Whether the person holds a usable account of `service`: the same question as `inspectSync`, answered as a yes or a no. */
    holdsSync(who) {
      return (this.inspectSync(who)?.accounts.length ?? 0) > 0;
    },
  };
}

/** The route's answer, validated: a status that is not 200 or a body of another shape is an error, never an empty list. */
function answerOf(status, json) {
  if (status !== 200 || !json || !Array.isArray(json.accounts)) throw new PoolRouteError(`the Settings service answered ${status} to the accounts route`, 503);
  const accounts = [...new Set(json.accounts.map((account) => account?.prefix).filter((prefix) => typeof prefix === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(prefix)))];
  return { accounts, autoSwitch: json.autoSwitch !== false, unavailable: unavailableOf(json.unavailable) };
}

const STATE_WORDS = { expired: "is signed out and has to be signed in again", disabled: "is switched off", error: "is not working" };

/** The accounts the person holds that are not working, as the route names them (`[{ id, label, state, resetsAt }]`); anything of another shape is dropped. */
function unavailableOf(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && typeof entry.id === "string" && typeof entry.label === "string")
    .slice(0, 20)
    .map((entry) => ({ id: entry.id, label: entry.label.slice(0, 120), state: typeof entry.state === "string" ? entry.state : "error", resetsAt: typeof entry.resetsAt === "string" && Number.isFinite(Date.parse(entry.resetsAt)) ? entry.resetsAt : null }));
}

/**
 * Why a person who holds accounts of a plan has none to spend, as a sentence naming them: `null` when the route lists none held (the caller says none is given). `plan` is the plan's
 * name for the person ("Claude", "ChatGPT").
 */
export function unavailableSentence(plan, unavailable) {
  if (!Array.isArray(unavailable) || unavailable.length === 0) return null;
  const parts = unavailable.map((account) => {
    const reset = account.resetsAt ? `, its window resets at ${new Date(account.resetsAt).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
    return `${account.label} ${STATE_WORDS[account.state] ?? STATE_WORDS.error}${reset}`;
  });
  const several = unavailable.length > 1;
  return `The ${plan} account${several ? "s" : ""} given to you ${several ? "are" : "is"} not usable right now (${parts.join("; ")}). Try again in a few minutes${unavailable.some((a) => a.state === "expired") ? ", or ask an administrator to sign it in again under Settings, Models and accounts" : ""}.`;
}

const WORKER = `
const { workerData } = require("node:worker_threads");
const { port, flag, url, headers, timeoutMs } = workerData;
const finish = (message) => { port.postMessage(message); Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); };
fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) })
  .then(async (response) => finish({ status: response.status, json: await response.json().catch(() => null) }))
  .catch(() => finish(null));
`;

/**
 * One GET answered as `{ status, json }`, or null when it did not answer in time, by a thread that does the request while this one waits: a plain function for the places
 * that are not asynchronous. The caller's own event loop is held for as long as the request takes (a loopback call to a service on the same box, a few milliseconds), and
 * a service in this same process could never answer it: the Settings service is another process.
 */
export function fetchJsonSync(url, headers, timeoutMs = ROUTE_TIMEOUT_MS) {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(WORKER, { eval: true, workerData: { port: port2, flag, url, headers, timeoutMs }, transferList: [port2] });
  worker.on("error", () => {});
  try {
    Atomics.wait(flag, 0, 0, timeoutMs + 2_000);
    return receiveMessageOnPort(port1)?.message ?? null;
  } finally {
    port1.close();
    void worker.terminate();
  }
}
