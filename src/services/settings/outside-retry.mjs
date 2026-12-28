// The sync that left an outside server's tools as they were (`outside-servers.mjs`) reads the true list the next time it runs, and nobody has to
// ask for it: while the record names a server, it is asked again from here, and once it answers a sync is queued like any other change's.
import { probeServer, readOutages } from "../../cli/lib/outside-servers.mjs";
import { say } from "./text.mjs";

export const LOOK_EVERY_MS = 5 * 60_000;
/** A sync queued for a server that left it unread (a sign-in that ran out, a head still refusing) is not queued again sooner than this. */
export const AGAIN_AFTER_MS = 60 * 60_000;

/**
 * @param {{ stateDir: string, clientsDir: string, tenantNow: () => Promise<object | null>, jobs: { list: Function, enqueue: Function }, probe?: typeof probeServer, now?: () => number }} options
 * @returns {() => Promise<string[]>} one look; the names it queued a sync for
 */
export function createOutsideRetry({ stateDir, clientsDir, tenantNow, jobs, probe = probeServer, now = Date.now }) {
  /** name -> { since, at }: the outage a sync was last queued for. */
  const asked = new Map();
  return async function look() {
    const { down } = readOutages(stateDir);
    if (Object.keys(down).length === 0) return [];
    const tenant = await tenantNow();
    if (tenant === null) return [];
    const back = [];
    for (const server of tenant.servers ?? []) {
      const outage = down[server.name];
      const last = asked.get(server.name);
      if (!outage || (last?.since === outage.since && now() - last.at < AGAIN_AFTER_MS)) continue;
      if ((await probe(server, tenant, clientsDir)).state === "up") back.push(server.name);
    }
    // A change being applied syncs on its own way, and may be what brings the list: the next look asks again.
    if (back.length === 0 || jobs.list().some((job) => job.status === "queued" || job.status === "running")) return [];
    for (const name of back) asked.set(name, { since: down[name].since, at: now() });
    jobs.enqueue({ restart: "sync", summary: say(String(tenant.locale?.default ?? "en").split("-")[0], "answers_again", { names: back.join(", ") }) });
    return back;
  };
}
