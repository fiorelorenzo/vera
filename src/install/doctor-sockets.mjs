// What `veractl doctor` proves of the paths a host firewall used to cut (UFW's default drops a container's packets to the host, and the paths that were addresses of the host
// were dead on such a server while every container stayed "healthy"). Each path is asked from inside a container, the way the thing that uses it reaches it, and the one that fails is named:
//
//   Hindsight -> its model relay   a POST made with the container's own python at the `hindsight-relay` service's address on its bridge (only for a memory model on a plan)
//
// It goes through `docker exec` on a container of the project, which the settings guard allows, so the same check runs from the Settings service. The thing that talks to Docker is an
// argument (`execFn`), as for the other doctor checks.
import { spawn } from "node:child_process";
import { HINDSIGHT_RELAY_SERVICE, memoryPlan } from "../services/memory-gate/hindsight-compose.mjs";

export const HINDSIGHT_CONTAINER = "vera-hindsight";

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

/**
 * The rows of the report.
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ execFn?: typeof dockerExec }} args
 */
export async function checkSocketPaths(tenant, { execFn = dockerExec } = {}) {
  return checkHindsightRelay(tenant, { execFn });
}
