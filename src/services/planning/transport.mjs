// What a plan reads and writes on a person's trackers and project pages, always as that person (docs/develop/servers/planning.md,
// "Whose access"). The head is the one holder of the connectors' sign-ins; for GitHub it asks the Settings service, which holds
// the person's sign-in to the installation's App. Nothing of a token is ever seen here: the planning service says who and what,
// with its own bearer (`PLANNING_API_KEY`).

/** Longer than the head's own wait for a tracker, so that a slow one is told apart from a head that is gone. */
const TIMEOUT_MS = 60_000;

/**
 * A call that did not get through. `state` says why: `needs_sign_in`, `no_access`, `denied` (an administrator's rule),
 * `rate_limited` (with `resetAt`), `timeout` (it may still reach the tracker) or `error`. A tracker that answered with an error
 * of its own is an `Error` with `tool: true` and no `state`.
 */
export class TransportError extends Error {
  constructor(message, { state = "error", resetAt } = {}) {
    super(message);
    this.name = "TransportError";
    this.state = state;
    if (resetAt) this.resetAt = resetAt;
  }
}

/**
 * @param {object} deps
 * @param {string} deps.url - the head.
 * @param {() => string} deps.key - `PLANNING_API_KEY`.
 */
export function createTransport({ url, key, fetch: send = fetch }) {
  async function post(identity, body) {
    let answer;
    let data;
    try {
      answer = await send(`${url}/api/tenant/plan-tracker`, {
        method: "POST",
        headers: { authorization: `Bearer ${key()}`, "content-type": "application/json" },
        // The voice the plan is made in, where there is one: the head holds it to what its person turned off for that voice.
        body: JSON.stringify({ userId: identity.userId, email: identity.email, ...(identity.voice ? { voice: identity.voice } : {}), ...body }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      data = await answer.json();
    } catch (error) {
      throw new TransportError(`the app did not answer: ${error.message}`, { state: error.name === "TimeoutError" ? "timeout" : "error" });
    }
    if (!answer.ok) throw new TransportError(data?.error ?? `the app answered ${answer.status}`, { state: data?.state, resetAt: data?.resetAt });
    if (data.toolError !== undefined) throw Object.assign(new Error(data.toolError), { tool: true });
    return data;
  }

  return {
    /** The tracker projects the project links, as this person reaches them: `[{ server, kind, id, name, url?, site?, state, tools? }]`. */
    links: async ({ identity, project }) => (await post(identity, { op: "links", project })).links,
    /**
     * One tool of one link's connector (GitHub: one of the Settings service's), answered parsed. A write names its `plan`: the
     * head lets through only what that plan makes in the linked project.
     */
    call: async ({ identity, project, link, tool, args = {}, plan }) => (await post(identity, { op: "call", project, server: link.server, id: link.id, tool, args, ...(plan ? { plan } : {}) })).data,
    /**
     * A page of the project, for a plan with no tracker: `read` answers `{ version, text }` or null, `write` `{ version }`
     * (`base` null writes a new page only), `remove` deletes it at `base`.
     */
    page: {
      read: async ({ identity, project, path }) => (await post(identity, { op: "page", project, action: "read", path })).page,
      write: async ({ identity, project, path, content, base = null }) => (await post(identity, { op: "page", project, action: "write", path, content, base })).page,
      remove: async ({ identity, project, path, base }) => (await post(identity, { op: "page", project, action: "delete", path, base })).page,
    },
  };
}
