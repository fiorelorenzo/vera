// A server OUTSIDE the installation that does not answer (a network error, a timeout, a 5xx) stops nothing: the installation must not depend on somebody
// else's server to be updated, restarted or have a setting changed. The agent sync keeps the tools the agents already hold of it (`sync-agents.mjs`),
// `doctor` warns instead of failing, the self-monitor and Settings say since when. This is the one judgement all of them make, and the record the sync leaves.
//
// The record is `<state>/self-monitor/outside-servers.json` (the one directory of the state the self-monitor's container is given):
//
//   down    the servers the last sync could not read, `{ since, reason, refused? }`: `refused` once it answers again and turns our key down
//   tools   for each outside server the last list a sync read, `{ <tool>: <budget tokens or null> }`: what is mounted when no agent holds any, and what
//           an eager tool costs while its schema cannot be read
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLocalService } from "../../tenant/service-servers.mjs";
import { listTools } from "./mcp-probe.mjs";
import { serverProbeHeaders } from "./probe-headers.mjs";

/**
 * Whether somebody else runs the server: reached over HTTP at an address that is neither this machine, a container of the installation, a server it
 * hosts, nor its own domain. A process the installation starts (stdio) is its own too.
 */
export function isOutsideServer(server, tenant) {
  if (server?.transport?.kind !== "streamable-http" || server.hosted !== undefined || isLocalService(server)) return false;
  return ![tenant.domain, ...(tenant.domainAliases ?? [])].includes(new URL(server.transport.url).hostname);
}

/** Whether what a call got is no answer: the network, a timeout, a 5xx, or a server too busy or too slow to take it (408, 429). */
export const isNoAnswer = (answer) => Boolean(answer.unanswered) || answer.status >= 500 || answer.status === 408 || answer.status === 429;

/**
 * Asks the server itself, with its key where it has one the host holds.
 *
 * `down` is no answer (`isNoAnswer`). `refused` is a 401 or 403 to our key. Everything else is `up`, the 401 of a server each person
 * signs in to included: asked without their token, that is its ordinary answer.
 *
 * @returns {Promise<{ state: "up" | "down" | "refused", reason?: string }>}
 */
export async function probeServer(server, tenant, clientsDir, { list = listTools, timeoutMs } = {}) {
  let headers = {};
  if (server.auth.kind === "header") {
    const prepared = serverProbeHeaders({ server, tenant, clientsDir });
    // A key this box cannot read is a fault of the installation, not an outage: whatever failed stays an error.
    if (prepared.error) return { state: "up", reason: prepared.error };
    headers = prepared.headers;
  }
  const answer = await list({ url: server.transport.url, headers, timeoutMs });
  if (answer.ok) return { state: "up" };
  if (isNoAnswer(answer)) return { state: "down", reason: answer.unanswered ? answer.reason : `it answers HTTP ${answer.status}` };
  if (server.auth.kind === "header" && (answer.status === 401 || answer.status === 403)) return { state: "refused", reason: `HTTP ${answer.status}` };
  return { state: "up", reason: answer.reason };
}

export const outageFile = (stateDir) => join(stateDir, "self-monitor", "outside-servers.json");

/** @returns {{ version: 1, down: Record<string, { since: string, reason: string, refused?: boolean }>, tools: Record<string, Record<string, number | null>> }} */
export function readOutages(stateDir) {
  try {
    const data = JSON.parse(readFileSync(outageFile(stateDir), "utf8"));
    if (data?.version === 1) return { version: 1, down: data.down ?? {}, tools: data.tools ?? {} };
  } catch {
    // No sync has written it yet.
  }
  return { version: 1, down: {}, tools: {} };
}

export function writeOutages(stateDir, { down, tools }) {
  const file = outageFile(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, down, tools }, null, 2)}\n`, { mode: 0o644 });
  renameSync(`${file}.tmp`, file);
}

/** `{ <name>: { since, reason, refused? } }` of those of `names` the last sync could not read. */
export function outagesOf(stateDir, names) {
  const { down } = readOutages(stateDir);
  return Object.fromEntries(names.filter((name) => Object.hasOwn(down, name)).map((name) => [name, down[name]]));
}
