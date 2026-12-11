// LOR-816: what `assistant doctor` proves of the paths a host firewall used to cut (UFW's default drops a container's packets to the host, and the paths that were addresses of the host
// were dead on such a server while every container stayed "healthy"). Each path is asked from inside a container, the way the thing that uses it reaches it, and the one that fails is named:
//
//   agents -> run channel / memory gate / model relay   `agent-paths.mjs` run in `agents-probe`, a container shaped like an agent's (the agents' network, the sockets read-only, the
//                                                       forwarders an agent's container starts), which also runs it as its own healthcheck
//   Hindsight -> its model relay                        a POST made with the container's own python at the `hindsight-relay` service's address on its bridge (only for a memory model on a plan)
//
// Both go through `docker exec` on a container of the project, which the settings guard allows, so the same check runs from the Settings service. The thing that talks to Docker is an
// argument (`execFn`), as for the other doctor checks.
import { spawn } from "node:child_process";
import { AGENT_CHANNELS } from "@assistant/core/agent-sockets.mjs";
import { servesAgentsFromPool } from "@assistant/core/agent-pool.mjs";
import { HINDSIGHT_RELAY_SERVICE, memoryPlan } from "../memory/hindsight-compose.mjs";
import { expectedServices } from "./doctor-compose.mjs";

export const AGENTS_PROBE = "assistant-agents-probe";
export const HINDSIGHT_CONTAINER = "assistant-hindsight";

/** The channels this installation serves its agents: dispatch's run channel, the memory gate's listener for run tokens, and the model relay when the pool serves them. */
export function agentChannelsOf(tenant, expected) {
  return [
    ...(expected.includes("dispatch") ? ["run"] : []),
    ...(expected.includes("memory-gate") ? ["memory"] : []),
    ...(expected.includes("dispatch") && servesAgentsFromPool(tenant) ? ["relay"] : []),
  ];
}

/** `docker exec <container> <command...>` without holding the event loop. Resolves `{ code, stdout, stderr }`; a docker that cannot be started is code 127. */
export function dockerExec(container, command, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn("docker", ["exec", container, ...command], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (err) => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: err.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

/** Whether Docker could not run the command because the container is not there or not running (so the sentence names that, not the path). */
const notRunning = (r) => /No such container|is not running|is restarting|container .* not found/i.test(r.stderr);

/**
 * The POST of `checkHindsightRelay`, run by the python of Hindsight's image (its venv is first on the PATH; the image has had no `curl` since 0.10). Prints the HTTP status whatever
 * it is, so a relay that refuses a call with no key still answers; a closed connection or a timeout raises, which is the exit code and the last line of stderr the caller reports.
 */
const RELAY_POST = [
  "import sys, urllib.error, urllib.request",
  "request = urllib.request.Request(sys.argv[1], data=b'{}', headers={'content-type': 'application/json'}, method='POST')",
  "try:",
  "    print(urllib.request.urlopen(request, timeout=10).status)",
  "except urllib.error.HTTPError as error:",
  "    print(error.code)",
].join("\n");

/** Hindsight reaching its relay: any HTTP status from the relay (it refuses a call with no key) is a pass; a closed connection or none is the failure. */
export async function checkHindsightRelay(tenant, { execFn = dockerExec } = {}) {
  const name = "path Hindsight -> its model relay";
  if (!memoryPlan(tenant)) return [];
  const url = `http://${HINDSIGHT_RELAY_SERVICE.address}:${HINDSIGHT_RELAY_SERVICE.port}/v1/messages`;
  const r = await execFn(HINDSIGHT_CONTAINER, ["python3", "-c", RELAY_POST, url]);
  if (notRunning(r)) return [{ name, status: "fail", reason: `${HINDSIGHT_CONTAINER} is not running` }];
  const status = Number(r.stdout.trim());
  if (r.code === 0 && status >= 100) return [{ name, status: "pass", reason: `answered ${status} from ${url} inside Hindsight's container` }];
  return [{ name, status: "fail", reason: `Hindsight's container could not reach its model relay at ${url} (${(r.stderr || `exit ${r.code}`).trim().split("\n").pop().slice(0, 200)}): the hindsight-relay service or the gate's socket model-relay.sock is not serving, and a memory model on a plan cannot be called` }];
}

/** The agents' paths, asked inside the probe container. */
export async function checkAgentPaths(tenant, expected, { execFn = dockerExec } = {}) {
  const channels = agentChannelsOf(tenant, expected);
  if (channels.length === 0) return [];
  const label = (name) => `path agents -> ${AGENT_CHANNELS[name].what}`;
  const r = await execFn(AGENTS_PROBE, ["env", `ASSISTANT_AGENT_PATHS=${channels.join(",")}`, "node", "packages/install/agent-paths.mjs"]);
  if (notRunning(r)) return channels.map((name) => ({ name: label(name), status: "fail", reason: `${AGENTS_PROBE} is not running, so nothing proves the way a coding agent's container reaches it` }));
  const rows = new Map();
  for (const line of r.stdout.split("\n")) {
    const m = /^(ok|FAIL) (\w+): .*?: (.*)$/.exec(line);
    if (m) rows.set(m[2], { ok: m[1] === "ok", detail: m[3] });
  }
  return channels.map((name) => {
    const row = rows.get(name);
    if (row?.ok) return { name: label(name), status: "pass", reason: `${row.detail}, from inside a container shaped like a coding agent's` };
    return { name: label(name), status: "fail", reason: `${row ? row.detail : `the probe said nothing of it (${(r.stderr || `exit ${r.code}`).trim().split("\n").pop().slice(0, 200)})`}: an agent's container cannot reach ${AGENT_CHANNELS[name].what}; check that its service is running and that ${AGENT_CHANNELS[name].socket} is in the agents' socket directory` };
  });
}

/**
 * The rows of the report: compose profile only (the other profiles have no containers to ask from).
 * @param {import("@assistant/core/tenant.mjs").Tenant} tenant
 * @param {{ where: Parameters<typeof expectedServices>[1], execFn?: typeof dockerExec }} args
 */
export async function checkSocketPaths(tenant, { where, execFn = dockerExec }) {
  if (tenant.deploy?.profile !== "compose") return [];
  const expected = expectedServices(tenant, where);
  return [...(await checkAgentPaths(tenant, expected, { execFn })), ...(await checkHindsightRelay(tenant, { execFn }))];
}
