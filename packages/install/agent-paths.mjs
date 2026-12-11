// LOR-816: what a coding agent's container can reach of the installation, asked from inside a container shaped like an agent's (`agents-probe` in compose.yml: the agents' network, the
// agents' socket directory read-only, and the forwarders `agent-entry.mjs` starts). `node agent-paths.mjs` asks each channel named in ASSISTANT_AGENT_PATHS (`run`, `memory`, `relay`: the
// ones this installation serves) at the loopback address an agent is given, exits 0 when every one answers and 1 naming each that does not, with one line per channel on stdout.
// It is the container's healthcheck (so the installation's own check sees a path that failed) and what `assistant doctor` runs in it to name the path.
//
// "Answers" is any HTTP response: the channels refuse a call that carries no run key or token, and a refusal came from the service. What fails is a connection the forwarder closed
// at once because nothing listens on the socket, or one that never was made.
import { AGENT_CHANNELS, agentChannelOrigin } from "@assistant/core/agent-sockets.mjs";

/** What each channel is asked for: the run channel's own path (a run that does not exist is a 404 or a 401 from dispatch), the others' root. */
const PROBE_PATH = { run: "/worker/doctor-probe", memory: "/", relay: "/" };

/** The channel names a value of ASSISTANT_AGENT_PATHS lists; an unknown name is an error, not a skipped check. */
export function channelsOf(text) {
  const names = String(text ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const name of names) if (!Object.hasOwn(AGENT_CHANNELS, name)) throw new Error(`agent-paths: "${name}" is not a channel (${Object.keys(AGENT_CHANNELS).join(", ")})`);
  return names;
}

/**
 * @param {string[]} names
 * @param {{ fetchFn?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<{ name: string, what: string, ok: boolean, detail: string }[]>}
 */
export async function probeAgentChannels(names, { fetchFn = fetch, timeoutMs = 5000 } = {}) {
  return Promise.all(names.map(async (name) => {
    const channel = AGENT_CHANNELS[name];
    try {
      const res = await fetchFn(`${agentChannelOrigin(name)}${PROBE_PATH[name]}`, { signal: AbortSignal.timeout(timeoutMs) });
      await res.arrayBuffer().catch(() => {});
      return { name, what: channel.what, ok: true, detail: `answered ${res.status}` };
    } catch (err) {
      const why = err.name === "TimeoutError" ? `no answer in ${Math.round(timeoutMs / 1000)} s` : "the connection was closed at once: the socket is missing or nothing listens on it";
      return { name, what: channel.what, ok: false, detail: `${why} (${channel.socket}${err.cause?.code ? `, ${err.cause.code}` : ""})` };
    }
  }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let names;
  try {
    names = channelsOf(process.env.ASSISTANT_AGENT_PATHS);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  const rows = await probeAgentChannels(names);
  for (const row of rows) process.stdout.write(`${row.ok ? "ok" : "FAIL"} ${row.name}: ${row.what}: ${row.detail}\n`);
  process.exit(rows.every((row) => row.ok) ? 0 : 1);
}
