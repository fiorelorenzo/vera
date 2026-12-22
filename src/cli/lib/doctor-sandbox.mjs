import { callTool } from "./mcp-probe.mjs";
import { serverProbeHeaders } from "./probe-headers.mjs";

/** The libraries the sandbox image bakes (`deploy/sandbox/requirements.txt`, by the name each is imported under): a run that cannot import one of them is on the wrong image. */
export const SANDBOX_LIBRARIES = ["pandas", "numpy", "requests", "openpyxl", "matplotlib", "xlsxwriter", "xlrd", "docx", "PIL", "pypdf", "pdfplumber", "ocrmypdf"];
const MARKER = "vera-doctor-sandbox-ok";
const SCRIPT = `import ${SANDBOX_LIBRARIES.join(", ")}; print("${MARKER}")`;
/** What the run may last on the service's side, and what doctor waits for the whole exchange (a container start, the run and its settling): it waits asynchronously, the event loop is free meanwhile. */
const RUN_SECONDS = 60;
const WAIT_MS = (RUN_SECONDS + 30) * 1000;

/**
 * Names the part of the sandbox a refused run points at, from what the service answered. The wording is the service's own (`workspace/sandbox.mjs`, `docker-api.mjs`, the guard's `docker-guard:` prefix).
 * @param {string} text
 * @returns {string}
 */
export function sandboxFailure(text) {
  const t = String(text ?? "");
  if (/no sandbox image|No such image|pull access denied|manifest unknown|image .*not found/i.test(t)) return `image: ${t}; the release's sandbox image is not on this host (pull it, or check \`sandbox.image\`)`;
  if (/ECONNREFUSED|ENOENT|ENOTFOUND|EACCES|docker\.sock|docker-guard:/i.test(t)) return `guard: ${t}; is the docker-guard-sandbox container running, and does its policy allow this run?`;
  if (/quota/i.test(t)) return `quota: ${t}`;
  return `workspace: ${t}`;
}

/**
 * Proves a real sandbox run, as the first voice that mounts the workspace: a one-line Python script that imports the baked libraries. A `workspace_list` proves the service answers; only a run proves the guard lets the container
 * be made, the image is there and holds its libraries, and the egress service makes the run's socket, and it says which of them failed. The call is a request awaited on the event loop, as the servers' checks are.
 * Skipped offline and when the workspace feature is off.
 *
 * @param {object} tenant
 * @param {{ clientsDir: string, offline?: boolean, waitMs?: number }} options
 * @returns {Promise<{ name: string, status: "pass"|"fail"|"skipped", reason: string }>}
 */
export async function checkSandboxRun(tenant, { clientsDir, offline = false, waitMs = WAIT_MS }) {
  const name = "sandbox-run";
  const server = tenant.features.workspace ? tenant.servers.find((s) => s.name === "workspace") : null;
  if (!server) return { name, status: "skipped", reason: "the workspace is off" };
  if (offline) return { name, status: "skipped", reason: "offline" };
  if (server.auth.kind !== "header" || server.transport.kind !== "streamable-http") return { name, status: "skipped", reason: "a direct call needs the workspace server to be a header-auth streamable-http server" };
  const prepared = serverProbeHeaders({ server, tenant, clientsDir });
  if (prepared.error) return { name, status: "fail", reason: `workspace: ${prepared.error}` };

  const called = await callTool({ url: server.transport.url, headers: prepared.headers, tool: "workspace_run", args: { runtime: "python", code: SCRIPT, timeoutSeconds: RUN_SECONDS }, timeoutMs: waitMs });
  if (!called.ok) return { name, status: "fail", reason: `workspace: ${called.reason}` };
  if (called.isError) return { name, status: "fail", reason: sandboxFailure(called.text) };

  let run;
  try {
    run = JSON.parse(called.text);
  } catch {
    return { name, status: "fail", reason: "workspace: the answer to workspace_run is not the run's JSON" };
  }
  if (run.stoppedBecause) return { name, status: "fail", reason: sandboxFailure(`the run was stopped: ${run.stoppedBecause}`) };
  if (run.timedOut) return { name, status: "fail", reason: `workspace: a one-line script did not end in ${RUN_SECONDS} s` };
  if (run.network) return { name, status: "fail", reason: `egress: ${run.network}; is the sandbox-egress container running and healthy?` };
  if (run.exitCode !== 0 || !String(run.stdout ?? "").includes(MARKER)) {
    const stderr = String(run.stderr ?? "").trim().split("\n").slice(-2).join(" ").slice(0, 200);
    if (/ModuleNotFoundError|ImportError/.test(stderr)) return { name, status: "fail", reason: `image: the run could not import a baked library (${stderr}); the image is not the release's sandbox image` };
    return { name, status: "fail", reason: `image: the script exited ${run.exitCode}${stderr ? ` (${stderr})` : ""}` };
  }
  return { name, status: "pass", reason: `python imported ${SANDBOX_LIBRARIES.length} libraries in ${run.durationMs} ms` };
}
