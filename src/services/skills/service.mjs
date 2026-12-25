// Wires the store, the learner and the chat tools for one tenant. `server.mjs` is the process
// entry that calls this with the real gateway, Mongo and paths; the tests call it with fakes.
import { readFileSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { applyAgentScopes } from "./scope.mjs";
import { createLearner, forgetLearning, learningOf } from "./learner.mjs";
import { createStore } from "./store.mjs";
import { createTools } from "./tools.mjs";
import { textIn } from "../../render/tenant-text.mjs";
import { librarySkillsRel } from "../../tenant/library-layout.mjs";
import { userKeyOf } from "../../tenant/memory-bank.mjs";
import { outcome } from "../../erasure/route.mjs";
import { HEAD_TREES, PRODUCT_REPO_ROOT, MACHINE_TREES, headSkillScopes, productSkillVoices, readProductSkills } from "../../tenant/skill-trees.mjs";

export const SCOPE_SYNC_SECONDS = 300;
/** How often the service looks for external skill sources that are due (each is fetched once a day; a failed one after an hour). */
export const SOURCES_TICK_SECONDS = 900;
/** How often the service looks at `agents.json`: a sync that creates a voice's agent is scoped within this, not at the next pass. */
export const AGENTS_WATCH_MS = 1000;

/**
 * @param {object} args
 * @param {{id: string, voices: Array<{id: string, label: string, servers?: string[]}>, skills: object}} args.tenant   a loaded tenant
 * @param {string} args.dir           the working copy of the skills repo
 * @param {string} args.agentsFile    `<state>/agents.json`, voice id -> agent id
 * @param {string} args.learnerStatePath
 * @param {string} args.learnerLogPath
 * @param {string|null} [args.sourcesStatePath]  where the external sources' status is kept (outside the working copy)
 * @param {string} [args.sourcesTmpDir]  where a source is fetched and read: a directory of the service's own on a real disk
 * @param {typeof import("./sources.mjs").gitFetch} [args.fetchSource]  how a source is fetched; the tests' is a local repository
 * @param {ReturnType<import("./mongo.mjs").createMongo>} args.mongo
 * @param {Function|null} args.modelFor  the learner's model session of one person (`createLearner`), or null when the tenant has no learner model
 * @param {(headers: Record<string, unknown>, capability?: string) => object} args.authorize  the signed identity of a call (`named` in `server.mjs`): every chat tool acts as that person
 * @param {(event: object) => void} [args.log]
 * @param {string} [args.repoRoot]    the vera checkout whose `skills/` trees the head also loads (default: this one)
 * @param {(userKey: string) => boolean} [args.gone]  whether that person was erased: nothing is learned from or written for them
 */
export function createService({ tenant, dir, agentsFile, learnerStatePath, learnerLogPath, sourcesStatePath = null, sourcesTmpDir, fetchSource, mongo, modelFor, authorize, log = () => {}, repoRoot = PRODUCT_REPO_ROOT, gone = () => false }) {
  const cfg = tenant.skills;
  const voices = tenant.voices.map((v) => ({ id: v.id, label: textIn(tenant, v.label) }));
  const voiceIds = voices.map((v) => v.id);

  const agentIds = () => {
    try {
      return JSON.parse(readFileSync(agentsFile, "utf8"));
    } catch {
      return {};
    }
  };

  let store;
  // What the last scope write did, kept for `/status`: a voice whose agent document was not found
  // (or a Mongo that was down) has no scope, and falls back to the head's default of every skill.
  let lastScope = null;
  const syncScopes = async () => {
    try {
      // The product's own head skills go into the same allowlists; read from disk each time, so a new one is in at the next pass.
      // The team's skills go to every voice. A person's library skills are not here: the head resolves them for that person
      // alone, by the voices each skill names (`apps/librechat`).
      const team = (await store.teamList()).filter((s) => !s.error).map((s) => ({ name: s.name, voices: voiceIds }));
      const skills = [...team, ...headSkillScopes(tenant, repoRoot)];
      const result = await applyAgentScopes({ mongo, agentIds: agentIds(), skills, voices: voiceIds, log });
      lastScope = { at: new Date().toISOString(), ...result, error: null };
      return result;
    } catch (err) {
      lastScope = { at: new Date().toISOString(), updated: [], unchanged: [], missing: [], error: String(err?.message ?? err) };
      log({ level: "error", msg: "scope sync failed", error: lastScope.error });
      return null;
    }
  };

  store = createStore({
    dir,
    branch: cfg.branch,
    knownVoices: voiceIds,
    ownerName: tenant.owner?.name,
    limits: cfg.limits,
    ...(cfg.gitEmail ? { identity: { name: "vera-skills", email: cfg.gitEmail } } : {}),
    log,
    fetchSource,
    sourcesStatePath,
    sourcesTmpDir,
    onChange: syncScopes,
    reservedNames: () => readProductSkills(undefined, repoRoot).map((s) => s.name),
    productSkills: () => readProductSkills(MACHINE_TREES, repoRoot).filter((s) => !s.error).map((s) => ({ name: s.name, description: s.description })),
    gone,
  });

  const learner = modelFor
    ? createLearner({
        store,
        mongo,
        modelFor,
        voices,
        agentIds,
        config: cfg.learner,
        statePath: learnerStatePath,
        logPath: learnerLogPath,
        log,
        gone,
      })
    : null;

  /** The product's and the team's skills every person's voices get, shown beside a person's own in `list_skills`. */
  const sharedSkills = async () => {
    const team = (await store.teamList()).filter((s) => !s.error).map((s) => ({ name: s.name, description: s.description, origin: "team", voices: null }));
    if (tenant.skillTrees?.head === false) return team;
    const eligible = productSkillVoices(tenant);
    const product = readProductSkills(HEAD_TREES, repoRoot)
      .filter((s) => !s.error)
      .map((s) => ({ name: s.name, description: s.description, origin: "product", voices: s.voices?.length ? s.voices.filter((v) => eligible.includes(v)) : eligible }))
      .filter((s) => s.voices.length > 0);
    return [...product, ...team];
  };

  const tools = createTools({ store, mongo, learner, voices: voiceIds, agentIds, authorize, sharedSkills });

  const timers = [];
  async function start() {
    await store.init();
    await syncScopes();
    timers.push(setInterval(() => syncScopes(), SCOPE_SYNC_SECONDS * 1000));
    // A sync that creates a voice's agent writes `agents.json`: scope it now, not at the next pass, so the doctor that follows the sync sees it.
    watchFile(agentsFile, { interval: AGENTS_WATCH_MS, persistent: false }, (now, before) => {
      if (now.mtimeMs !== before.mtimeMs) syncScopes();
    });
    // External skill sources: the first look is at start, so a service that restarts more often than daily still fetches them.
    const refreshSources = () => store.refreshSources().catch((err) => log({ level: "error", msg: "skill sources refresh failed", error: String(err?.message ?? err) }));
    refreshSources();
    timers.push(setInterval(refreshSources, SOURCES_TICK_SECONDS * 1000));
    for (const t of timers) t.unref?.();
    learner?.start();
    if (!learner) log({ level: "warn", msg: "no learner model: skills are served and editable, but nothing learns automatically" });
  }
  function stop() {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    unwatchFile(agentsFile);
    learner?.stop();
  }

  /** What every library holds: how many people, how many skills, and any skill that does not parse (the doctor's check). */
  function libraries() {
    const broken = [];
    let skills = 0;
    const keys = store.libraryKeys();
    for (const key of keys) {
      const area = librarySkillsRel(key);
      for (const name of store.names(area)) {
        skills += 1;
        const skill = store.readSkillFromDisk(name, area);
        if (skill?.error) broken.push({ key, name, error: skill.error });
      }
    }
    return { people: keys.length, skills, broken };
  }

  /** What `doctor` and a human can read at a glance. */
  async function status() {
    const repo = await store.status();
    return {
      repo,
      libraries: libraries(),
      learner: learner ? { waiting: Object.values(learner.state.waiting).map(({ reason, resetsAt, since }) => ({ reason, resetsAt, since })), reflectionsToday: learner.state.reflectionsToday, mutationsToday: learner.state.mutationsToday, lastPrune: learner.state.lastPrune ?? null, lastReview: learner.state.lastReview } : null,
      agents: Object.keys(agentIds()),
      scope: lastScope,
    };
  }

  const chatsOf = async (userId) => (await (await mongo.db()).collection("conversations").find({ user: userId }, { projection: { conversationId: 1 } }).toArray()).map((row) => row.conversationId);

  /** What an earlier learner kept, where none runs now. */
  const storedLearning = () => {
    try {
      return JSON.parse(readFileSync(learnerStatePath, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
  };

  /** Takes a person out of the skills: their library in every version, their name as an author, and the learner's notes of their chats (`../../erasure`). */
  async function erasePerson(person) {
    const theirs = { key: userKeyOf(person.userId), chats: await chatsOf(person.userId) };
    let notes = 0;
    if (learner) notes = learner.forget(theirs);
    else {
      const state = storedLearning();
      notes = forgetLearning(state, learnerLogPath, theirs);
      if (notes > 0 && state.reflected) writeFileSync(learnerStatePath, `${JSON.stringify(state)}\n`);
    }
    const changed = await store.forgetPerson(theirs.key, person);
    await syncScopes();
    return { skills: outcome(notes + Number(changed)) };
  }

  async function personRemaining(person) {
    const theirs = { key: userKeyOf(person.userId), chats: await chatsOf(person.userId) };
    const notes = learner ? learner.countOf(theirs) : learningOf(storedLearning(), learnerLogPath, theirs);
    return { skills: notes + (await store.holdsPerson(theirs.key, person)) };
  }

  return { store, learner, tools, start, stop, syncScopes, status, erasePerson, personRemaining };
}
