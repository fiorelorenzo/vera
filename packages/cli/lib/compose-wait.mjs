// What `assistant up` waits for after `docker compose up -d`: the containers it just started that are not ready yet. `up -d` returns as soon as the containers are
// started, and a hosted server (the Google accounts take about 45 s to answer their healthcheck) is not ready then. The agent sync asks the head for the servers' tools, so
// one that comes first finds a server that is not there: `gws-a exposes no tools after three attempts` (LOR-798). The head is not restarted for a server that came up late:
// the sync's reinitialize connects it (LOR-799, `packages/core/head-tools.mjs`).
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** How long `up` waits for the containers it started. A container that is still not ready then is reported, and `up` goes on (a hosted Telegram that nobody signed in is never ready). */
export const SERVICES_TIMEOUT_MS = 180_000;
const POLL_MS = 2000;

/** Whether a service of the project is on its way up: starting its healthcheck, created, or restarting. Exited, running without a healthcheck, healthy and unhealthy are all settled. */
const isPending = (row) => row.state === "created" || row.state === "restarting" || row.health === "starting";

/** `docker compose ps --format json`: one JSON object per line, or (older Compose) one array. @returns {{ service: string, state: string, health: string }[]} */
export function parsePs(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return [];
  const objects = trimmed.startsWith("[") ? JSON.parse(trimmed) : trimmed.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return objects.map((o) => ({ service: String(o.Service ?? o.Name ?? ""), state: String(o.State ?? ""), health: String(o.Health ?? "") }));
}

/** The services of the compose project as `docker compose ps` says, or none when docker cannot say (then there is nothing to wait for). */
export async function listProjectServices(composeBase) {
  try {
    const { stdout } = await execFileAsync("docker", [...composeBase, "ps", "--format", "json"], { encoding: "utf8" });
    return parsePs(stdout);
  } catch {
    return [];
  }
}

/**
 * Waits until no service of the project is on its way up, at most `timeoutMs`.
 *
 * @param {{ list: () => Promise<{ service: string, state: string, health: string }[]>, timeoutMs?: number, everyMs?: number, sleep?: (ms: number) => Promise<void>, now?: () => number, log?: (line: string) => void }} args
 * @returns {Promise<{ waited: string[], timedOut: string[] }>} `waited`: every service that was not ready the first time it was looked at; `timedOut`: the ones still not ready at the end.
 */
export async function waitForServices({ list, timeoutMs = SERVICES_TIMEOUT_MS, everyMs = POLL_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, log = () => {} }) {
  const deadline = now() + timeoutMs;
  const waited = new Set();
  let announced = "";
  for (;;) {
    const pending = (await list()).filter(isPending).map((row) => row.service).sort();
    for (const service of pending) waited.add(service);
    const result = () => ({ waited: [...waited], timedOut: pending });
    if (pending.length === 0 || now() >= deadline) return result();
    if (pending.join(" ") !== announced) {
      announced = pending.join(" ");
      log(`waiting for ${announced} to be ready (up to ${Math.round(timeoutMs / 1000)} s) ...`);
    }
    await sleep(everyMs);
  }
}
