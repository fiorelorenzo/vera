// The data migrations of an update. The release that runs now keeps answering while an update runs, and it keeps answering on whatever the update leaves, so a
// migration only ADDS: a column, a collection, an index, a file next to the old one. The step that removes what an earlier release added is a later migration, in a
// release whose manifest says `from` that earlier release (`release.mjs`, `updateRefusal`): nobody reaches it from before, and by then the release that needed the old shape
// is no longer the one a rollback goes to. A migration is written to be run twice (the update that failed after it is run again).
//
//   { id: "<unique>", since: "<the release that brought it>", description: "...", run: async ({ log, exec, state, root, tenantId }) => {} }
//
// What a migration may touch is what an installation holds: its files under the root and its database through the head's own container. It is never given the head's
// own API (nothing is signed in while an update starts), and it never stops a service.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HEAD_CONTAINER } from "./head-switch.mjs";
import { compareVersions } from "./release.mjs";
import { ownerMismatch } from "../../erasure/owner-account.mjs";
import { readJson, updatePaths, writeJson } from "./state.mjs";

/** The head's own module of which collections carry the tenant (the services image has it: `deploy/install/Dockerfile`). */
const TENANT_STAMP = fileURLToPath(new URL("../../../apps/librechat/config/tenant-stamp.js", import.meta.url));

/** What runs after that module's text, inside the head: its database and its drivers, and one line saying what changed. */
export const inHead = (expression) => `
const mongoose = require("mongoose");
(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  try {
    console.log(JSON.stringify(${expression}));
  } finally {
    await mongoose.disconnect();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
`;

/**
 * Gives every record of the head's database the installation's tenant, inside the head that is running, which may be of a release from before isolation: it adds
 * a field that release does not read. What it writes after this, the next head gives a tenant as it starts (`server/index.js`), so a head that is not running
 * is left to that.
 */
export async function stampTenantRecords({ exec, tenantId, log }) {
  const running = await exec("docker", ["inspect", "--format", "{{.State.Running}}", HEAD_CONTAINER]);
  if (running.code !== 0 || running.stdout.trim() !== "true") {
    log("the head is not running: the next one gives the records their tenant as it starts");
    return;
  }
  const done = await exec("docker", ["exec", "-i", HEAD_CONTAINER, "node", "-"], { input: readFileSync(TENANT_STAMP, "utf8") + inHead(`await stampTenant(mongoose.connection.db, ${JSON.stringify(tenantId)})`) });
  if (done.code !== 0) throw new Error(`giving the records their tenant failed (exit ${done.code}): ${(done.stderr || done.stdout).trim().slice(-500)}`);
  const { stamped, refused, removed = {} } = JSON.parse(done.stdout.trim().split("\n").at(-1));
  const count = (counts) => Object.values(counts).reduce((sum, each) => sum + each, 0);
  log(`${count(stamped)} records were given their tenant${count(removed) ? `; ${count(removed)} written twice and made again by Vera were removed` : ""}${count(refused) ? `; ${count(refused)} stay without one, a unique index holding them both ways (${Object.keys(refused).join(", ")})` : ""}`);
}

/**
 * The head's account with `access.ownerUserId`, asked inside the head, against `access.owner` (`../../erasure/owner-account.mjs`). `problem` is
 * why the id is not to be trusted, or null; `asked` is false where the head could not be asked, or there is no id to ask about.
 */
export async function checkOwnerAccount({ exec, tenant }) {
  const id = tenant.access?.ownerUserId;
  if (!id) return { asked: false, problem: null };
  const query = `mongoose.Types.ObjectId.isValid(${JSON.stringify(id)}) ? await mongoose.connection.db.collection("users").findOne({ _id: new mongoose.Types.ObjectId(${JSON.stringify(id)}) }, { projection: { email: 1 } }) : null`;
  const asked = await exec("docker", ["exec", "-i", HEAD_CONTAINER, "node", "-"], { input: inHead(`await (async () => { const user = ${query}; return { email: user?.email ?? null }; })()`) });
  let answer = null;
  try {
    answer = asked.code === 0 ? JSON.parse(asked.stdout.trim().split("\n").at(-1)) : null;
  } catch {
    answer = null;
  }
  if (!answer || !Object.hasOwn(answer, "email")) return { asked: false, problem: null };
  return { asked: true, problem: ownerMismatch(tenant, answer.email) };
}

/**
 * `doctor`'s row: records the installation's tenant does not reach, hidden from their owner. Asked inside the head, whose
 * database and login it has; a warning, never a failure, so it does not undo an update.
 */
export async function checkUnstampedRecords({ exec, tenantId }) {
  const name = "unstamped-records";
  const asked = await exec("docker", ["exec", "-i", HEAD_CONTAINER, "node", "-"], { input: readFileSync(TENANT_STAMP, "utf8") + inHead(`await unstampedCounts(mongoose.connection.db, ${JSON.stringify(tenantId)})`) });
  if (asked.code !== 0) return { name, status: "skipped", reason: "the head's database could not be asked from here" };
  const counts = Object.entries(JSON.parse(asked.stdout.trim().split("\n").at(-1)));
  if (counts.length === 0) return { name, status: "pass" };
  return { name, status: "warn", reason: `records without a tenant, hidden from their owner: ${counts.map(([collection, count]) => `${collection} ${count}`).join(", ")}` };
}

/** The migrations the product has, oldest first. A migration is added here in the pull request that needs it, with a test that runs it twice. */
export const MIGRATIONS = Object.freeze([
  { id: "tenant-on-records", since: "1.0.0-rc.99", description: "give every record of the head's database the installation's tenant", run: stampTenantRecords },
]);

const appliedFile = (state) => join(updatePaths(state).dir, "migrations.json");
export const appliedIds = (state) => (existsSync(appliedFile(state)) ? readJson(appliedFile(state))?.applied ?? [] : []);

/**
 * The migrations still to run to reach `version`: the ones that release has or an earlier one had, that this installation has not run.
 * @param {{ list?: readonly any[], applied: string[], version: string }} args
 */
export function pendingMigrations({ list = MIGRATIONS, applied, version }) {
  const seen = new Set();
  for (const m of list) {
    if (typeof m.id !== "string" || typeof m.run !== "function" || typeof m.since !== "string") throw new Error(`a migration needs an id, a since and a run: ${JSON.stringify(m.id)}`);
    if (seen.has(m.id)) throw new Error(`two migrations are called ${m.id}`);
    seen.add(m.id);
  }
  return list.filter((m) => !applied.includes(m.id) && compareVersions(m.since, version) <= 0);
}

/**
 * Runs what `pendingMigrations` says, in order, and remembers each one as it finishes (so a failure in the third leaves the first two done and the third to run again).
 * @returns {Promise<string[]>} the ids run
 */
export async function runMigrations({ list = MIGRATIONS, state, version, context, log = () => {} }) {
  const done = [];
  const applied = appliedIds(state);
  for (const m of pendingMigrations({ list, applied, version })) {
    log(`migration ${m.id}: ${m.description ?? ""}`.trim());
    await m.run(context);
    applied.push(m.id);
    writeJson(appliedFile(state), { applied });
    done.push(m.id);
  }
  return done;
}
