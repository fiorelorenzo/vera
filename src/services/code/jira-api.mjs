// One request to Jira Cloud's REST API, and what its failures mean to the service. A service account's scoped API token is good only through
// `api.atlassian.com/ex/jira/<cloudId>`, sent as a bearer (docs/develop/servers/code.md, "Cards of Jira").
import { TrackerError } from "./tracker.mjs";

const TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_S = 60;

/**
 * @param {object} args
 * @param {string | (() => Promise<string>)} args.api - where the REST API answers, with no trailing slash.
 * @param {() => string} args.authorization - the whole `authorization` header, read on every request.
 * @param {typeof fetch} [args.fetch]
 * @param {() => number} [args.now]
 * @returns {(method: string, path: string, body?: object) => Promise<any>} `{}` for an empty answer.
 */
export function jiraCall({ api, authorization, fetch: send = fetch, now = Date.now }) {
  return async (method, path, body) => {
    const base = typeof api === "function" ? await api() : api;
    let res;
    let text;
    try {
      res = await send(`${base}${path}`, { method, headers: { accept: "application/json", authorization: authorization(), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
    } catch (error) {
      throw new TrackerError("transient", `Jira was not reached: ${error.message}`);
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      // Not Jira's answer: a proxy's page.
    }
    if (res.ok && data !== null) return data;
    // Jira names the field it refuses, so a site that requires one says which.
    const reason = [...(data?.errorMessages ?? []), ...Object.entries(data?.errors ?? {}).map(([field, why]) => `${field}: ${why}`)].join("; ") || `Jira answered ${res.status}`;
    let failure;
    if (res.status === 429) failure = new TrackerError("rate-limited", reason, { resetAt: now() + (Number(res.headers.get("retry-after")) || DEFAULT_RETRY_S) * 1000 });
    // A 403 is one project or one permission the account lacks, never the token.
    else if (res.status === 401) failure = new TrackerError("auth", reason);
    else failure = new TrackerError(res.status >= 400 && res.status < 500 ? "permanent" : "transient", reason);
    failure.status = res.status;
    throw failure;
  };
}
