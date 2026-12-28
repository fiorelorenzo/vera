import { TEMPORARY_META } from "../../shared/temporary-chat.mjs";
import { callTool } from "./mcp-probe.mjs";
import { serverProbeHeaders } from "./probe-headers.mjs";
import { defaultOutDir } from "./render.mjs";
import { desktopImageProblem } from "../../install/desktop-image.mjs";

/** An opening starts a container and waits for LibreOffice; the service bounds it itself, this waits a little longer. */
const WAIT_MS = 150_000;
/** What an opening is refused with when the desktop is in use or none is free: nothing is wrong with the installation. */
const BUSY = /another chat|of a normal chat|at most \d+ desktops? at once|of memory is free/;

/**
 * Proves the desktops work: opens an empty one as the owner, reads its window and closes it. The mark of a temporary chat goes with each call, so no
 * draft of the owner's is read, offered or written. A desktop the owner has open is left alone. Skipped offline and when the feature is off.
 *
 * @param {object} tenant
 * @param {{ clientsDir: string, offline?: boolean, waitMs?: number }} options
 * @returns {Promise<{ name: string, status: "pass"|"fail"|"skipped", reason: string }>} `outDir` is where the last `up` kept what was wrong with the image
 */
export async function checkDesktopRun(tenant, { clientsDir, offline = false, waitMs = WAIT_MS, outDir = defaultOutDir(tenant.id) }) {
  const problem = tenant.features.desktop && !offline ? desktopImageProblem(outDir) : null;
  const known = problem && { name: "desktop-run", status: "skipped", reason: `${problem.why}. The next apply tries again` };
  // No image to try: the last `up` said why. One the guard hides from Settings may well be here, so it is tried.
  if (known && problem.reason !== "host") return known;
  const checked = await runDesktop(tenant, { clientsDir, offline, waitMs });
  return checked.status === "fail" && known ? known : checked;
}

async function runDesktop(tenant, { clientsDir, offline, waitMs }) {
  const name = "desktop-run";
  const server = tenant.features.desktop ? tenant.servers.find((s) => s.name === "desktop") : null;
  if (!server) return { name, status: "skipped", reason: "desktops are off" };
  if (offline) return { name, status: "skipped", reason: "offline" };
  if (server.auth.kind !== "header" || server.transport.kind !== "streamable-http") return { name, status: "skipped", reason: "a direct call needs the desktop server to be a header-auth streamable-http server" };

  const call = async (tool, args = {}) => {
    // Headers made for each call: the identity in them lives a short while, and an opening can take longer.
    const prepared = serverProbeHeaders({ server, tenant, clientsDir });
    if (prepared.error) return { failed: prepared.error };
    const called = await callTool({ url: server.transport.url, headers: prepared.headers, tool, args, meta: { [TEMPORARY_META]: true }, timeoutMs: waitMs });
    if (!called.ok) return { failed: called.reason };
    return { text: String(called.text ?? ""), isError: called.isError };
  };

  const started = Date.now();
  const opened = await call("desktop_open", { app: "writer" });
  if (opened.failed) return { name, status: "fail", reason: `workspace: ${opened.failed}` };
  if (BUSY.test(opened.text)) return { name, status: "skipped", reason: `no desktop to try it on now: ${opened.text.slice(0, 200)}` };
  if (opened.isError) return { name, status: "fail", reason: `desktop: it did not open: ${opened.text.slice(0, 300)}` };
  if (opened.text.startsWith("Already open")) return { name, status: "skipped", reason: "a desktop of yours is open: left alone" };

  const read = await call("desktop_look");
  const closed = await call("desktop_close");
  if (read.failed || read.isError) return { name, status: "fail", reason: `desktop: it opened and its window could not be read: ${(read.failed ?? read.text).slice(0, 300)}` };
  if (closed.failed || closed.isError) return { name, status: "fail", reason: `desktop: it opened and could not be closed: ${(closed.failed ?? closed.text).slice(0, 300)}` };
  return { name, status: "pass", reason: `a desktop was opened, read and closed in ${Math.round((Date.now() - started) / 1000)} s` };
}
