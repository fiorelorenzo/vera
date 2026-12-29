// The last result of the installation's own check, for the Settings area. The check (`veractl self-monitor`, `src/services/self-monitor/self-monitor.mjs`) writes
// `<state>/self-monitor/state.json` once a minute; this reads it and answers what a person needs: is everything working, which parts are not and since when, and
// whether the check itself is still running. It is a read, for whoever may read Settings, and it changes nothing.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ChangeError } from "./changes.mjs";
import { CAPABILITY } from "./fields.mjs";
import { agentsModeLine, ownAgentsOn } from "../../shared/own-agents.mjs";

const fail = (message, code, status) => new ChangeError(message, { code, status, problems: [] });

/** The check runs every minute: a result older than this means it is not running. */
export const STALE_AFTER_MS = 5 * 60_000;

/**
 * @param {{ stateDir: string, audit: { record: Function }, can: Function, tenantNow: () => Promise<object|null>, now?: () => Date }} options
 *   `stateDir` is the installation's state directory; the check's file is `<stateDir>/self-monitor/state.json`.
 */
export function createHealth({ stateDir, tenantDir, audit, can, tenantNow, now = () => new Date(), env = process.env }) {
  const file = join(stateDir, "self-monitor", "state.json");

  /** What the file says for nothing, asked of the file itself: shown whether or not the check is on, and it breaks nothing. */
  const warnings = () => {
    const line = tenantDir && ownAgentsOn(stateDir, env) ? agentsModeLine(tenantDir) : null;
    return line ? { warnings: [{ code: "access_agents", roles: line.roles }] } : {};
  };

  /**
   * With `warnings` where the tenant file holds a line that does nothing (`shared/own-agents.mjs`).
   * `{ enabled: false }` where the installation has the check off; otherwise `{ enabled: true, checkedAt, stale, ok, checks }`, where `checkedAt` is `null` before the first pass and
   * `checks` lists every part the check looked at, broken first: `{ name, status: "ok" | "broken", reason, since, told }`. `reason` is the check's own sentence.
   */
  async function read(caller) {
    const tenant = await tenantNow();
    if (tenant === null) {
      audit.record({ actor: caller, action: "read", outcome: "denied", detail: { reason: "the configuration does not load" } });
      throw fail("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", "broken", 409);
    }
    if (!caller?.email || !can(tenant, caller.email, CAPABILITY.read)) {
      audit.record({ actor: caller, action: "read", outcome: "denied", detail: { capability: CAPABILITY.read } });
      throw fail(`this account does not hold ${CAPABILITY.read}`, "forbidden", 403);
    }
    if (!tenant.features?.selfMonitor) return { enabled: false, ...warnings() };
    let state = null;
    try {
      state = JSON.parse(await readFile(file, "utf8"));
    } catch {
      state = null;
    }
    const entries = state && typeof state.checks === "object" && state.checks !== null ? Object.entries(state.checks) : [];
    const checks = entries
      .map(([name, entry]) => ({ name, status: entry.status === "broken" ? "broken" : "ok", reason: entry.status === "broken" || entry.last === "fail" ? (entry.reason ?? null) : null, since: entry.since ?? null, told: entry.told === true }))
      .sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === "broken" ? -1 : 1));
    const checkedAt = typeof state?.at === "string" ? state.at : null;
    const stale = checkedAt === null || now().getTime() - Date.parse(checkedAt) > STALE_AFTER_MS;
    return { enabled: true, checkedAt, stale, ok: checkedAt !== null && checks.every((check) => check.status === "ok"), checks, ...warnings() };
  }

  return { read };
}
