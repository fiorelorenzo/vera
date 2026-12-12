// The browser broker's client for the one thing a service with no Docker access needs of it: which profiles were made from Settings.
//
// A made profile is only labels on a Docker volume (`index.mjs`), and on the compose profile only the broker and Settings reach Docker, each through a
// guard. The escalation service (a screen handoff) and the dispatch server (`request_handoff`) reach no Docker, so they ask the broker, over the same address
// the browser shim and `request_handoff`'s start already use for `POST /ensure` (`BROWSER_BROKER_URL`, the `/ensure` URL; the services share the host's
// network). The broker answers `GET /made` from the daemon through its guard (`src/services/browser-broker/profile-broker.mjs`).

const DEFAULT_ENSURE_URL = "http://127.0.0.1:8322/ensure";
const BROKER_MS = 3_000;

/** The broker's `GET /made` address, beside the `/ensure` one the environment names. */
export const brokerMadeUrl = (env = process.env) => new URL("/made", env.BROWSER_BROKER_URL || DEFAULT_ENSURE_URL).toString();

/**
 * @param {{ url?: string, fetchImpl?: typeof fetch, timeoutMs?: number, headers?: () => Record<string, string> }} [deps] `headers` is the service key the broker wants (LOR-777)
 * @returns {() => Promise<Array<{ name: string, port: number, purpose?: string }>>} Throws when the broker cannot be reached or does not answer with a list.
 */
export function brokerMadeProfiles({ url = brokerMadeUrl(), fetchImpl = fetch, timeoutMs = BROKER_MS, headers = () => ({}) } = {}) {
  return async () => {
    let res;
    try {
      res = await fetchImpl(url, { headers: headers(), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new Error(`no answer from ${url}: ${err.message}`);
    }
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const body = await res.json().catch(() => null);
    if (!Array.isArray(body?.profiles)) throw new Error(`${url} answered no list of profiles`);
    return body.profiles;
  };
}
