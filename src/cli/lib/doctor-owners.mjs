// `veractl doctor`'s row for the records of a person's store that name nobody (`../../erasure/owners.mjs`): they are answered to nobody, and each
// service gives them to the owner as it starts, so any counted here were written since, or their service has not started. A warning, never a
// failure, so it does not undo an update. Counts only: no record is named and none is written.
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { artifactPushesUnowned, artifactsUnowned, browserProfilesUnowned, cardsUnowned, gatesUnowned, handoffsUnowned, noticesUnowned, pagesUnowned, subscriptionsUnowned, watchesUnowned } from "../../erasure/unowned.mjs";
import { artifactsDirFor } from "../../tenant/artifacts-dir.mjs";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { HEAD_CONTAINER } from "../../install/update/head-switch.mjs";
import { checkOwnerAccount, inHead } from "../../install/update/migrations.mjs";

/** The plans of the head's database with nobody's name, asked inside the head, whose database and login it has. */
const PLANS = `await mongoose.connection.db.collection("veraplans").countDocuments({ tenantId: TENANT, $or: [{ by: null }, { by: "" }] })`;

/**
 * @param {object} tenant
 * @param {{ svcHome?: string, pushDir?: string, exec: (command: string, args: string[], options: { input: string }) => Promise<{ code: number, stdout: string }>|object }} options
 */
export async function checkRecordOwners(tenant, { exec, svcHome = process.env.VERA_SVC_HOME ?? join(dirname(homedir()), "home"), pushDir = process.env.VERA_PUSH_STATE ?? join(defaultStateDir(tenant.id), "push") }) {
  const name = "records-without-owner";
  const state = join(svcHome, ".local", "state");
  const own = join(state, "vera", tenant.id);
  const escalation = join(state, "agent-escalation");
  const gates = join(escalation, "gates");
  const stores = [
    ["artifacts", () => artifactsUnowned(artifactsDirFor(tenant), null)],
    ["artifact-pushes", () => artifactPushesUnowned(join(escalation, "artifacts-pushed.json"), null)],
    ["pages", () => pagesUnowned(join(own, "pages", "pages.json"), null)],
    ["watches", () => watchesUnowned(join(own, "watch", "watch.json"), null)],
    ["gates", () => gatesUnowned(gates, null)],
    ["notices", () => noticesUnowned(gates, null)],
    ["handoffs", () => handoffsUnowned(join(state, "agent-handoff"), null)],
    ["subscriptions", () => subscriptionsUnowned(join(pushDir, "subscriptions.json"), null)],
    ["code-cards", () => cardsUnowned(join(own, "code", "board.json"), null)],
    ["browser-profiles", () => browserProfilesUnowned(join(own, "settings", "browser-profiles.json"), null)],
  ];
  const found = [];
  const unread = [];
  for (const [store, count] of stores) {
    try {
      const n = count();
      if (n > 0) found.push(`${store} ${n}`);
    } catch (error) {
      if (error.count > 0) found.push(`${store} ${error.count}`);
      unread.push(store);
    }
  }
  const asked = await exec("docker", ["exec", "-i", HEAD_CONTAINER, "node", "-"], { input: `const TENANT = ${JSON.stringify(tenant.id)};\n${inHead(PLANS)}` });
  const plans = asked.code === 0 ? Number(asked.stdout.trim().split("\n").at(-1)) : NaN;
  if (Number.isNaN(plans)) unread.push("plans");
  else if (plans > 0) found.push(`plans ${plans}`);
  const owner = await checkOwnerAccount({ exec, tenant });
  if (owner.problem) return { name, status: "warn", reason: `${owner.problem}${found.length > 0 ? `; records that name nobody: ${found.join(", ")}` : ""}` };
  if (found.length > 0) return { name, status: "warn", reason: `records that name nobody, answered to nobody: ${found.join(", ")}${tenant.access.ownerUserId ? "; a restart of their service gives them to the owner" : "; access.ownerUserId is not set, so nothing can give them to the owner"}` };
  if (unread.length > 0) return { name, status: "skipped", reason: `not readable from here: ${unread.join(", ")}` };
  return { name, status: "pass" };
}
