// The skills repo as a store: every read and every write goes through here, so the lint gate,
// the scope rules and the commit-per-change history cannot be skipped by any caller (the chat
// tools, the reflection loop, the daily review).
//
// The repo is a plain git working copy: the team's skills (`team/<name>/SKILL.md`) and each person's library
// (`people/<key>/...`, LOR-919). There is no learned top level any more (LOR-920): what the reflection loop learns and what a
// person writes in chat land in that person's own library. The head loads both directories (hot-reloaded, see docs/skills.md),
// so writing the files IS deploying the change. Git is the audit trail and the undo: one commit per change, the reason and
// origin in trailers, pushed to the remote in the background. The service never force-pushes or rewrites a pushed commit; the
// only rebase is of a commit not yet pushed when the remote moved underneath it.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_LIMITS, LIBRARY_LIMITS, cleanNote, isValidSkillName, lintSkill } from "./lint.mjs";
import { REFERENCES_DIR, SKILL_FILE, readSkillMd, renderTeamSkillMd } from "./skill-format.mjs";
import { TEAM_SKILLS_DIRNAME as TEAM } from "@assistant/core/skill-trees.mjs";
import { PEOPLE_DIRNAME as PEOPLE, isPersonKey } from "@assistant/core/library-layout.mjs";
import { createLibraries } from "./library.mjs";
import { listFolder, readSkillFolder } from "./library-files.mjs";
import { createSources } from "./sources.mjs";

const exec = promisify(execFile);
const TEAM_ROUTE_NAMES = ["history", "undo", "catalog"];
const DEFAULT_IDENTITY = Object.freeze({ name: "assistant-skills", email: "assistant-skills@users.noreply.github.com" });

/** A refused operation. `problems` is the list a model or a human reads to fix the input. */
export class SkillError extends Error {
  /** `kind`, when given, says what sort of refusal it is for a caller that maps it (`fetch`, `conflict`, `too_large`). */
  constructor(message, problems = [], kind = undefined) {
    super(message);
    this.name = "SkillError";
    this.problems = problems;
    if (kind) this.kind = kind;
  }
}

/** An administrator writing the team's skills from the Settings area (LOR-707): `who` is the email the head signed. */
export const teamActor = (who) => Object.freeze({ kind: "team", who: String(who) });
/** The reflection loop acting for one voice of one person: it writes into that person's library only, skills only, and may change
 * only what it learned itself for that voice (`library.mjs`). */
export const learnerActor = (key, voice) => Object.freeze({ kind: "learner", key: String(key), voice: String(voice) });
/** Who writes in a person's library (LOR-919): the person, from the head; one of their coding agents on a machine; a run the assistant
 * dispatched for them. `key` is the person's key; a library refuses an actor of another key. */
export const personActor = (key) => Object.freeze({ kind: "person", key: String(key) });
export const agentActor = (key, { machine, agent }) => Object.freeze({ kind: "agent", key: String(key), machine: String(machine), agent: String(agent) });
export const runActor = (key, runId) => Object.freeze({ kind: "run", key: String(key), run: String(runId) });
export function actorLabel(actor) {
  switch (actor.kind) {
    case "learner":
      return `learner:${actor.key}/${actor.voice}`;
    case "team":
      return `team:${actor.who}`;
    case "person":
      return `person:${actor.key}`;
    case "agent":
      return `agent:${actor.key}/${actor.machine}/${actor.agent}`;
    case "run":
      return `run:${actor.key}/${actor.run}`;
    default:
      return actor.kind;
  }
}

/**
 * @param {object} config
 * @param {string} config.dir        the working copy; created and cloned on `init()` when absent
 * @param {string|null} [config.remote]  clone/push URL; null keeps the repo local (tests)
 * @param {string} [config.branch]
 * @param {() => Promise<string|null>} [config.auth]  a token for the remote, asked before each call that talks to it and given to that git child only (its environment, read by a
 *   credential helper on its command line); null or a throw runs the call without one, so a box with its own git credentials keeps working
 * @param {string[]} config.knownVoices
 * @param {string} [config.ownerName]  the tenant's `owner.name`, so the lint refuses an instruction to hide something from them
 * @param {Partial<typeof DEFAULT_LIMITS>} [config.limits]
 * @param {{name: string, email: string}} [config.identity]  who the commits are authored as
 * @param {(event: object) => void} [config.log]
 * @param {(event: {action: string, name: string|null}) => Promise<void>|void} [config.onChange]
 * @param {() => Iterable<string>} [config.reservedNames]  names the product's own skill trees own (LOR-630); a write under one is refused
 * @param {() => Array<{name: string, description: string}>} [config.productSkills]  the product's skills a coding agent gets (`shared` and `worker`), with their descriptions: what an
 *   automatic writer's new skill is compared with besides the person's and the team's (LOR-929)
 * @param {Partial<import("./lint.mjs").LIBRARY_LIMITS>} [config.libraryLimits]  the limits of each person's library (LOR-919)
 * @param {typeof import("./sources.mjs").gitFetch} [config.fetchSource]  how an external source is fetched (LOR-921); tests pass a fetch of a local repository
 * @param {string|null} [config.sourcesStatePath]  where the sources' status is kept, outside the working copy; null keeps it in memory
 * @param {string} [config.sourcesTmpDir]  where a source is fetched and read (default: the box's temporary directory)
 * @param {Partial<typeof import("./sources.mjs").FETCH_BUDGET>} [config.sourceBudget]  skills, files and bytes one fetch may read
 * @param {() => number} [config.now]
 */
export function createStore(config) {
  const {
    dir,
    remote = null,
    branch = "main",
    auth = null,
    knownVoices,
    ownerName,
    limits: limitOverride,
    identity = DEFAULT_IDENTITY,
    log = () => {},
    onChange = async () => {},
    reservedNames = () => [],
    productSkills = () => [],
    libraryLimits = {},
    fetchSource,
    sourcesStatePath = null,
    sourcesTmpDir,
    sourceBudget,
    now = Date.now,
  } = config;
  const limits = { ...DEFAULT_LIMITS, ...limitOverride };
  const IDENTITY_ARGS = ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`];

  let chain = Promise.resolve();
  /** Serialises every mutation and every git call that touches the working tree. */
  function locked(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  }

  const git = (args, opts = {}) =>
    exec("git", [...IDENTITY_ARGS, ...args], { cwd: dir, maxBuffer: 16 * 1024 * 1024, timeout: 60_000, ...opts }).then((r) => r.stdout);

  // The helper reads the token from the child's environment: it is in no argument, no file and no git config. The empty `credential.helper=` first drops any helper the box configured.
  const CREDENTIAL_ARGS = ["-c", "credential.helper=", "-c", 'credential.helper=!f() { echo username=x-access-token; echo "password=$SKILLS_GIT_TOKEN"; }; f'];

  /**
   * A git call that talks to the remote (clone, ls-remote, push, pull): run with the token `auth` gives, to this one child. Without one (no `auth`, null, or it threw) the call is made as it
   * is; if it then fails, the reason `auth` gave comes first in the error, because that is what the operator has to fix.
   */
  async function remoteGit(args, { cwd = dir, timeout = 60_000 } = {}) {
    let token = null;
    let authError = null;
    if (auth) {
      try {
        token = await auth();
      } catch (err) {
        authError = String(err?.message ?? err).split("\n")[0].slice(0, 200);
      }
    }
    // Printable ASCII only: the token is written into the helper's output, where a newline would add a line of its own.
    const withToken = typeof token === "string" && /^[\x21-\x7e]+$/.test(token);
    const argv = [...(withToken ? CREDENTIAL_ARGS : []), ...IDENTITY_ARGS, ...args];
    const env = withToken ? { ...process.env, SKILLS_GIT_TOKEN: token, GIT_TERMINAL_PROMPT: "0" } : { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    try {
      return (await exec("git", argv, { cwd, env, maxBuffer: 16 * 1024 * 1024, timeout })).stdout;
    } catch (err) {
      if (authError) {
        err.stderr = `${authError}\n${err.stderr ?? ""}`;
        err.message = `${authError}\n${err.message}`;
      }
      throw err;
    }
  }

  const state = { lastPushOk: null, lastPushAt: null, lastPushError: null, lastPullAt: null, lastPullError: null, pushTimer: null };

  /** The only way a name becomes a path. A name arrives from model output, so it is checked on
   * every entry point (not just write) and the result is asserted to sit inside the working copy:
   * `join(dir, "../..")` is a different repo's directory. */
  function skillDir(name, area = "") {
    if (!isValidSkillName(name)) throw new SkillError(`no skill named "${String(name).slice(0, 60)}"`, ["a skill name is lowercase words joined by hyphens"]);
    const base = area ? resolve(dir, area) : resolve(dir);
    const target = resolve(base, name);
    if (!target.startsWith(base + sep)) throw new SkillError("that is not a skill name");
    return target;
  }

  /** The git pathspec of a skill: the team's live in `team/`. */
  const specOf = (name, area = "") => (area ? `${area}/${name}` : name);

  function readSkillFromDisk(name, area = "") {
    const file = join(skillDir(name, area), SKILL_FILE);
    if (!existsSync(file)) return null;
    const broken = (error) => ({ name, error, voices: [], description: "", body: "", references: [], files: [] });
    const parsed = readSkillMd(readFileSync(file, "utf8"));
    if (parsed.error) return broken(parsed.error);
    // The head derives a skill's id from its frontmatter name and every scope list hashes the
    // directory name, so a mismatch would scope a skill to an id the head never produces.
    if (parsed.name !== name) return broken(`the directory is "${name}" but the frontmatter name is "${parsed.name}"`);
    const refDir = join(skillDir(name, area), REFERENCES_DIR);
    const references = existsSync(refDir)
      ? readdirSync(refDir).filter((f) => f.endsWith(".md")).sort().map((f) => ({ name: f, content: readFileSync(join(refDir, f), "utf8") }))
      : [];
    // Every other file of the folder, by path and size (LOR-925): a skill carries scripts, templates and loose notes beside its references, and reading all their bytes for every list would cost a skill's whole folder.
    return { ...parsed, name, references, files: listFolder(skillDir(name, area)) };
  }

  function names(area = "") {
    const root = area ? join(dir, area) : dir;
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .filter((entry) => isValidSkillName(entry) && statSync(join(root, entry)).isDirectory() && existsSync(join(root, entry, SKILL_FILE)))
      .sort();
  }

  /** first/last commit time per skill directory, from one `git log` pass. */
  async function datesByName(area = "") {
    const out = new Map();
    let raw = "";
    try {
      raw = await git(["--no-optional-locks", "log", "--format=@%cI", "--name-only", "--no-renames", ...(area ? ["--", area] : [])]);
    } catch {
      return out;
    }
    let when = null;
    for (const line of raw.split("\n")) {
      if (line.startsWith("@")) {
        when = line.slice(1);
      } else if (line && when) {
        // A path under `area` names its skill in the first segment after it (`team/<name>/...`, `people/<key>/skills/<name>/...`).
        if (area && !line.startsWith(`${area}/`)) continue;
        const skill = (area ? line.slice(area.length + 1) : line).split("/")[0];
        if (!skill) continue;
        const entry = out.get(skill) ?? { updatedAt: when, createdAt: when };
        entry.createdAt = when; // log is newest first, so the last write wins as the oldest
        out.set(skill, entry);
      }
    }
    return out;
  }

  function summarize(skill, dates) {
    return {
      name: skill.name,
      description: skill.description,
      voices: skill.voices,
      bodyChars: skill.body.length,
      references: skill.references.map((r) => r.name),
      createdAt: dates.get(skill.name)?.createdAt ?? null,
      updatedAt: dates.get(skill.name)?.updatedAt ?? null,
      ...(skill.error ? { error: skill.error } : {}),
    };
  }

  /** What a learner is told about a skill it cannot see: the same words whether the skill does not
   * exist, belongs to another voice, or is malformed, so the answer cannot be used to probe. */
  const notFound = (name, extra = []) => new SkillError(`no skill named "${name}"`, extra);

  async function commit(paths, subject, trailers, { imported = false } = {}) {
    await git(["add", "-A", "--", ...paths]);
    const staged = await git(["diff", "--cached", "--name-only", "--", ...paths]);
    if (!staged.trim()) return null; // identical content: no commit, no push
    const body = Object.entries({ ...trailers, Why: trailers.Why ? cleanNote(trailers.Why, 300, { imported }) : undefined })
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => `${k}: ${String(v).replace(/\s+/g, " ").slice(0, 400)}`)
      .join("\n");
    await git(["commit", "-m", subject, "-m", body, "--", ...paths]);
    return (await git(["rev-parse", "HEAD"])).trim();
  }

  /** The skill directory's files as they are now, held in memory, or null when it does not exist. */
  function snapshot(name, area = "") {
    const root = skillDir(name, area);
    if (!existsSync(root)) return null;
    const files = [];
    const walk = (rel) => {
      for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
        const path = join(rel, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile()) files.push([path, readFileSync(join(root, path))]);
      }
    };
    walk("");
    return files;
  }

  /** Files are written before the commit, and the head hot-reloads the directory, so a commit that
   * fails (an index lock, a full disk) must not leave a lint-passed but unrecorded skill live, or
   * a skill whose delete failed half done. The way back is the in-memory snapshot, not git: git is
   * the thing that just failed. */
  async function restore(name, snap, area = "") {
    const root = skillDir(name, area);
    rmSync(root, { recursive: true, force: true });
    if (snap) {
      for (const [rel, data] of snap) {
        mkdirSync(join(root, rel, ".."), { recursive: true });
        writeFileSync(join(root, rel), data);
      }
    }
    await git(["reset", "-q", "--", specOf(name, area)]).catch(() => {});
  }

  async function changed(action, name) {
    schedulePush();
    try {
      await onChange({ action, name });
    } catch (err) {
      log({ level: "error", msg: "onChange failed", error: String(err?.message ?? err) });
    }
  }

  // --- the team's skills (LOR-707) ----------------------------------------------------------
  // Skills an administrator writes from the Settings area for everyone: `<dir>/team/<name>/SKILL.md`, in the same repo, under the same
  // lock, the same lint gate and the same commit-per-change history with an undo as the learned skills. They carry no voices: every
  // voice gets them (`service.mjs` writes them into every agent's allowlist, and the head lists the `team` directory of
  // `DEPLOYMENT_SKILLS_DIR` outside the owner-only list). Only these functions write under `team/`.

  const teamSummary = (skill, dates) => ({ ...summarize({ ...skill, voices: [] }, dates), agents: skill.audience?.agents === true });

  async function teamList() {
    const dates = await datesByName(TEAM);
    return names(TEAM)
      .map((name) => readSkillFromDisk(name, TEAM))
      .filter(Boolean)
      .map((skill) => {
        const { voices: _voices, ...row } = teamSummary(skill, dates);
        return row;
      });
  }

  /** The team's skills marked for coding agents (LOR-923), each with every file of its folder, for a machine's bundle. */
  async function teamAgentSkills() {
    return names(TEAM)
      .map((name) => readSkillFromDisk(name, TEAM))
      .filter((skill) => skill && !skill.error && skill.audience?.agents === true)
      .map((skill) => ({ name: skill.name, files: readSkillFolder(skillDir(skill.name, TEAM), { maxFileBytes: LIBRARY_LIMITS.fileBytes }) }));
  }

  /** The team's readable skills by name and description, for the comparison that keeps a writer from creating a second skill of a subject (LOR-929). */
  function teamSkills() {
    return names(TEAM)
      .map((name) => readSkillFromDisk(name, TEAM))
      .filter((skill) => skill && !skill.error)
      .map((skill) => ({ name: skill.name, description: skill.description }));
  }

  async function teamGet(name) {
    const skill = readSkillFromDisk(name, TEAM);
    if (!skill) return null;
    const { voices: _voices, ...row } = teamSummary(skill, await datesByName(TEAM));
    return { ...row, body: skill.body, referenceFiles: skill.references };
  }

  /** Creates or replaces a team skill. `references`, when given, replaces the whole set; omitted, the existing files stay. */
  function teamWrite(input, actor, meta = {}) {
    if (actor?.kind !== "team") return Promise.reject(new SkillError("scope not allowed", ["only an administrator writes the team's skills"]));
    return locked(async () => {
      if (new Set(reservedNames()).has(input.name) || input.name === TEAM) {
        throw new SkillError("that name belongs to a built-in skill", ["choose a different name: the product's own skills load first, so this one would never be read"]);
      }
      // The head's team-skills route has `/history`, `/undo` and `/catalog` next to `/<name>`: a skill of one of those names could not be reached.
      if (TEAM_ROUTE_NAMES.includes(input.name)) throw new SkillError("that name is reserved", [`"${input.name}" is the name of a page of the team skills' API; choose a different one`]);
      const existing = readSkillFromDisk(input.name, TEAM);
      const references = input.references ?? (existing?.references ?? []);
      const agents = typeof input.agents === "boolean" ? input.agents : existing?.audience?.agents === true;
      const skill = { name: input.name, description: (input.description ?? "").trim(), body: (input.body ?? "").trim(), references, agents };
      const problems = lintSkill(skill, { knownVoices: null, requireVoices: false, limits, ownerName });
      if (problems.length) throw new SkillError("the skill was refused", problems);
      if (!existing && names(TEAM).length + 1 > limits.perVoice) {
        throw new SkillError("the team catalog is full", [`the team already has ${names(TEAM).length} skills (limit ${limits.perVoice}): every voice gets all of them, so remove or merge one before adding another`]);
      }

      const target = skillDir(skill.name, TEAM);
      const action = existing ? "update" : "create";
      const before = snapshot(skill.name, TEAM);
      let sha;
      try {
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, SKILL_FILE), renderTeamSkillMd(skill));
        if (input.references) {
          rmSync(join(target, REFERENCES_DIR), { recursive: true, force: true });
          if (references.length) {
            mkdirSync(join(target, REFERENCES_DIR), { recursive: true });
            for (const ref of references) writeFileSync(join(target, REFERENCES_DIR, ref.name), `${ref.content.trim()}\n`);
          }
        }
        sha = await commit([specOf(skill.name, TEAM)], `skill(${TEAM}/${skill.name}): ${action}`, { "Skill-Op": action, Actor: actorLabel(actor), Area: TEAM, Why: meta.why });
      } catch (err) {
        await restore(skill.name, before, TEAM);
        throw err;
      }
      if (sha) await changed(action, skill.name);
      return { action: sha ? action : "unchanged", name: skill.name, commit: sha };
    });
  }

  function teamRemove(name, actor, meta = {}) {
    if (actor?.kind !== "team") return Promise.reject(new SkillError("scope not allowed", ["only an administrator removes a team skill"]));
    return locked(async () => {
      const existing = readSkillFromDisk(name, TEAM);
      if (!existing) throw notFound(name);
      const before = snapshot(name, TEAM);
      let sha;
      try {
        rmSync(skillDir(name, TEAM), { recursive: true, force: true });
        sha = await commit([specOf(name, TEAM)], `skill(${TEAM}/${name}): delete`, { "Skill-Op": "delete", Actor: actorLabel(actor), Area: TEAM, Why: meta.why });
      } catch (err) {
        await restore(name, before, TEAM);
        throw err;
      }
      await changed("delete", name);
      return { action: "delete", name, commit: sha };
    });
  }

  /** The commits that touched the team's skills (or one of them), newest first. */
  async function teamHistory({ name, limit = 20 } = {}) {
    const field = "\u001f";
    const rec = "\u001e";
    const args = ["--no-optional-locks", "log", `-n${Math.min(Math.max(limit, 1), 100)}`, `--format=%H${field}%cI${field}%s${field}%(trailers:only,unfold)${rec}`, "--no-renames", "--", name ? specOf(name, TEAM) : TEAM];
    if (name) skillDir(name, TEAM); // validates the name
    let raw = "";
    try {
      raw = await git(args);
    } catch {
      return [];
    }
    return raw
      .split(rec)
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        const [sha, at, subject, trailers = ""] = r.split(field);
        const t = Object.fromEntries(trailers.split("\n").map((l) => l.split(/:\s(.*)/s).slice(0, 2)).filter((p) => p[0] && p[1] !== undefined));
        const named = /^skill\(team\/([a-z0-9-]+)\)/.exec(subject);
        return { commit: sha, at, subject, actor: t.Actor ?? null, why: t.Why ?? null, name: named ? named[1] : null };
      });
  }

  /** Undoes one commit that touched ONLY team skills, with a new commit. Refused (and cleanly aborted) when it no longer applies. */
  function teamRevert(sha, actor, meta = {}) {
    if (actor?.kind !== "team") return Promise.reject(new SkillError("scope not allowed", ["only an administrator undoes a team skill change"]));
    return locked(async () => {
      if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new SkillError("that is not a commit id");
      let files;
      try {
        files = (await git(["show", "--name-only", "--no-renames", "--format=", sha])).split("\n").filter(Boolean);
      } catch {
        throw new SkillError("no such change");
      }
      if (files.length === 0 || files.some((f) => !f.startsWith(`${TEAM}/`))) throw new SkillError("that change is not a team skill change", ["only a change that touched the team's skills alone can be undone here"]);
      const touched = [...new Set(files.map((f) => f.split("/")[1]))];
      try {
        await git(["revert", "--no-edit", sha]);
      } catch (err) {
        await git(["revert", "--abort"]).catch(() => {});
        throw new SkillError("the undo does not apply cleanly", [String(err.stderr || err.message).split("\n")[0]]);
      }
      const subject = `skill(${TEAM}${touched.length === 1 ? `/${touched[0]}` : ""}): revert ${sha.slice(0, 8)}`;
      const body = `Skill-Op: revert\nActor: ${actorLabel(actor)}\nArea: ${TEAM}${meta.why ? `\nWhy: ${cleanNote(meta.why, 300)}` : ""}`;
      await git(["commit", "--amend", "-m", subject, "-m", body]).catch(() => {});
      await changed("revert", null);
      return { action: "revert", commit: (await git(["rev-parse", "HEAD"])).trim() };
    });
  }

  // --- remote -------------------------------------------------------------------------------

  async function pushUnlocked() {
    if (!remote) return { ok: true, skipped: true };
    try {
      await remoteGit(["push", "origin", `HEAD:${branch}`]);
    } catch (first) {
      // A hand edit or a second writer moved the remote: rebase the unpushed commits onto it once
      // and retry.
      try {
        await remoteGit(["pull", "--rebase", "--autostash", "origin", branch]);
        await remoteGit(["push", "origin", `HEAD:${branch}`]);
      } catch (err) {
        await git(["rebase", "--abort"]).catch(() => {});
        state.lastPushOk = false;
        state.lastPushError = String(err.stderr || err.message || first.message).split("\n")[0].slice(0, 200);
        log({ level: "error", msg: "push failed", error: state.lastPushError });
        return { ok: false, error: state.lastPushError };
      }
    }
    state.lastPushOk = true;
    state.lastPushAt = new Date().toISOString();
    state.lastPushError = null;
    return { ok: true };
  }
  const push = () => locked(pushUnlocked);

  function schedulePush(delayMs = 4000) {
    if (!remote || state.pushTimer) return;
    state.pushTimer = setTimeout(() => {
      state.pushTimer = null;
      locked(pushUnlocked).catch(() => {});
    }, delayMs);
    state.pushTimer.unref?.();
  }

  /** Brings in remote commits (a hand edit elsewhere). Returns whether the tree moved. */
  async function pullUnlocked() {
    if (!remote) return { moved: false };
    const before = await git(["rev-parse", "HEAD"]).then((s) => s.trim()).catch(() => null); // unborn on a brand-new repo
    try {
      await remoteGit(["pull", "--rebase", "--autostash", "origin", branch]);
      state.lastPullAt = new Date().toISOString();
      state.lastPullError = null;
    } catch (err) {
      await git(["rebase", "--abort"]).catch(() => {});
      const message = String(err.stderr || err.message).split("\n")[0].slice(0, 200);
      // Nothing to pull yet is the normal state of a repo whose first commit has not been pushed.
      if (/couldn't find remote ref|no such ref|not a valid object name/i.test(String(err.stderr || err.message))) return { moved: false };
      state.lastPullError = message;
      log({ level: "error", msg: "pull failed", error: message });
      return { moved: false, error: message };
    }
    const after = await git(["rev-parse", "HEAD"]).then((s) => s.trim()).catch(() => null);
    const moved = before !== after;
    if (moved) await changed("pull", null);
    return { moved };
  }
  const pull = () => locked(pullUnlocked);

  /** The periodic remote sync: pull what moved, then push what never made it (a push that failed
   * while the remote or the credentials were down is otherwise retried only by the next write). */
  function sync() {
    return locked(async () => {
      if (remote && !existsSync(join(dir, ".git"))) {
        await initUnlocked();
        if (!existsSync(join(dir, ".git"))) return { moved: false, error: state.lastPullError };
        await changed("pull", null);
      }
      const pulled = await pullUnlocked();
      if (remote) {
        const st = await statusUnlocked();
        if (state.lastPushOk === false || st.ahead > 0) await pushUnlocked();
      }
      return pulled;
    });
  }

  /** Ensures the working copy exists: clones the remote when the directory is absent or empty.
   * A remote with no branch yet (a brand-new repo) is initialised in place and gets its branch on
   * the first push; a remote that cannot be reached at all leaves no working copy (an unrelated
   * local history would only fail to rebase onto the real one later): `init` does not throw, `status()`
   * carries the reason in `lastPullError`, and `sync()` tries the clone again. */
  async function init() {
    return initUnlocked();
  }

  async function initUnlocked() {
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, ".git"))) {
      if (remote && readdirSync(dir).length === 0) {
        try {
          const heads = (await remoteGit(["ls-remote", "--heads", remote, branch])).trim();
          if (heads) {
            await remoteGit(["clone", "--branch", branch, remote, dir], { cwd: process.cwd(), timeout: 120_000 });
          } else {
            await git(["init", "-b", branch]);
            await git(["remote", "add", "origin", remote]);
          }
          state.lastPullError = null;
        } catch (err) {
          // The service starts without a working copy and says why in `status()`; the next sync tries the clone again.
          state.lastPullError = String(err.stderr || err.message).split("\n")[0].slice(0, 200);
          log({ level: "error", msg: "the working copy could not be cloned", error: state.lastPullError });
          return statusUnlocked();
        }
      } else {
        await git(["init", "-b", branch]);
        if (remote) await git(["remote", "add", "origin", remote]);
      }
    }
    return statusUnlocked();
  }

  /** Lock-free on purpose (doctor calls it while a write may be running), and read-only: without
   * `--no-optional-locks`, `git status` refreshes the index and can make a concurrent `git add`
   * fail on the lock. */
  async function statusUnlocked() {
    let head = null;
    let dirty = false;
    let ahead = null;
    try {
      if (!existsSync(join(dir, ".git"))) throw new Error("no working copy yet"); // never ask git inside a directory that is not the repository: it would answer for a parent's
      head = (await git(["rev-parse", "--short", "HEAD"])).trim();
      dirty = Boolean((await git(["--no-optional-locks", "status", "--porcelain"])).trim());
      if (remote) {
        // Before the first push there is no remote-tracking ref: everything committed is ahead.
        ahead = Number((await git(["rev-list", "--count", `origin/${branch}..HEAD`]).catch(() => git(["rev-list", "--count", "HEAD"]))).trim());
      }
    } catch {
      /* an empty repo has no HEAD yet */
    }
    return { dir, remote, branch, head, dirty, ahead, count: names().length, teamCount: names(TEAM).length, ...state, pushTimer: undefined };
  }

  const libraries = createLibraries(
    { dir, locked, git, commit, snapshot, restore, names, readSkillFromDisk, datesByName, skillDir, changed, reservedNames, productSkills, teamNames: () => names(TEAM), teamSkills, SkillError, actorLabel },
    { knownVoices, ownerName, limits: libraryLimits },
  );

  const sources = createSources(
    { dir, locked, git, commit, snapshot, restore, names, readSkillFromDisk, skillDir, changed, reservedNames, teamNames: () => names(TEAM), SkillError, actorLabel },
    { knownVoices, ownerName, limits: libraryLimits, fetchSource, statePath: sourcesStatePath, tmpRoot: sourcesTmpDir, budget: sourceBudget, now, log },
  );

  /** The keys of the people who have a library, from the `people/` directory. */
  function libraryKeys() {
    const root = join(dir, PEOPLE);
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((entry) => isPersonKey(entry) && statSync(join(root, entry)).isDirectory()).sort();
  }

  return { dir, teamList, teamGet, teamAgentSkills, teamWrite, teamRemove, teamHistory, teamRevert, push, pull, sync, init, status: statusUnlocked, limits, names, readSkillFromDisk, library: libraries.of, libraryKeys, sources: sources.of, refreshSources: sources.refreshDue, git, locked, commit, snapshot, restore, skillDir, changed, reservedNames, actorLabel, teamNames: () => names(TEAM) };
}
