// LOR-1170: how a run's egress proxy holds the leases of the keys it adds to the run's requests.
//
// The proxy asks the run's channel (`/worker/<id>`, dispatch) with the run's EGRESS key (`packages/dispatch-mcp/run-key.mjs`), and dispatch asks the broker as that run `via: "egress"`: the one caller that may
// lease a key that says `inject`, and only for a host that key names. One lease per key and host, made when the proxy first needs it and made again, quietly, when its clock runs out. The value is read
// from the lease for EACH request (`value`), so the broker judges the grant at every request, writes one `lease.use` row for it (the key, the host, the lease; never the value), and a lease that ended
// early stops the next request at once.
//
//   cut        a lease that was ended before its clock (an operator revoked it, a standing approval was withdrawn, the grant was taken away), a key that is not set, a person who said no, or a key the run is not
//              granted any more. The host is then refused for the rest of the run: the run is not given a second lease on a key that was taken from it. A run asks again by being started again.
//   waiting    a key that asks first: the run's task panel shows the question, the request is refused with a 503 and a retry hint, and the proxy asks again with the question's id when the next request comes.
//   trouble    the channel or the broker does not answer: the request is refused with a 502 and nothing is cut; the next request asks again.
//
// Nothing here is given a value to keep: `value` returns it to its one caller, which puts it in a header of one upstream request.

/** A refusal of the proxy: `status` is what the run's client is answered, `cut` says the host is closed for the rest of the run. */
export class Denied extends Error {
  constructor(status, message, { cut = false, retryAfter } = {}) {
    super(message);
    this.status = status;
    this.cut = cut;
    this.retryAfter = retryAfter;
  }
}

/** The renewal margin: a lease that has this long left or less is asked for again before it is used. */
const MARGIN_MS = 5000;
const TIMEOUT_MS = 20_000;
/** A value that goes into a header: one line of printable characters. */
const HEADER_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

/**
 * @param {{ base: string, key: string, fetchFn?: typeof fetch, now?: () => number, ttlSec?: number, log?: (line: string) => void }} options `base` is the run's channel (`http://127.0.0.1:8319/worker/<id>`).
 */
export function createKeeper({ base, key, fetchFn = fetch, now = Date.now, ttlSec = 900, log = () => {} }) {
  /** @type {Map<string, { lease: { id: string, expiresAt: number } | null, cut: string | null, ask: string | null, issuing: Promise<any> | null }>} */
  const states = new Map();
  const stateOf = (binding) => {
    const id = `${binding.secret}\0${binding.host}`;
    let state = states.get(id);
    if (!state) states.set(id, (state = { lease: null, cut: null, ask: null, issuing: null }));
    return state;
  };

  async function call(method, path, body) {
    let response;
    try {
      response = await fetchFn(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { status: 0, json: null };
    }
    const json = await response.json().catch(() => null);
    return { status: response.status, json };
  }

  /** What the channel says about a refusal, as the run is told it: the channel's own sentence, never anything it did not say. */
  const sentence = (answer, fallback) => (typeof answer.json?.error === "string" ? answer.json.error : fallback);

  function cut(binding, state, why) {
    state.cut = why;
    state.lease = null;
    log(`cut secret=${binding.secret} host=${binding.host} reason=${why}`);
    return new Denied(403, `the key for ${binding.host} is no longer lent to this run: ${why}`, { cut: true });
  }

  async function issue(binding, state) {
    const answer = await call("POST", "/leases", { secret: binding.secret, ttlSec, host: binding.host, ...(state.ask ? { ask: state.ask } : {}) });
    const { status, json } = answer;
    if (status === 201 && typeof json?.lease?.id === "string") {
      state.ask = null;
      state.lease = { id: json.lease.id, expiresAt: Date.parse(json.lease.expiresAt) };
      log(`lease secret=${binding.secret} host=${binding.host} lease=${json.lease.id}`);
      return state.lease;
    }
    if (status === 202 && typeof json?.ask === "string") {
      state.ask = json.ask;
      throw new Denied(503, `the key for ${binding.host} waits for the person's answer in the task panel`, { retryAfter: 5 });
    }
    if (status === 401 || status === 410) throw cut(binding, state, "the run has ended");
    if (status === 403 || status === 404 || status === 409) throw cut(binding, state, sentence(answer, "the key is not lent to this run"));
    throw new Denied(502, "the key's lease could not be made now (the secrets broker does not answer)");
  }

  /** The live lease of a binding, made when there is none or its clock is nearly out; one request at a time makes it. */
  async function leaseOf(binding, state) {
    if (state.cut) throw new Denied(403, `the key for ${binding.host} is no longer lent to this run: ${state.cut}`, { cut: true });
    if (state.lease && now() < state.lease.expiresAt - MARGIN_MS) return state.lease;
    state.issuing ??= issue(binding, state).finally(() => {
      state.issuing = null;
    });
    return state.issuing;
  }

  return {
    /** The keys the run holds a grant on that the proxy adds, as bindings `{ secret, host, port, header, prefix }` (one per host of each key). Resolves null when the run has ended. */
    async bindings() {
      const { status, json } = await call("GET", "/secrets");
      if (status === 401 || status === 410) return null;
      if (status !== 200 || !Array.isArray(json?.secrets)) throw new Error(`the run's channel answered ${status || "nothing"} to the list of keys`);
      const out = [];
      for (const row of json.secrets) {
        if (typeof row?.name !== "string" || !row.inject || !Array.isArray(row.inject.hosts) || typeof row.inject.header !== "string") continue;
        for (const entry of row.inject.hosts) {
          const m = /^([^:]+)(?::(\d+))?$/.exec(String(entry));
          if (m) out.push({ secret: row.name, host: m[1], port: m[2] ? Number(m[2]) : 443, header: row.inject.header, prefix: typeof row.inject.prefix === "string" ? row.inject.prefix : "" });
        }
      }
      return out;
    },

    /** Whether the run still lives: false once its channel says it ended or no longer knows the key. Anything else (a channel that does not answer) is "still", so a blip never ends the proxy. */
    async alive() {
      const { status } = await call("GET", "/secrets");
      return status !== 401 && status !== 410;
    },

    /** Makes sure the proxy may use this binding now (a lease is held or can be made): the gate of a CONNECT. Reads no value. Throws `Denied`. */
    async ensure(binding) {
      await leaseOf(binding, stateOf(binding));
    },

    /** The value of the key for one request, from a lease that is alive: the broker judges the grant now and records the use. Throws `Denied`. */
    async value(binding) {
      const state = stateOf(binding);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const lease = await leaseOf(binding, state);
        const answer = await call("POST", `/leases/${lease.id}/value`, {});
        if (answer.status === 200 && typeof answer.json?.value === "string") {
          const value = answer.json.value.replace(/\r?\n$/, "");
          if (!HEADER_VALUE.test(value)) throw new Denied(502, `the key for ${binding.host} is not one line of printable characters, so it cannot go in a header`);
          return value;
        }
        const code = answer.json?.code;
        // The lease ran out between our clock and the broker's: ask for another (once).
        if (answer.status === 409 && code === "lease_ended" && /\(expired\)/.test(String(answer.json?.error ?? ""))) {
          state.lease = null;
          continue;
        }
        if (answer.status === 401 || answer.status === 410) throw cut(binding, state, "the run has ended");
        if (answer.status === 409 || answer.status === 403 || answer.status === 404) throw cut(binding, state, code === "lease_ended" ? "the lease was ended" : sentence(answer, "the grant no longer holds"));
        throw new Denied(502, "the key could not be read now (the secrets broker does not answer)");
      }
      throw new Denied(502, "the key's lease ran out twice in a row");
    },

    /** The state of each binding, for the sidecar's log and the tests: never a value. */
    state: () => [...states].map(([id, s]) => ({ id: id.replace("\0", "@"), lease: s.lease?.id ?? null, cut: s.cut, waiting: s.ask !== null })),
  };
}
