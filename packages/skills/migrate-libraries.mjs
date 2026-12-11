// The one-time cutover to each person's library (LOR-920, C1). The skills service runs this at start, before its first scope sync,
// and again on its slow timer while something transient (the head's database not up yet, the owner's user id not known yet) held
// a step back. Every step is idempotent and recorded by a MARKER COMMIT (`Skill-Op: migrate`, `Area: people/<key>`, a `Source:`
// and, where names matter, a `Skills:` list), so a second run finds its own markers and changes nothing:
//
//   1. every top-level learned skill moves, with `git mv`, into the OWNER's library, rewritten to the library format (`voices` kept,
//      `agents: false`, `origin: learned`), one commit;
//   2. every personal skill in the head's database (`skills`, `source` not `deployment`) is COPIED into its author's library (every
//      voice of the tenant, `agents: false`, `origin: authored`, its `references/*.md` files; other files are listed as not carried),
//      one commit per author; then the pass checks per author that every document has its skill in the library (count and names)
//      and records the result. The documents are NOT deleted here (`forgetDatabaseCopies` does that, only on the operator's command);
//   3. the tenant's two retired prompt files (`profileFile`, `rulesFile`) become the owner's `rules/profile.md` and `rules/rules.md`
//      when the owner has none.
//
// A name that clashes with a product, a team or an existing library skill is reported, never overwritten. What a run found is
// kept in `<state>/skills/migration.json` and served on `/status`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ObjectId } from "mongodb";
import { RULE_FILES, isPersonKey, librarySkillsRel, libraryRel, rulesRel } from "@assistant/core/library-layout.mjs";
import { userKeyOf } from "@assistant/core/memory-bank.mjs";
import { normalizeEmail } from "@assistant/core/capabilities.mjs";
import { ownerUserIdOf } from "@assistant/core/scope.mjs";
import { dewrap } from "@assistant/core/prompt-dewrap.mjs";
import { LIBRARY_LIMITS, VENDORED_LIMITS, isValidSkillName, lintAlwaysOn, lintLibrarySkill } from "./lint.mjs";
import { REFERENCES_DIR, SKILL_FILE, readSkillMd, renderLibrarySkillMd } from "./skill-format.mjs";

const ACTOR = "migration";
const REFERENCE_FILE = /^references\/([a-z0-9][a-z0-9._-]{0,60}\.md)$/;
const MARKER = /^Skill-Op: migrate$/m;

/** The tenant's retired prompt files and the rules file each one becomes. */
const RULE_SOURCES = Object.freeze([
  { field: "profileFile", file: "profile.md" },
  { field: "rulesFile", file: "rules.md" },
]);

const tokensOf = (text) => Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / 4);

const emptyStatus = () => ({
  version: 1,
  at: null,
  owner: null,
  learned: { moved: [], remaining: [] },
  database: { readable: false, error: null, people: {} },
  rules: { copied: [], kept: [], skipped: [] },
  complete: false,
  retry: false,
});

/** The first line of an error, short enough to keep in a status file. */
const reasonOf = (err) => String(err?.message ?? err).split("\n")[0].slice(0, 200);

/** A digest of a personal skill document and its files, to tell later whether it changed. */
const hashOf = (doc, files) =>
  createHash("sha256")
    .update(JSON.stringify({ name: doc.name, description: doc.description ?? "", body: doc.body ?? "", files: files.map((f) => [String(f.relativePath), f.content ?? null]).sort((a, b) => a[0].localeCompare(b[0])) }))
    .digest("hex");

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createStore>} deps.store
 * @param {{ id: string, voices: Array<{id: string}>, access?: object, owner?: {name?: string}, retiredFiles?: Record<string, string> }} deps.tenant
 * @param {ReturnType<import("./mongo.mjs").createMongo>|null} deps.mongo
 * @param {string|null} [deps.tenantDir]  the tenant's own directory, where the retired prompt files are read from
 * @param {string|null} [deps.statePath]  where the result is kept (`<state>/skills/migration.json`); null keeps it in memory only
 * @param {(event: object) => void} [deps.log]
 * @param {() => Date} [deps.now]
 */
export function createMigration({ store, tenant, mongo, tenantDir = null, statePath = null, log = () => {}, now = () => new Date() }) {
  const voiceIds = tenant.voices.map((v) => v.id);
  let current = readStatus() ?? emptyStatus();

  function readStatus() {
    if (!statePath || !existsSync(statePath)) return null;
    try {
      return JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      return null;
    }
  }

  function save(status) {
    current = status;
    if (!statePath) return;
    mkdirSync(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(status, null, 1)}\n`);
    renameSync(tmp, statePath);
  }

  /** The head user id of the installation's owner, as a person key: `access.ownerUserId`, else the head's user with the owner's email. */
  async function ownerKey() {
    const known = ownerUserIdOf(tenant);
    if (known) return userKeyOf(known);
    const email = normalizeEmail(tenant.access?.owner);
    if (!email || !mongo) return null;
    const user = await (await mongo.db()).collection("users").findOne({ email }, { projection: { _id: 1 } });
    return user ? userKeyOf(String(user._id)) : null;
  }

  /** What the marker commits already carried: `{ <key>: Set<name> }` for one source, read from the repository's own history. */
  async function carried(source) {
    const raw = await store.git(["--no-optional-locks", "log", "--format=%B%x1e", "--grep=^Skill-Op: migrate$", "--extended-regexp"]).catch(() => "");
    const out = new Map();
    for (const message of raw.split("\x1e")) {
      if (!MARKER.test(message)) continue;
      const field = (name) => new RegExp(`^${name}: (.*)$`, "m").exec(message)?.[1]?.trim();
      if (field("Source") !== source) continue;
      const area = field("Area") ?? "";
      const key = area.startsWith("people/") ? area.slice("people/".length) : null;
      if (!key) continue;
      const set = out.get(key) ?? new Set();
      for (const name of (field("Skills") ?? "").split(/\s+/).filter(Boolean)) set.add(name);
      out.set(key, set);
    }
    return out;
  }

  /**
   * A marker commit with an untruncated `Skills:` list (the store's own `commit` clips trailers to 400 characters). `paths` are
   * what the step touched: the ones still on the disk are staged here, and a path that is gone (a skill `git mv` already moved, whose
   * removal is staged) is committed by name, which git accepts for a tracked file.
   */
  async function markerCommit(paths, key, source, subject, names = []) {
    const present = paths.filter((p) => existsSync(join(store.dir, p)));
    if (present.length) await store.git(["add", "-A", "--", ...present]);
    const staged = await store.git(["diff", "--cached", "--name-only"]);
    if (!staged.trim()) return null;
    const body = [`Skill-Op: migrate`, `Actor: ${ACTOR}`, `Area: ${libraryRel(key)}`, `Source: ${source}`, names.length ? `Skills: ${names.join(" ")}` : null].filter(Boolean).join("\n");
    await store.git(["commit", "-m", subject, "-m", body, "--", ...paths]);
    return (await store.git(["rev-parse", "HEAD"])).trim();
  }

  const abs = (rel) => join(store.dir, rel);

  // --- 1. the learned top level -------------------------------------------------------------------------------------------

  async function moveLearned(status) {
    const top = store.names();
    // A directory with a SKILL.md that did not parse is still a leftover: `names` lists only valid directory names, so read each.
    if (!top.length) return;
    const key = await ownerKey().catch(() => null);
    status.owner = key;
    if (!key) {
      status.learned.remaining = top.map((name) => ({ name, reason: "the owner's user id is not known yet (access.ownerUserId, or the owner's account in the head)" }));
      status.retry = true;
      return;
    }
    await store.locked(async () => {
      const area = librarySkillsRel(key);
      const taken = new Set(store.names(area));
      const reserved = new Set(store.reservedNames());
      const team = new Set(store.teamNames());
      const moves = [];
      for (const name of store.names()) {
        const skill = store.readSkillFromDisk(name);
        const clash = reserved.has(name) ? "a built-in skill has that name" : team.has(name) ? "a team skill has that name" : taken.has(name) ? "the owner's library already has a skill of that name" : null;
        if (!skill || skill.error) status.learned.remaining.push({ name, reason: skill?.error ?? "the skill could not be read" });
        else if (clash) status.learned.remaining.push({ name, reason: clash });
        else moves.push({ name, skill });
      }
      if (!moves.length) return;
      mkdirSync(abs(area), { recursive: true });
      const paths = moves.flatMap(({ name }) => [name, `${area}/${name}`]);
      try {
        for (const { name, skill } of moves) {
          await store.git(["mv", name, `${area}/${name}`]);
          writeFileSync(join(abs(area), name, SKILL_FILE), renderLibrarySkillMd({ name, description: skill.description, body: skill.body, audience: { voices: skill.voices, agents: false, machines: null }, origin: "learned" }));
        }
        await markerCommit(paths, key, "learned", `skill(${libraryRel(key)}): migrate ${moves.length} learned skill${moves.length === 1 ? "" : "s"}`, moves.map((m) => m.name));
      } catch (err) {
        // Put the tree back as it was: the skills go back to the top level, nothing half moved stays in the index.
        for (const { name } of moves) {
          // One skill at a time: a path git does not know (the one that made the move fail) must not stop the others coming back.
          await store.git(["reset", "-q", "--", name, `${area}/${name}`]).catch(() => {});
          await store.git(["checkout", "--", name]).catch(() => {});
          rmSync(join(abs(area), name), { recursive: true, force: true });
        }
        throw err;
      }
      status.learned.moved = moves.map((m) => m.name);
      await store.changed("migrate", null);
    });
  }

  // --- 2. the head's personal skills ----------------------------------------------------------------------------------------

  /** Every personal skill document with its files, grouped by author's person key. */
  async function readDocuments() {
    const db = await mongo.db();
    const docs = await db.collection("skills").find({ source: { $ne: "deployment" } }).toArray();
    const files = docs.length ? await db.collection("skillfiles").find({ skillId: { $in: docs.map((d) => d._id) } }).toArray() : [];
    const byDoc = new Map();
    for (const f of files) {
      const list = byDoc.get(String(f.skillId)) ?? [];
      list.push(f);
      byDoc.set(String(f.skillId), list);
    }
    const people = new Map();
    const unkeyed = [];
    for (const doc of docs) {
      let key;
      try {
        key = userKeyOf(String(doc.author));
      } catch {
        unkeyed.push(doc);
        continue;
      }
      const list = people.get(key) ?? [];
      list.push({ doc, files: byDoc.get(String(doc._id)) ?? [] });
      people.set(key, list);
    }
    return { people, unkeyed };
  }

  /** Copies one author's documents into their library and checks the result. */
  async function copyAuthor(key, entries, done, status) {
    // What each document was when it was copied: a copy made in an earlier run keeps its record, so `forget` can tell a document the person changed since.
    const hashes = Object.fromEntries(Object.entries(current.database?.people?.[key]?.hashes ?? {}).filter(([name]) => done.has(name)));
    const report = { documents: entries.length, carried: [], clashes: [], refused: [], notCarried: [], hashes, complete: false };
    status.database.people[key] = report;
    await store.locked(async () => {
      const area = librarySkillsRel(key);
      const reserved = new Set(store.reservedNames());
      const team = new Set(store.teamNames());
      const present = new Set(store.names(area));
      const seen = new Set();
      const staged = [];
      for (const { doc, files } of entries) {
        const name = doc.name;
        if (seen.has(name)) {
          report.clashes.push({ name, reason: "this person has two personal skills of that name" });
          continue;
        }
        seen.add(name);
        if (done.has(name)) {
          report.carried.push(name);
          continue;
        }
        const refusal = !isValidSkillName(name) ? "the name is not a library skill name (lowercase words joined by hyphens, at most six words)" : null;
        const clash = reserved.has(name) ? "a built-in skill has that name" : team.has(name) ? "a team skill has that name" : present.has(name) ? "the person's library already has a skill of that name" : null;
        if (refusal) {
          report.refused.push({ name, problems: [refusal] });
          continue;
        }
        if (clash) {
          report.clashes.push({ name, reason: clash });
          continue;
        }
        const references = [];
        for (const file of files) {
          const match = REFERENCE_FILE.exec(String(file.relativePath));
          if (!match) report.notCarried.push({ skill: name, file: String(file.relativePath), reason: "only references/*.md files are carried" });
          else if (file.isBinary || typeof file.content !== "string" || !file.content.trim()) report.notCarried.push({ skill: name, file: String(file.relativePath), reason: "the file has no text to carry" });
          else references.push({ name: match[1], content: file.content });
        }
        const skill = { name, description: String(doc.description ?? "").trim(), body: String(doc.body ?? "").trim(), references, audience: { voices: voiceIds, agents: false, machines: null }, origin: "authored" };
        // The text was written without this lint, so only what is unsafe or unbounded refuses a copy: style rules (`Use when`, an em dash) are relaxed like an external source's.
        const problems = lintLibrarySkill(skill, { knownVoices: voiceIds, limits: { ...LIBRARY_LIMITS, ...VENDORED_LIMITS }, ownerName: tenant.owner?.name, vendored: true });
        if (problems.length) {
          report.refused.push({ name, problems: problems.slice(0, 6) });
          continue;
        }
        staged.push(skill);
        report.hashes[name] = hashOf(doc, files);
      }
      if (present.size + staged.length > LIBRARY_LIMITS.perPerson) {
        for (const skill of staged.splice(0)) report.refused.push({ name: skill.name, problems: [`the library would pass its limit of ${LIBRARY_LIMITS.perPerson} skills`] });
      }
      if (staged.length) {
        const paths = staged.map((s) => `${area}/${s.name}`);
        try {
          for (const skill of staged) {
            const target = join(abs(area), skill.name);
            mkdirSync(target, { recursive: true });
            writeFileSync(join(target, SKILL_FILE), renderLibrarySkillMd(skill));
            if (skill.references.length) {
              mkdirSync(join(target, REFERENCES_DIR), { recursive: true });
              for (const ref of skill.references) writeFileSync(join(target, REFERENCES_DIR, ref.name), `${ref.content.trim()}\n`);
            }
          }
          await markerCommit(paths, key, "database", `skill(${libraryRel(key)}): migrate ${staged.length} personal skill${staged.length === 1 ? "" : "s"} from the head's database`, staged.map((s) => s.name));
        } catch (err) {
          await store.git(["reset", "-q", "--", ...paths]).catch(() => {});
          for (const skill of staged) rmSync(join(abs(area), skill.name), { recursive: true, force: true });
          throw err;
        }
        for (const skill of staged) report.carried.push(skill.name);
        await store.changed("migrate", null);
      }
      // The check the pass ends with: every document has its skill (count and names), and a skill copied now is on disk.
      const onDisk = new Set(store.names(area));
      const missing = entries.map((e) => e.doc.name).filter((n) => !report.carried.includes(n) || (!done.has(n) && !onDisk.has(n)));
      report.carried = report.carried.filter((n) => done.has(n) || onDisk.has(n));
      report.missing = [...new Set(missing)].sort();
      report.complete = report.missing.length === 0;
    });
  }

  async function copyDatabase(status) {
    if (!mongo) {
      status.database.error = "the head's database is not configured";
      return;
    }
    let documents;
    try {
      documents = await readDocuments();
    } catch (err) {
      status.database.error = `the head's database could not be read: ${reasonOf(err)}`;
      status.retry = true;
      return;
    }
    status.database.readable = true;
    const done = await carried("database");
    for (const [key, entries] of documents.people) {
      try {
        await copyAuthor(key, entries, done.get(key) ?? new Set(), status);
      } catch (err) {
        const report = status.database.people[key] ?? { documents: entries.length, carried: [], clashes: [], refused: [], notCarried: [], hashes: {}, complete: false };
        report.error = reasonOf(err);
        report.complete = false;
        status.database.people[key] = report;
        status.retry = true;
      }
    }
    if (documents.unkeyed.length) {
      status.database.unkeyed = documents.unkeyed.map((d) => String(d.name)).sort();
    }
  }

  // --- 3. the tenant's two prompt files -----------------------------------------------------------------------------------

  async function copyRules(status) {
    const retired = tenant.retiredFiles ?? {};
    const wanted = RULE_SOURCES.filter((s) => retired[s.field]);
    if (!wanted.length) return;
    const key = status.owner ?? (await ownerKey().catch(() => null));
    status.owner = key;
    if (!key) {
      status.rules.skipped = wanted.map((s) => ({ file: s.file, reason: "the owner's user id is not known yet" }));
      status.retry = true;
      return;
    }
    if (!tenantDir) {
      status.rules.skipped = wanted.map((s) => ({ file: s.file, reason: "the tenant's directory is not known to this service" }));
      return;
    }
    const done = (await carried("tenant-files")).get(key) ?? new Set(); // copied once, per file; a later edit or an empty file is the person's
    await store.locked(async () => {
      const files = {};
      for (const { field, file } of wanted) {
        if (done.has(file)) continue;
        const rel = rulesRel(key, file);
        if (existsSync(abs(rel)) && readFileSync(abs(rel), "utf8").trim() !== "") {
          status.rules.kept.push({ file, reason: "the owner already has this file" });
          continue;
        }
        const source = join(tenantDir, retired[field]);
        let text;
        try {
          text = readFileSync(source, "utf8");
        } catch {
          status.rules.skipped.push({ file, reason: `${retired[field]} could not be read` });
          continue;
        }
        if (!text.trim()) {
          status.rules.skipped.push({ file, reason: `${retired[field]} is empty` });
          continue;
        }
        // The render de-wrapped these files (`prompt-dewrap.mjs`) before the model read them, and the head fills a person's rules in after that
        // step, so the copy is de-wrapped here: the voices read the same text as before.
        const next = `${dewrap(text.replace(/\r\n/g, "\n")).trimEnd()}\n`;
        // The tenant's own text: the safety scans apply, the style rules (the em dash) do not, as for a personal skill in step 2.
        const problems = lintAlwaysOn(`rules/${file}`, next, { ownerName: tenant.owner?.name, style: false });
        if (problems.length) {
          status.rules.skipped.push({ file, reason: problems[0] });
          continue;
        }
        files[rel] = { file, text: next };
      }
      if (!Object.keys(files).length) return;
      // All the always-on text of one session is budgeted together: what is there already plus what comes in.
      const total = RULE_FILES.reduce((sum, f) => {
        const rel = rulesRel(key, f);
        const incoming = files[rel]?.text;
        return sum + tokensOf(incoming ?? (existsSync(abs(rel)) ? readFileSync(abs(rel), "utf8") : ""));
      }, 0);
      if (total > LIBRARY_LIMITS.rulesTokens) {
        for (const { file } of Object.values(files)) status.rules.skipped.push({ file, reason: `with the owner's other always-on text it would be about ${total} tokens (limit ${LIBRARY_LIMITS.rulesTokens})` });
        return;
      }
      for (const [rel, { file, text }] of Object.entries(files)) {
        try {
          mkdirSync(dirname(abs(rel)), { recursive: true });
          writeFileSync(abs(rel), text);
          await markerCommit([rel], key, "tenant-files", `rules(${libraryRel(key)}): migrate the tenant's ${file}`, [file]);
        } catch (err) {
          await store.git(["reset", "-q", "--", rel]).catch(() => {});
          rmSync(abs(rel), { force: true });
          throw err;
        }
        status.rules.copied.push(file);
        await store.changed("migrate", null);
      }
    });
  }

  // --- the pass -------------------------------------------------------------------------------------------------------------

  /**
   * Finishes or undoes what a crash left. Work in progress is never committed, so the working copy tells: a staged rename of a top-level skill into a
   * library is the learned step cut short (finish it: rewrite what was not rewritten, commit it with its marker); a library file that is new,
   * untracked or only added to the index is a copy step cut short (undo it, so the step redoes it and does not call its own files a clash).
   */
  async function recoverPending(status) {
    await store.locked(async () => {
      const raw = await store.git(["status", "--porcelain=v1", "--untracked-files=all"]);
      const moved = new Map(); // key -> Map(name -> old directory)
      const stray = [];
      for (const line of raw.split("\n").filter(Boolean)) {
        const code = line.slice(0, 2);
        const rest = line.slice(3);
        if (code[0] === "R" && rest.includes(" -> ")) {
          const [from, to] = rest.split(" -> ");
          const target = /^people\/([^/]+)\/skills\/([^/]+)\//.exec(to);
          const origin = /^([^/]+)\//.exec(from);
          if (target && origin && isPersonKey(target[1])) moved.set(target[1], (moved.get(target[1]) ?? new Map()).set(target[2], origin[1]));
        } else if (rest.startsWith("people/")) stray.push(rest);
      }
      for (const path of stray) {
        const inMoved = [...moved].some(([key, names]) => [...names.keys()].some((n) => path.startsWith(`people/${key}/skills/${n}/`)));
        if (inMoved) continue;
        await store.git(["reset", "-q", "--", path]).catch(() => {});
        rmSync(abs(path), { recursive: true, force: true });
        for (let dir = dirname(abs(path)); dir.startsWith(abs("people") + "/") && existsSync(dir) && readdirSync(dir).length === 0; dir = dirname(dir)) rmSync(dir, { recursive: true });
        log({ level: "warn", msg: "library migration: removed a half written file", path });
      }
      for (const [key, names] of moved) {
        const area = librarySkillsRel(key);
        for (const name of names.keys()) {
          const file = join(abs(area), name, SKILL_FILE);
          const skill = existsSync(file) ? readSkillMd(readFileSync(file, "utf8")) : null;
          if (skill && !skill.error && skill.origin === null) {
            writeFileSync(file, renderLibrarySkillMd({ name, description: skill.description, body: skill.body, audience: { voices: skill.voices, agents: false, machines: null }, origin: "learned" }));
          }
        }
        const list = [...names.keys()];
        await markerCommit([...names].flatMap(([name, old]) => [old, `${area}/${name}`]), key, "learned", `skill(${libraryRel(key)}): migrate ${list.length} learned skill${list.length === 1 ? "" : "s"}`, list);
        status.learned.moved.push(...list);
        await store.changed("migrate", null);
      }
    });
  }

  /** Runs the recovery and the three steps; never throws (a step that fails is in the status and the next run tries it again). */
  async function run() {
    const status = emptyStatus();
    status.at = now().toISOString();
    for (const [name, step] of [["recovery", recoverPending], ["learned skills", moveLearned], ["personal skills", copyDatabase], ["prompt files", copyRules]]) {
      try {
        await step(status);
      } catch (err) {
        status.retry = true;
        status.error = `${status.error ? `${status.error}; ` : ""}the ${name} step failed: ${reasonOf(err)}`;
        log({ level: "error", msg: "library migration step failed", step: name, error: reasonOf(err) });
      }
    }
    // What a run leaves for the learned top level is read from the disk, so a skill the step could not move (or one added since) shows.
    status.learned.remaining = store.names().map((name) => status.learned.remaining.find((r) => r.name === name) ?? { name, reason: "still at the top level" });
    status.complete = !status.error && status.learned.remaining.length === 0 && status.rules.skipped.length === 0 && status.database.readable && Object.values(status.database.people).every((p) => p.complete);
    save(status);
    log({ level: status.complete ? "info" : "warn", msg: "library migration", complete: status.complete, moved: status.learned.moved.length, people: Object.keys(status.database.people).length });
    return status;
  }

  /**
   * Deletes the head's personal skills of the people whose copy the status records as complete: only the documents whose names the copy
   * carried, with their files, their sharing entries and their place in agents' skill lists, the way the head's own delete does. Each
   * document is checked again first: its skill must still be in the library, and the document must be what it was when it was copied
   * (the hash the copy recorded), or it is kept and named. A person whose skills left files behind (`notCarried`) is skipped unless
   * `discardFiles` says those files may go. `dryRun` lists and deletes nothing.
   */
  async function forgetDatabaseCopies({ dryRun = false, discardFiles = false } = {}) {
    const status = readStatus() ?? current;
    if (!mongo) throw new Error("the head's database is not configured");
    const db = await mongo.db();
    const result = { dryRun, people: [] };
    for (const [key, report] of Object.entries(status.database?.people ?? {})) {
      const entry = { key, deleted: [], kept: [], skipped: null, filesLeft: report.notCarried?.length ?? 0 };
      result.people.push(entry);
      if (!report.complete) {
        entry.skipped = "the copy is not recorded as complete";
        continue;
      }
      if (entry.filesLeft && !discardFiles) {
        entry.skipped = `${entry.filesLeft} file(s) were not carried; run again with discard files to delete them with the documents`;
        continue;
      }
      const author = ObjectId.isValid(key) && key.length === 24 ? new ObjectId(key) : key;
      const found = await db.collection("skills").find({ author, name: { $in: report.carried }, source: { $ne: "deployment" } }).toArray();
      const files = found.length ? await db.collection("skillfiles").find({ skillId: { $in: found.map((d) => d._id) } }).toArray() : [];
      const docs = [];
      for (const doc of found) {
        const mine = files.filter((f) => String(f.skillId) === String(doc._id));
        const expected = report.hashes?.[doc.name];
        if (!(await store.library(key).get(doc.name))) entry.kept.push({ name: doc.name, reason: "its skill is not in the library" });
        else if (!expected) entry.kept.push({ name: doc.name, reason: "no record of the document as it was copied" });
        else if (hashOf(doc, mine) !== expected) entry.kept.push({ name: doc.name, reason: "the document changed since the copy" });
        else docs.push(doc);
      }
      entry.deleted = docs.map((d) => d.name).sort();
      if (dryRun || !docs.length) continue;
      const ids = docs.map((d) => d._id);
      const idStrings = ids.map(String);
      await db.collection("skills").deleteMany({ _id: { $in: ids } });
      await db.collection("skillfiles").deleteMany({ skillId: { $in: ids } });
      await db.collection("aclentries").deleteMany({ resourceType: "skill", resourceId: { $in: ids } });
      await db.collection("agents").updateMany({ skills: { $in: [...ids, ...idStrings] } }, { $pull: { skills: { $in: [...ids, ...idStrings] } } });
    }
    return result;
  }

  return { run, status: () => current, forgetDatabaseCopies };
}
