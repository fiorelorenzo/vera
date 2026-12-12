// LOR-1149: how a service of the installation (Settings, dispatch) asks the secrets broker (`src/services/secrets-broker`), in core so that neither depends on the broker's own package. One function per route of `http.mjs`, each answering the broker's own body or throwing a
// `BrokerError` with its status, code and sentence; an unreachable broker is a 503 `unavailable`, which the callers turn into their own "try again" and never into a value read from elsewhere.
import { readFileSync } from "node:fs";
import { brokerKeyPathFor, brokerUrlFor } from "./broker-key.mjs";

export class BrokerError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const TIMEOUT_MS = 10_000;

/**
 * @param {{ url?: string, key?: () => string, fetchFn?: typeof fetch, env?: NodeJS.ProcessEnv }} options `key` is read at each call (the file is made by `render`, which may run after this process starts).
 */
export function createBrokerClient({ env = process.env, url = brokerUrlFor(env), key, fetchFn = fetch } = {}) {
  const keyOf =
    key ??
    (() => {
      const file = brokerKeyPathFor(env);
      return file ? readFileSync(file, "utf8").trim() : "";
    });

  async function call(method, path, body, token) {
    let bearer;
    try {
      bearer = token ?? keyOf();
    } catch {
      throw new BrokerError(503, "unavailable", "the broker's key cannot be read");
    }
    let answer;
    try {
      answer = await fetchFn(`${url}${path}`, {
        method,
        headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new BrokerError(503, "unavailable", "the secrets broker does not answer");
    }
    const json = await answer.json().catch(() => null);
    if (answer.ok && json !== null && typeof json === "object") return json;
    if (json !== null && typeof json === "object" && typeof json.code === "string") throw new BrokerError(answer.status, json.code, String(json.message ?? json.code).slice(0, 300));
    throw new BrokerError(503, "unavailable", `the secrets broker answered ${answer.status}`);
  }

  return {
    grants: (caller) => call("POST", "/v1/grants", { caller }),
    issue: (caller, { secret, ttlSec, reveal, scope } = {}) => call("POST", "/v1/leases", { caller, secret, ...(ttlSec === undefined ? {} : { ttlSec }), ...(reveal ? { reveal: true } : {}), ...(scope === undefined ? {} : { scope }) }),
    use: (caller, id) => call("POST", `/v1/leases/${encodeURIComponent(id)}/value`, { caller }),
    release: (caller, id) => call("POST", `/v1/leases/${encodeURIComponent(id)}/release`, { caller }),
    revoke: (filter, by) => call("POST", "/v1/leases/revoke", { ...filter, ...(by ? { by } : {}) }),
    list: (filter = {}) => call("GET", `/v1/leases${Object.keys(filter).length ? `?${new URLSearchParams(filter)}` : ""}`),
    /** LOR-1151: a person's yes to a lease (`once` for `caller`, or `standing` for a scope), the approvals, one taken back, and who held which key (from the audit chain). */
    approve: (approval, by) => call("POST", "/v1/approvals", { ...approval, ...(by ? { by } : {}) }),
    approvals: (filter = {}) => call("GET", `/v1/approvals${Object.keys(filter).length ? `?${new URLSearchParams(filter)}` : ""}`),
    withdraw: (id, by) => call("POST", `/v1/approvals/${encodeURIComponent(id)}/withdraw`, by ? { by } : {}),
    access: (filter = {}) => call("GET", `/v1/access${Object.keys(filter).length ? `?${new URLSearchParams(Object.entries(filter).map(([k, v]) => [k, String(v)]))}` : ""}`),
    mintJob: (job, by) => call("POST", "/v1/job-tokens", { ...job, ...(by ? { by } : {}) }),
    revokeJob: (job, by) => call("POST", `/v1/job-tokens/${encodeURIComponent(job)}/revoke`, by ? { by } : {}),
    /** What a job does with its own token: it names no caller. */
    asJob: (token) => ({
      grants: () => call("POST", "/v1/grants", {}, token),
      issue: ({ secret, ttlSec, reveal, scope } = {}) => call("POST", "/v1/leases", { secret, ...(ttlSec === undefined ? {} : { ttlSec }), ...(reveal ? { reveal: true } : {}), ...(scope === undefined ? {} : { scope }) }, token),
      use: (id) => call("POST", `/v1/leases/${encodeURIComponent(id)}/value`, {}, token),
      release: (id) => call("POST", `/v1/leases/${encodeURIComponent(id)}/release`, {}, token),
    }),
  };
}
