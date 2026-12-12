// LOR-799: what the agent sync asks the head for: the tools a server mounts.
//
// An empty list is not the same as "no tools". The head connects to a server when it starts, and one that was not ready then (a hosted
// container whose healthcheck takes a minute, an OAuth server whose tools live on the per-user connection) is listed with none until
// the head is told to connect again. Syncing through it would silently strip its tools from the agents, so an empty answer is
// followed by a reinitialize (`POST /api/mcp/<server>/reinitialize`, which connects, or inspects the server again, and fills the
// head's tool cache) and a second look, and the sync stops, rather than writing a stripped set, when the server stays empty.
//
// The reinitialize used to fail for minutes after a server became healthy: the connection layer's circuit breaker is process-wide
// per server name, counted the failures of the time the server was down, and answered the retry itself ("unreachable") until a
// restart of the head. The fork's reinitialize route now clears it first (`docs/head/mcp-calls.md`, "Reinitialize is a retry"), so the first
// reinitialize after the server is up connects; the pause between attempts is for a server that is slow, not for the head.

const ATTEMPTS = 3;

/** The tool names `inventory` (the answer of `GET /api/mcp/tools`) lists for `server`, without the `_mcp_<server>` suffix an agent's key carries. */
export function namesIn(inventory, server) {
  const suffix = `_mcp_${server}`;
  return (inventory?.servers?.[server]?.tools ?? []).map((t) => {
    const key = t.name ?? t.pluginKey ?? "";
    return key.endsWith(suffix) ? key.slice(0, -suffix.length) : key;
  });
}

/**
 * The names of the tools `server` mounts, from the head at `base`.
 *
 * @param {string} server
 * @param {{ base: string, headers: Record<string, string>, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, log?: (line: string) => void }} args
 * @returns {Promise<string[]>}
 */
export async function toolsOf(server, { base, headers, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log }) {
  let said = "the head was not asked to reinitialize it";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const inventory = await (await fetchImpl(`${base}/api/mcp/tools`, { headers })).json();
    const names = namesIn(inventory, server);
    if (names.length) return names;
    if (attempt === ATTEMPTS) break;
    log(`${server}: no tools yet, reinitializing its connection (attempt ${attempt})`);
    const res = await fetchImpl(`${base}/api/mcp/${encodeURIComponent(server)}/reinitialize`, { method: "POST", headers, body: "{}" });
    const answer = await res.json().catch(() => ({}));
    said = res.ok ? (answer.message ?? `answered ${res.status}`) : `answered ${res.status}`;
    // A reinitialize that connected has filled the head's tool list: ask again at once. One that did not (the server is still starting, or the head could not reach it) is given time.
    if (!(res.ok && answer.success === true)) await sleep(3000 * attempt);
  }
  throw new Error(`${server} exposes no tools after three attempts (the head's last answer to reinitializing it: ${said}): it is disconnected or its authorization expired, and syncing now would silently strip the agent`);
}
