// What `veractl doctor` proves of the paths a host firewall used to cut (UFW's default drops a container's packets to the host, and the paths that were addresses of the host
// were dead on such a server while every container stayed "healthy"). Each path is asked from inside a container, the way the thing that uses it reaches it, and the one that fails is named:
//
//   Hindsight -> its model relay   a POST made with the container's own python at the `hindsight-relay` service's address on its bridge (only for a memory model on a plan or on Bedrock)
//   Hindsight -> relay -> Bedrock  with the memory model on Bedrock, the memory round trip: one real call as Hindsight makes it (its own key, its own model id), which the relay signs for Bedrock
//   bridge -> metadata address     whether a container on a bridge reaches the cloud metadata address (`checkMetadataReach`), where the instance role's credentials are read from
//
// It goes through `docker exec` on a container of the project, which the settings guard allows, so the same check runs from the Settings service. The thing that talks to Docker is an
// argument (`execFn`), as for the other doctor checks.
import { spawn } from "node:child_process";
import { IMDS_URL } from "../providers/aws-credentials.mjs";
import { HINDSIGHT_RELAY_SERVICE, memoryBedrock, runsHindsight } from "../services/memory-gate/hindsight-compose.mjs";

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
  if (!runsHindsight(tenant)) return [];
  const url = `http://${HINDSIGHT_RELAY_SERVICE.address}:${HINDSIGHT_RELAY_SERVICE.port}/v1/messages`;
  const r = await execFn(HINDSIGHT_CONTAINER, ["python3", "-c", RELAY_POST, url]);
  if (notRunning(r)) return [{ name, status: "fail", reason: `${HINDSIGHT_CONTAINER} is not running` }];
  const status = Number(r.stdout.trim());
  if (r.code === 0 && status >= 100) return [{ name, status: "pass", reason: `answered ${status} from ${url} inside Hindsight's container` }];
  return [{ name, status: "fail", reason: `Hindsight's container could not reach its model relay at ${url} (${(r.stderr || `exit ${r.code}`).trim().split("\n").pop().slice(0, 200)}): the hindsight-relay service or the gate's socket model-relay.sock is not serving, so memory work waits` }];
}

/**
 * Hindsight's own check that it still asks Vera who pays for each model call (`vera_memory_payer.py`, `check`): a new image that lost the request extension, or the
 * refusal it keeps, fails here, and an update that brought it is rolled back.
 */
export async function checkHindsightPayer(tenant, { execFn = dockerExec } = {}) {
  const name = "memory work is charged to whose archive it is";
  if (!runsHindsight(tenant)) return [];
  const r = await execFn(HINDSIGHT_CONTAINER, ["python3", "-c", "import vera_memory_payer; vera_memory_payer.check()"], { timeoutMs: 90_000 });
  if (notRunning(r)) return [{ name, status: "fail", reason: `${HINDSIGHT_CONTAINER} is not running` }];
  if (r.code === 0) return [{ name, status: "pass", reason: "Hindsight asks Vera's request extension before every model call" }];
  return [{ name, status: "fail", reason: (r.stderr || `exit ${r.code}`).trim().split("\n").pop().slice(0, 400) }];
}

/**
 * The memory round trip with the memory model on Bedrock, run by the python of Hindsight's image with what is in its own environment (the key and the model id it was given; nothing is
 * passed on the command line): one Messages call of a few tokens to the relay, as Hindsight makes it. A 200 message proves the whole leg: the relay accepts Hindsight's key, the gate holds
 * credentials Bedrock accepts (the broker's file or the instance role) and the model answers in that region. Prints one JSON line: the status, the body's `type` and an error's `message`.
 */
const ROUND_TRIP = [
  "import json, os, sys, urllib.error, urllib.request",
  "body = json.dumps({'model': os.environ['HINDSIGHT_API_LLM_MODEL'], 'max_tokens': 8, 'messages': [{'role': 'user', 'content': 'Reply with the word ok.'}]}).encode()",
  "headers = {'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': os.environ['HINDSIGHT_API_LLM_API_KEY']}",
  "request = urllib.request.Request(sys.argv[1], data=body, headers=headers, method='POST')",
  "try:",
  "    answer = urllib.request.urlopen(request, timeout=60)",
  "    status, text = answer.status, answer.read()",
  "except urllib.error.HTTPError as error:",
  "    status, text = error.code, error.read()",
  "try:",
  "    parsed = json.loads(text)",
  "except ValueError:",
  "    parsed = {}",
  "print(json.dumps({'status': status, 'type': parsed.get('type'), 'message': str((parsed.get('error') or {}).get('message', ''))[:300]}))",
].join("\n");

/** The memory round trip through the relay to Bedrock; no row when the memory model is not on Bedrock. */
export async function checkMemoryRoundTrip(tenant, { execFn = dockerExec } = {}) {
  const name = "memory round trip Hindsight -> relay -> Bedrock";
  if (!memoryBedrock(tenant)) return [];
  const url = `http://${HINDSIGHT_RELAY_SERVICE.address}:${HINDSIGHT_RELAY_SERVICE.port}/v1/messages`;
  const r = await execFn(HINDSIGHT_CONTAINER, ["python3", "-c", ROUND_TRIP, url], { timeoutMs: 90_000 });
  if (notRunning(r)) return [{ name, status: "fail", reason: `${HINDSIGHT_CONTAINER} is not running` }];
  let answer = null;
  try {
    answer = JSON.parse(r.stdout.trim().split("\n").pop());
  } catch {
    // no answer: the reason below names the exit
  }
  if (r.code === 0 && answer?.status === 200 && answer.type === "message") return [{ name, status: "pass", reason: "Bedrock answered a call made as Hindsight makes it, signed by the memory gate" }];
  const why = answer ? `the relay answered ${answer.status}${answer.message ? `: ${answer.message}` : ""}` : (r.stderr || `exit ${r.code}`).trim().split("\n").pop().slice(0, 200);
  // An outage of Bedrock's (a limit, a 5xx, a silent endpoint) says nothing of this installation, and a failed row rolls an update back or stops an install: it is a warning. What the installation
  // owns stays a failure: a refused call (400, 401, 403, 404), and the relay's own 5xx for credentials it cannot have or a region that is not one.
  const ours = /secrets broker|short-lived credentials|instance role|is not an AWS region/.test(answer?.message ?? "");
  const outage = answer ? answer.status === 429 || (answer.status >= 500 && !ours) : /timed out|TimeoutError/i.test(r.stderr);
  return [{ name, status: outage ? "warn" : "fail", reason: `a call made as Hindsight makes it did not come back as a message from Bedrock (${why}): ${outage ? "Bedrock did not serve it just now (a limit, an outage or a slow answer), so nothing here is shown to be wrong; run doctor again" : "the memory gate's credentials for Bedrock (the secrets broker's file, or the instance role) and the memory model's id and region are what to check, and a retain fails the same way"}` }];
}

/** The firewall rule that keeps the containers on a bridge from the metadata address. DOCKER-USER sees the traffic a bridge container forwards, not the host-network services' (the head's role stays its own). */
export const METADATA_FIREWALL_RULE = `iptables -I DOCKER-USER -d ${new URL(IMDS_URL).hostname} -j DROP`;

/**
 * What `checkMetadataReach` asks, run by the python of Hindsight's image with no proxy: the GET, and, when it is refused for want of a token (401), the PUT that would give one (IMDSv2). Prints the
 * GET's status and the PUT's (`none` when nothing answers it, which is what a hop limit of 1 does to a token on its way to a bridge container), and raises when nothing answers the GET
 * (a host firewall, or no metadata service), which is the exit code the caller reads.
 */
const METADATA_PROBE = [
  "import sys, urllib.error, urllib.request",
  "opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))",
  "def ask(url, **request):",
  "    try:",
  "        return opener.open(urllib.request.Request(url, **request), timeout=3).status",
  "    except urllib.error.HTTPError as error:",
  "        return error.code",
  "status = ask(sys.argv[1])",
  "token = ''",
  "if status == 401:",
  "    try:",
  "        token = ask(sys.argv[2], method='PUT', headers={'x-aws-ec2-metadata-token-ttl-seconds': '60'})",
  "    except OSError:",
  "        token = 'none'",
  "print(status, token)",
].join("\n");

/**
 * Whether a container on a bridge can reach the cloud metadata address, asked from the one container of the install that has a bridge of its own and a python: Hindsight's. It is a warning, never a failure: on a
 * host that is not a cloud instance the address answers nothing and the row passes, and on one that is, what is exposed is the instance role's credentials, which the owner may mean (the head itself is on
 * the host's network and reads them by design) but should know a third party's image on a bridge can read too. No row without memory, and none when Hindsight is not running: its service row says so.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ execFn?: typeof dockerExec }} args
 */
export async function checkMetadataReach(tenant, { execFn = dockerExec } = {}) {
  const name = "metadata address from a bridge container";
  if (!runsHindsight(tenant)) return [];
  const r = await execFn(HINDSIGHT_CONTAINER, ["python3", "-c", METADATA_PROBE, `${IMDS_URL}/latest/meta-data/`, `${IMDS_URL}/latest/api/token`], { timeoutMs: 15_000 });
  // Not asked: the container is not there (its service row says so), or `docker` could not be started (127), which says nothing of the metadata address.
  if (notRunning(r) || r.code === 127) return [];
  const [code, token] = r.stdout.trim().split(" ");
  const status = Number(code);
  if (r.code !== 0 || !(status >= 100)) return [{ name, status: "pass", reason: `${HINDSIGHT_CONTAINER}, on the bridge vera-memory, gets no answer from ${IMDS_URL}` }];
  if (status === 401 && token === "none") return [{ name, status: "pass", reason: `${HINDSIGHT_CONTAINER}, on the bridge vera-memory, is refused by ${IMDS_URL} (401) and is given no token: IMDSv2 is required and its hop limit keeps the role from a bridge` }];
  return [{ name, status: "warn", reason: `${HINDSIGHT_CONTAINER}, on the bridge vera-memory, reached ${IMDS_URL} (it answered ${status}): a container on a bridge can ask the cloud's metadata service for this host's instance-role credentials. Block the address for bridge containers at the host firewall (\`${METADATA_FIREWALL_RULE}\`, made persistent the way the host keeps its rules; the services on the host's network, the head included, are not affected) or set the instance's metadata hop limit to 1 (IMDSv2: \`aws ec2 modify-instance-metadata-options --instance-id <id> --http-tokens required --http-put-response-hop-limit 1\`)` }];
}

/**
 * The rows of the report.
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ execFn?: typeof dockerExec }} args
 */
export async function checkSocketPaths(tenant, { execFn = dockerExec } = {}) {
  const path = await checkHindsightRelay(tenant, { execFn });
  // The round trip is asked only when the path is there: a relay that cannot be reached has already said so.
  const trip = path.every((row) => row.status === "pass") ? await checkMemoryRoundTrip(tenant, { execFn }) : [];
  return [...(await checkHindsightPayer(tenant, { execFn })), ...path, ...trip];
}
