// Every skill the assistant has, who reads it and where it comes from (LOR-727). One read, for the Settings area's Skills list:
//
//   product   `skills/shared|head|worker` of this checkout (the same trees the head mounts and `worker-skills.mjs` stages)
//   team      `team/<name>` of the skills repository, written by an administrator
//   libraries each person's own library in the skills repository (`people/<key>/`: what they wrote, what the learner kept, what a coding
//             agent added): COUNTED, never listed
//   personal  the head's database, from before the libraries: COUNTED, never listed (an administrator reads no one's personal skill)
//
// Each skill carries its readers, `voices` and `agents`, as two booleans plus, for a skill that only some voices see, which.
// They are derived from the same rules the delivery uses, not stored anywhere:
//   - the head's voices get the product's `shared` and `head` trees (narrowed by `skillTrees.voices` and the skill's own
//     `metadata.voices`) and every team skill (a person's own skills reach that person's voices alone, never through this list);
//   - the coding agents get exactly `workerSkills()` (`packages/harness-local/worker-skills.mjs`: `shared` + `worker`), and no
//     team skill reaches them.
import { HEAD_TREES, PRODUCT_REPO_ROOT, productSkillVoices, readProductSkills } from "@assistant/core/skill-trees.mjs";
import { workerSkills } from "../harness-local/worker-skills.mjs";
import { textIn } from "@assistant/core/tenant-text.mjs";
import { librarySkillsRel } from "@assistant/core/library-layout.mjs";
import { userKeyOf } from "@assistant/core/memory-bank.mjs";

/** The product trees in the order a person reads them: what both readers share first. */
const GROUP_ORDER = ["shared", "head", "worker"];

/**
 * How many personal skills the head holds and how many people wrote them: two numbers, never a name, a title or an id. `null`
 * when the head's database cannot be read (the page says so rather than showing a zero that would mean "none").
 * @param {ReturnType<import("./mongo.mjs").createMongo> | null} mongo
 * @returns {Promise<{skills: number, people: number} | null>}
 */
export async function personalCounts(mongo) {
  if (!mongo) return null;
  try {
    const db = await mongo.db();
    const rows = await db
      .collection("skills")
      .aggregate([{ $match: { source: { $ne: "deployment" } } }, { $group: { _id: "$author", skills: { $sum: 1 } } }])
      .toArray();
    return { skills: rows.reduce((sum, row) => sum + row.skills, 0), people: rows.length };
  } catch {
    return null;
  }
}

/**
 * @param {object} args
 * @param {{ voices: Array<{id: string, label: unknown}>, skillTrees?: {head?: boolean, workers?: boolean, voices?: string[]} }} args.tenant
 * @param {ReturnType<import("./store.mjs").createStore>} args.store
 * @param {ReturnType<import("./mongo.mjs").createMongo> | null} [args.mongo]
 * @param {string} [args.repoRoot]
 */
export async function buildCatalog({ tenant, store, mongo = null, repoRoot = PRODUCT_REPO_ROOT }) {
  const label = new Map(tenant.voices.map((v) => [v.id, textIn(tenant, v.label)]));
  const everyVoice = tenant.voices.map((v) => v.id);
  const named = (ids) => ids.map((id) => label.get(id) ?? id);

  // Product skills: the head's voices read `shared` and `head` (unless the tenant turned the head's trees off), the coding agents
  // read what `workerSkills` stages (unless `skillTrees.workers` is false).
  const headOn = tenant.skillTrees?.head !== false;
  const eligible = productSkillVoices(tenant);
  const agentNames = new Set(tenant.skillTrees?.workers === false ? [] : workerSkills(repoRoot).map((s) => s.name));
  const product = readProductSkills(undefined, repoRoot)
    .map((skill) => {
      const headTree = HEAD_TREES.includes(skill.tree);
      const seen = headOn && headTree ? (skill.voices?.length ? skill.voices.filter((v) => eligible.includes(v)) : eligible) : [];
      return {
        name: skill.name,
        description: skill.description,
        origin: "product",
        group: skill.tree,
        voices: seen.length > 0,
        // A voice-only skill names the voices when they are not all of them.
        voiceNames: seen.length > 0 && seen.length < everyVoice.length ? named(seen) : null,
        agents: !skill.error && agentNames.has(skill.name),
        ...(skill.error ? { error: skill.error } : {}),
      };
    })
    .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || a.name.localeCompare(b.name));

  const team = (await store.teamList()).map((s) => ({
    name: s.name,
    description: s.description,
    origin: "team",
    group: null,
    voices: !s.error,
    voiceNames: null,
    agents: !s.error && s.agents === true,
    bodyChars: s.bodyChars,
    references: s.references,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(s.error ? { error: s.error } : {}),
  }));

  return { skills: [...product, ...team], libraries: libraryCounts(store), personal: await personalCounts(mongo), sources: await sourceRows(store, mongo) };
}

/**
 * Who each person key is, from the head's `users` collection: `Map<key, {email, name}>`, empty when the database cannot be read
 * (a source then shows no owner rather than the catalog failing).
 */
async function ownersByKey(mongo) {
  const owners = new Map();
  if (!mongo) return owners;
  try {
    const db = await mongo.db();
    const rows = await db.collection("users").find({}, { projection: { email: 1, name: 1 } }).toArray();
    for (const row of rows) {
      if (typeof row?.email !== "string" || !row.email) continue;
      try {
        owners.set(userKeyOf(String(row._id)), { email: row.email, name: typeof row.name === "string" && row.name ? row.name : null });
      } catch {
        // An id that is not a person key owns no library.
      }
    }
  } catch {
    // Unreadable: no owners.
  }
  return owners;
}

/** The part of a source's status an administrator reads: how the last fetch went, never the commit, the skipped names or the notes. */
function statusOf(status) {
  if (!status || (status.state !== "ok" && status.state !== "failed") || typeof status.at !== "string") return null;
  return {
    state: status.state,
    at: status.at,
    ...(typeof status.okAt === "string" ? { okAt: status.okAt } : {}),
    ...(typeof status.error === "string" && status.error ? { error: status.error } : {}),
  };
}

/**
 * Every person's external skill sources (LOR-921), for the Settings people view: where each comes from, who owns it, how its last
 * fetch went and how many skills it holds (a count, never a name). Sorted by owner email, then id; a source whose owner is not known
 * has `owner: null` and sorts last.
 */
export async function sourceRows(store, mongo) {
  const owners = await ownersByKey(mongo);
  const rows = [];
  for (const key of store.libraryKeys()) {
    let records;
    try {
      records = store.sources(key).list();
    } catch {
      continue;
    }
    const owner = owners.get(key) ?? null;
    for (const record of records) {
      rows.push({ id: record.id, url: record.url, ref: record.ref ?? null, owner, status: statusOf(record.status), skills: record.skills.length });
    }
  }
  const email = (row) => row.owner?.email ?? "\uffff";
  return rows.sort((a, b) => email(a).localeCompare(email(b)) || a.id.localeCompare(b.id));
}

/** How many people have a library and how many skills the libraries hold: two numbers, never a name. */
export function libraryCounts(store) {
  const keys = store.libraryKeys();
  return { people: keys.length, skills: keys.reduce((sum, key) => sum + store.names(librarySkillsRel(key)).length, 0) };
}
