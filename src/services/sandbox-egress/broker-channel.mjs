// How one person's egress proxy asks the secrets broker for the keys it adds to that person's sandbox runs.
//
// A coding agent's egress proxy asks the run's channel (`/worker/<id>`, dispatch), which asks the broker as that run `via: "egress"` (`src/shared/egress-leases.mjs`, `run-lease.mjs`). Here
// there is no dispatch in the way: the sandbox egress service holds the broker's service key and asks it directly, as the sandbox job `{ kind: "job", job, person, via: "egress" }`
// (`src/services/secrets-broker/leases.mjs`). The keeper of the agents' proxy is reused as it is, so a lease is made once per key and host, renewed quietly, used for EACH request (the
// broker judges the grant and writes one `lease.use` row every time) and cut for good when the broker says the key is no longer this person's sandbox's; this file only gives it the three routes
// it speaks, as a `fetch` that answers from the broker client instead of the network.
//
// What a sandbox cannot do that a coding run can: be asked. A key whose grant says `mode: ask` is lent against an approval of the person, and nothing here can put a question to them, so the
// broker's 409 `approval_required` reaches the keeper as a refusal and the key is cut for that proxy until it is rebuilt. A standing approval the person gave for that host is honoured, since the
// broker looks for it itself.
import { BrokerError } from "../../secrets/broker-client.mjs";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The base the keeper is given: only the path after it matters, the answer never leaves the process. */
export const CHANNEL_BASE = "http://broker.invalid";

/**
 * @param {{ broker: Pick<ReturnType<typeof import("../../secrets/broker-client.mjs").createBrokerClient>, "grants" | "issue" | "use">, caller: { kind: "job", job: string, person: string, via: "egress" } }} options
 * @returns {typeof fetch} the `fetchFn` of `createKeeper({ base: CHANNEL_BASE, key: "", fetchFn })`
 */
export function brokerChannel({ broker, caller }) {
  return async (url, { method = "GET", body } = {}) => {
    const path = new URL(url).pathname;
    const sent = body === undefined ? {} : JSON.parse(body);
    try {
      if (method === "GET" && path === "/secrets") return json(200, await broker.grants(caller));
      if (method === "POST" && path === "/leases") {
        const host = typeof sent.host === "string" ? sent.host.toLowerCase() : null;
        return json(201, await broker.issue(caller, { secret: sent.secret, ...(sent.ttlSec === undefined ? {} : { ttlSec: sent.ttlSec }), ...(host ? { scope: `host:${host}` } : {}) }));
      }
      const used = /^\/leases\/(ls_[0-9a-f]{24})\/value$/.exec(path);
      if (method === "POST" && used) return json(200, await broker.use(caller, used[1]));
      return json(404, { error: "not a route of this channel" });
    } catch (err) {
      if (!(err instanceof BrokerError)) throw err;
      // A broker that does not answer is the keeper's "trouble" (502, nothing cut); every other refusal is the broker's own.
      return json(err.status === 503 ? 502 : err.status, { error: err.message, code: err.code });
    }
  };
}
