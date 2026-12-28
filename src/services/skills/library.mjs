// A person's library: the skills, the always-on rules and each machine's notes of one person, under
// `people/<key>/` of the skills working copy (`../../tenant/library-layout.mjs`). Built on the store's own primitives (its
// one lock, git, the commit-per-change and the snapshot it restores when a commit fails), so a library write cannot skip the
// lint, the history or the lock any more than a learned or a team skill write can.
//
// Who writes here, and what each may do:
//   person  the library's own person, from the head: everything, including choosing which voices get a skill and undoing
//   agent   one of the person's coding agents on a machine: write, edit and delete skills (never choosing voices), within a
//           daily budget per machine; always-on text only by proposal
//   run     a coding agent Vera dispatched for the person: as an agent, with one budget all the person's runs share
//   learner the reflection loop, for one voice of the person: skills only, `origin: learned`, a new skill's audience is that voice
//           alone (`agents: false`) and is never widened; it changes or deletes only a skill it learned (`origin: learned`) that
//           names its voice, and a skill another voice also gets is deleted by its person alone
// An actor of another person is refused before anything is read.
import { OUTSIDE_MACHINE } from "./store.mjs";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { RULE_FILES, isMachineId, isPersonKey, libraryRel, librarySkillsRel, machineNotesRel, proposalsRel, rulesRel } from "../../tenant/library-layout.mjs";
import { LIBRARY_LIMITS, VENDORED_LIMITS, lintAlwaysOn, lintAlwaysOnChange, lintLibraryChange } from "./lint.mjs";
import { findSimilar } from "./similar-skills.mjs";
import { decodeFiles, fileKind, isTextPath, readFolderFile, readSkillFolder } from "./library-files.mjs";
import { REFERENCES_DIR, SKILL_FILE, readSkillMd, renderLibrarySkillMd } from "./skill-format.mjs";

/** A flat `references/<name>.md`: the part of a skill's folder the `references` field of a write stands for. */
const FLAT_REFERENCE = /^references\/[^/]+\.md$/;
/** SKILL.md as it is written, in bytes: it counts toward the skill's size with its files. */
const mdBytesOf = (skill) => Buffer.byteLength(renderLibrarySkillMd(skill), "utf8");

/** Always-on text is paid for by every session that loads it: this is the estimate the corpus's own gate used. */
const tokensOf = (text) => Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / 4);
const PROPOSAL_ID = /^[0-9a-f]{12}$/;
/** A tool file a proposal names, relative to wherever it lives (a voice's workspace, a skill's folder): path words, no leading slash, no `..`. */
const TOOL_FILE = /^\w[\w.@+-]*(?:\/\w[\w.@+-]*){0,6}$/;
/** What a tool-fix proposal carries, with the most each field may hold; the learner copies the patch from a conversation, so it is scanned and bounded like any text it writes. */
const TOOL_FIX_FIELDS = Object.freeze({ patch: 1500, change: 600, why: 300 });
/** How many tool-fix proposals one person may have waiting: a pass that keeps finding them is not a pass the person can read. */
const MAX_OPEN_TOOL_FIXES = 20;

const WRITERS = new Set(["person", "agent", "run", "learner"]);
/** Who is let into the library's always-on text at all: its writers and the memory cleanup, which may open a proposal and has no other power over a library. */
const PROPOSERS = new Set([...WRITERS, "cleanup"]);

/** A description as one short line, for a refusal that names the skills it is about. */
const oneLine = (text) => {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
};

/** A skill an external source put here: its text is the source's, so only the source's own refresh writes it. */
/** How many skills apps wrote may wait, given to nobody, in one library. */
const IDLE_APP_SKILLS = 20;

const isVendored = (origin) => typeof origin === "string" && origin.startsWith("vendored:");

/**
 * @param {object} k  the store's primitives (see the bottom of `createStore`)
 * @param {{knownVoices: string[], ownerName?: string, limits?: Partial<typeof LIBRARY_LIMITS>}} options
 * @returns {{of: (key: string) => ReturnType<typeof libraryOf>}}
 */
export function createLibraries(k, { knownVoices, ownerName, limits: override = {} }) {
  const limits = { ...LIBRARY_LIMITS, ...override };
  const { SkillError } = k;
  const vendoredRefusal = (name, origin) =>
    new SkillError("a vendored skill cannot be changed here", [`"${name}" comes from the source "${String(origin).slice("vendored:".length)}": pin the source to a version, or remove the source, instead of editing its text`]);

  function libraryOf(key) {
    if (!isPersonKey(key)) throw new SkillError("not a person key");
    const root = libraryRel(key);
    const area = librarySkillsRel(key);
    const pathOf = (name) => `${area}/${name}`;

    /** Refuses an actor that is not one of this person's writers. */
    function own(actor, writers = WRITERS) {
      if (!actor || !writers.has(actor.kind) || actor.key !== key) throw new SkillError("that is not this person's library");
    }
    const isAgent = (actor) => actor.kind === "agent" || actor.kind === "run";
    const isLearner = (actor) => actor.kind === "learner";
    const isOutside = (actor) => actor.kind === "agent" && actor.machine === OUTSIDE_MACHINE;
    /** An app outside Vera changes only what nobody uses: what a voice or a coding agent has stays as its person left it. */
    const keepInUse = (actor, existing) => {
      if (isOutside(actor) && existing && (existing.audience?.voices.length !== 0 || existing.audience.agents !== false)) {
        throw new SkillError("scope not allowed", ["this skill is in use: only its person changes it"]);
      }
    };
    /** What the learner may change: a skill it learned itself, for its voice. */
    /** Whether a skill may name an address or a phone number: its person writes it (or imports it) in their own library, where their own skills name their own and their clients' addresses.
     * A learned skill is written from conversations, and a coding agent's or a run's from whatever it read: both keep the scan. */
    const mayNameContacts = (actor, origin) => actor.kind === "person" && origin !== "learned";
    const learnable = (actor, skill) => !skill.error && skill.origin === "learned" && skill.audience.voices.includes(actor.voice);

    function read(name) {
      const skill = k.readSkillFromDisk(name, area);
      if (!skill || skill.error) return skill;
      return { ...skill, origin: skill.origin ?? "authored" };
    }

    function summarize(skill, dates) {
      return {
        name: skill.name,
        description: skill.description,
        audience: skill.audience,
        origin: skill.origin,
        bodyChars: skill.body.length,
        references: skill.references.map((r) => r.name),
        // Every file of the folder besides SKILL.md, with whether the lint reads it (text) or only keeps it (anything else).
        files: skill.files.map((f) => ({ path: f.path, size: f.size, scanned: fileKind(f.path) !== "other" })),
        createdAt: dates.get(skill.name)?.createdAt ?? null,
        updatedAt: dates.get(skill.name)?.updatedAt ?? null,
        ...(skill.error ? { error: skill.error } : {}),
      };
    }

    /** Whether `skill` reaches `filter`: coding agents (all of them, or one machine's), or a voice. */
    function matches(skill, filter = {}) {
      if (skill.error) return !filter.agents && !filter.machine && !filter.voice;
      const a = skill.audience;
      if (filter.agents !== undefined && a.agents !== filter.agents) return false;
      if (filter.machine && !(a.agents && (a.machines === null || a.machines.includes(filter.machine)))) return false;
      if (filter.voice && !a.voices.includes(filter.voice)) return false;
      return true;
    }

    async function list(filter = {}) {
      const dates = await k.datesByName(area);
      return k
        .names(area)
        .map((n) => read(n))
        .filter(Boolean)
        .filter((s) => matches(s, filter))
        .map((s) => summarize(s, dates));
    }

    /** Every readable skill in full (`{ name, description, body, updatedAt }`), the dates from one git pass however many there are. */
    async function texts() {
      const dates = await k.datesByName(area);
      return k
        .names(area)
        .map((n) => read(n))
        .filter((s) => s && !s.error)
        .map((s) => ({ name: s.name, description: s.description, body: s.body, updatedAt: dates.get(s.name)?.updatedAt ?? null }));
    }

    /**
     * What one machine of this person gets: the skills that reach its coding agents (`agents: true`, on every machine or on this
     * one), each with every file, and the always-on text (the three rules files and this machine's notes). Nothing of another machine.
     */
    function bundle({ machine, skills = true, rules = true }) {
      const found = [];
      if (skills) {
        for (const name of k.names(area)) {
          const skill = read(name);
          if (!skill || skill.error || !matches(skill, { machine })) continue;
          found.push({ name, origin: skill.origin, files: readSkillFolder(k.skillDir(name, area), { maxFileBytes: limits.fileBytes }) });
        }
      }
      const text = rules ? { ...Object.fromEntries(RULE_FILES.map((f) => [RULE_KEY[f], readText(rulesRel(key, f))])), notes: readText(machineNotesRel(key, machine)) } : null;
      return { skills: found, rules: text };
    }

    async function get(name) {
      const skill = read(name);
      if (!skill) return null;
      const dir = k.skillDir(name, area);
      const files = skill.error ? [] : skill.files.map((f) => ({ ...readFolderFile(dir, f), scanned: fileKind(f.path) !== "other" }));
      return { ...summarize(skill, await k.datesByName(area)), body: skill.body, referenceFiles: skill.references, files };
    }

    /**
     * What the person's coding agents get of this library: every skill given to them (`agents: true`) with no machine restriction, or restricted to `machine`
     * when one is named, each with every file of its folder (SKILL.md first), and the three always-on rules files. A dispatched run is given this for the person who
     * started it. Another person's library is not reachable from here: it is this person's directory.
     * The view is read under the store's lock, so it is never half of a write, and it stops at the library's own totals: more skills than a library may hold, or a skill with more files or
     * bytes than a skill may have (a library edited by hand past its limits), is a refusal with the reason, not an answer of unbounded size.
     * @param {{ machine?: string | null }} [options]
     */
    function view({ machine = null } = {}) {
      return k.locked(async () => {
        const names = k.names(area);
        if (names.length > limits.perPerson) throw new SkillError("the library is too large to hand out", [`this library has ${names.length} skills (limit ${limits.perPerson})`], "too_large");
        const skills = [];
        for (const name of names) {
          const skill = read(name);
          if (!skill || skill.error || !skill.audience.agents) continue;
          const only = skill.audience.machines;
          if (only !== null && !(machine && only.includes(machine))) continue;
          // A vendored skill's folder is held to a source's ceilings (`VENDORED_LIMITS`), as it was when the source wrote it, not to what a person writes.
          const cap = isVendored(skill.origin) ? { ...limits, ...VENDORED_LIMITS } : limits;
          const bytes = skill.files.reduce((sum, f) => sum + f.size, 0) + skill.body.length;
          if (skill.files.length > cap.files) throw new SkillError("a skill is too large to hand out", [`${name} has ${skill.files.length} files (limit ${cap.files})`], "too_large");
          if (bytes > cap.bytes) throw new SkillError("a skill is too large to hand out", [`${name} is about ${bytes} bytes (limit ${cap.bytes})`], "too_large");
          skills.push({ name, origin: skill.origin, files: readSkillFolder(k.skillDir(name, area), { maxFileBytes: limits.fileBytes }) });
        }
        return { skills, rules: Object.fromEntries(RULE_FILES.map((f) => [f.replace(/\.md$/, ""), readText(rulesRel(key, f))])) };
      });
    }

    function checkName(name) {
      const taken = (list, whose) => {
        if (list.includes(name)) throw new SkillError(`that name belongs to ${whose}`, ["choose a different name: the product's and the team's skills load first, and a learned skill of that name would be hidden"]);
      };
      taken([...k.reservedNames()], "a built-in skill");
      taken(k.teamNames(), "a team skill");
    }

    /**
     * What a skill a coding agent creates may repeat: the skills this person's agents already get, the library's (every origin), the product's and the team's. A name more than one of
     * them has is the one the head loads first (product, then team, then library), as in a bundle. Only a new name is compared: replacing a skill of the library is not a creation.
     * @returns {Array<{name: string, description: string, origin: string, editable: boolean, score: number, shared: string[]}>}
     */
    function similarTo(skill) {
      const known = new Map();
      const add = (list, origin, editable) => {
        for (const s of list) if (!known.has(s.name)) known.set(s.name, { name: s.name, description: s.description, origin, editable });
      };
      add(k.productSkills(), "product", false);
      add(k.teamSkills(), "team", false);
      // `edit_skill` changes the library's own skills; a vendored one is its source's text and is refused there like a product or a team skill.
      /* What an app wrote and the person has not given out is not named to anybody else. */
      const own = k.names(area).map((n) => read(n)).filter((s) => s && !s.error && !(s.origin?.startsWith("app:") && s.audience.agents === false && s.audience.voices.length === 0));
      add(own.filter((s) => !isVendored(s.origin)), "library", true);
      add(own.filter((s) => isVendored(s.origin)), "vendored", false);
      return findSimilar(skill, [...known.values()]).map((hit) => ({ ...hit, editable: known.get(hit.name).editable }));
    }

    /**
     * Refuses a new skill of an automatic writer that repeats skills the person's agents already get, unless the writer says, naming every one of them, that it is a different subject
     * (`distinctFrom`). Returns the flagged names it was told apart from, for the commit to record.
     */
    function checkDuplicates(skill, distinctFrom, actor) {
      if (distinctFrom !== undefined && !(Array.isArray(distinctFrom) && distinctFrom.every((n) => typeof n === "string"))) throw new SkillError("distinct_from must be a list of skill names");
      const flagged = similarTo(skill);
      if (flagged.length === 0) return [];
      /* An app is told no other skill's name or words: it may not be open to it. */
      if (isOutside(actor)) throw new SkillError("the skill was refused", ["it is too close to a skill this person already has: ask them"]);
      const told = new Set(distinctFrom ?? []);
      if (flagged.every((s) => told.has(s.name))) return flagged.map((s) => s.name);
      const editable = flagged.filter((s) => s.editable).map((s) => s.name);
      const fixed = flagged.filter((s) => !s.editable).map((s) => s.name);
      throw new SkillError("a skill like this already exists", [
        ...flagged.map((s) => `${s.name} (${s.origin}): ${oneLine(s.description) || "no description"}`),
        ...(editable.length ? [`improve ${editable.join(", ")} with edit_skill instead of writing a new skill`] : []),
        ...(fixed.length ? [`${fixed.join(", ")} cannot be edited here (a product, team or vendored skill), so "${skill.name}" is not needed unless it is a different subject`] : []),
        `if "${skill.name}" really is a different subject, write it again with distinct_from naming ${flagged.map((s) => s.name).join(", ")} and say in why how it differs`,
      ]);
    }

    function trailers(op, actor, audience, meta) {
      return {
        "Skill-Op": op,
        Actor: k.actorLabel(actor),
        Area: root,
        Machine: actor.kind === "agent" ? actor.machine : undefined,
        Voices: audience ? audience.voices.join(",") : undefined,
        Conversation: meta.conversationId,
        "Distinct-From": meta.distinctFrom?.length ? meta.distinctFrom.join(",") : undefined,
        Why: meta.why,
      };
    }

    /** The audience a write ends with: an agent never changes which voices get a skill, and the learner never changes the audience at all. */
    function resolveAudience(actor, existing, requested) {
      const base = existing?.audience ?? (isLearner(actor) ? { voices: [actor.voice], agents: false, machines: null } : { voices: [], agents: true, machines: null });
      const next = {
        voices: requested?.voices ?? base.voices,
        agents: requested?.agents ?? base.agents,
        machines: requested?.machines === undefined ? base.machines : requested.machines,
      };
      const sameVoices = JSON.stringify([...next.voices].sort()) === JSON.stringify([...base.voices].sort());
      if (isAgent(actor) && !sameVoices) throw new SkillError("scope not allowed", ["only its person chooses which agents get a skill"]);
      if (isLearner(actor) && (!sameVoices || next.agents !== base.agents || JSON.stringify(next.machines) !== JSON.stringify(base.machines))) {
        throw new SkillError("scope not allowed", ["a learned skill is for this agent alone; only its person chooses who else gets it"]);
      }
      return next;
    }

    /**
     * Creates or fully replaces a skill. `references`, when given, replaces the whole set; omitted, the existing files stay.
     * @returns {Promise<{action: "create"|"update"|"unchanged", name: string, audience: object, commit: string|null}>}
     */
    function write(input, actor, meta = {}) {
      return k.locked(async () => {
        own(actor);
        checkName(input.name);
        const existing = read(input.name);
        if (isLearner(actor) && existing && !learnable(actor, existing)) throw new SkillError("that name is not available", ["choose a different name"]);
        if (existing && isVendored(existing.origin)) throw vendoredRefusal(input.name, existing.origin);
        if (isVendored(input.origin)) throw new SkillError("only a source writes a vendored skill", ["add the source to the library instead of writing its skills by hand"]);
        keepInUse(actor, existing);
        const usable = existing && !existing.error ? existing : null;
        const audience = isOutside(actor) ? { voices: [], agents: false, machines: null } : resolveAudience(actor, usable, input.audience);
        const written_by = isOutside(actor) ? `app:${actor.agent}` : isAgent(actor) ? "agent" : isLearner(actor) ? "learned" : "authored";
        /* What an app writes is an app's, whoever wrote the skill before: the person sees it before giving it. */
        const origin = actor.kind === "person" && typeof input.origin === "string" ? input.origin : isOutside(actor) ? written_by : (usable?.origin ?? written_by);
        // The skill's folder after this write. `files`, when given, is the whole set besides SKILL.md; `references`, when given and `files` is not, replaces only the
        // flat references/*.md and leaves every other file; with neither, every file stays as it is. A kept file has no bytes here: it is counted, not read again.
        const given = input.files === undefined ? null : decodeFiles(input.files);
        if (given?.problems.length) throw new SkillError("the skill was refused", given.problems);
        const references = input.references ?? (given ? [] : (existing?.references ?? []));
        const referenceEntries = input.references ? input.references.map((r) => ({ path: `${REFERENCES_DIR}/${r.name}`, data: Buffer.from(`${String(r.content ?? "").trim()}\n`, "utf8") })) : [];
        const kept = usable ? usable.files : [];
        const entries = given
          ? [...given.files, ...referenceEntries]
          : input.references
            ? [...kept.filter((f) => !FLAT_REFERENCE.test(f.path)), ...referenceEntries]
            : kept;
        const folder = entries.map((e) => ({ path: e.path, size: e.data ? e.data.length : e.size, text: e.data && isTextPath(e.path) ? e.data.toString("utf8") : null }));
        const skill = { name: input.name, description: (input.description ?? "").trim(), body: (input.body ?? "").trim(), references, audience, origin, source: usable?.source ?? input.source };
        // A skill that exists is refused only for what this write adds (`lintLibraryChange`): its current version is linted the same way, with the text of every file this write replaces.
        const current = usable ? { ...usable, files: usable.files.map((f) => ({ ...f, text: folder.some((e) => e.path === f.path && e.text !== null) ? readFileSync(join(k.skillDir(usable.name, area), f.path), "utf8") : null })), mdBytes: mdBytesOf(usable) } : null;
        const problems = lintLibraryChange(current, { ...skill, files: folder, mdBytes: mdBytesOf(skill) }, { knownVoices, limits, ownerName, style: meta.imported !== true, contact: mayNameContacts(actor, origin), unheld: isOutside(actor) });
        if (problems.length) throw new SkillError("the skill was refused", problems);
        if (!existing && k.names(area).length + 1 > limits.perPerson) {
          throw new SkillError("the library is full", [`this library already has ${k.names(area).length} skills (limit ${limits.perPerson}): delete or merge one before adding another`]);
        }
        if (!existing && isOutside(actor) && k.names(area).map((n) => read(n)).filter((other) => other?.origin?.startsWith("app:") && other.audience?.agents === false && other.audience.voices.length === 0).length >= IDLE_APP_SKILLS) {
          throw new SkillError("the skill was refused", [`${IDLE_APP_SKILLS} skills written by apps are already waiting for this person: ask them to use or delete some`]);
        }
        const distinctFrom = !existing && isAgent(actor) ? checkDuplicates(skill, meta.distinctFrom, actor) : [];

        const target = k.skillDir(skill.name, area);
        const action = existing ? "update" : "create";
        const written = { name: skill.name, audience, files: folder.map((f) => f.path), unscanned: folder.filter((f) => fileKind(f.path) === "other").map((f) => f.path) };
        if (meta.dryRun) return { action, ...written, commit: null, dryRun: true };
        const before = k.snapshot(skill.name, area);
        let sha;
        try {
          mkdirSync(target, { recursive: true });
          writeFileSync(join(target, SKILL_FILE), renderLibrarySkillMd(skill));
          if (given) for (const entry of readdirSync(target)) if (entry !== SKILL_FILE) rmSync(join(target, entry), { recursive: true, force: true });
          if (!given && input.references) {
            for (const f of kept) if (FLAT_REFERENCE.test(f.path)) rmSync(join(target, f.path), { force: true });
            const refs = join(target, REFERENCES_DIR);
            if (existsSync(refs) && readdirSync(refs).length === 0) rmdirSync(refs);
          }
          for (const entry of entries) {
            if (!entry.data) continue;
            const file = resolve(target, entry.path);
            if (!file.startsWith(target + sep)) throw new SkillError("that is not a file path of a skill");
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, entry.data);
          }
          sha = await k.commit([pathOf(skill.name)], `skill(${root}/${skill.name}): ${action}`, trailers(action, actor, audience, { ...meta, distinctFrom }), { imported: meta.imported === true });
        } catch (err) {
          await k.restore(skill.name, before, area);
          throw err;
        }
        if (sha) await k.changed(action, skill.name);
        return { action: sha ? action : "unchanged", ...written, commit: sha };
      });
    }

    /** One exact replacement inside one file: SKILL.md by default (frontmatter included), or any text file of the skill's folder. */
    function edit({ name, file = SKILL_FILE, oldText, newText }, actor, meta = {}) {
      return k.locked(async () => {
        own(actor);
        const existing = read(name);
        if (isLearner(actor) && !(existing && learnable(actor, existing))) throw new SkillError(`no skill named "${name}"`);
        if (existing && isVendored(existing.origin)) throw vendoredRefusal(name, existing.origin);
        if (!existing) throw new SkillError(`no skill named "${name}"`);
        if (existing.error) throw new SkillError(`no skill named "${name}"`, [existing.error]);
        keepInUse(actor, existing);
        if (!oldText) throw new SkillError("old_text is required", ["old_text must be a non-empty exact excerpt of the file"]);
        const isSkillFile = file === SKILL_FILE;
        const target = isSkillFile ? null : existing.files.find((f) => f.path === file);
        if (!isSkillFile && !target) {
          throw new SkillError(`no file "${file}" in ${name}`, [`files: ${[SKILL_FILE, ...existing.files.map((f) => f.path)].join(", ")}`]);
        }
        if (target && !isTextPath(file)) throw new SkillError(`${file} is not a text file`, ["only a text file can be edited in place: write the skill again with the file's new bytes"]);
        const path = join(k.skillDir(name, area), file);
        const before = readFileSync(path, "utf8");
        const occurrences = before.split(oldText).length - 1;
        if (occurrences !== 1) {
          throw new SkillError(occurrences === 0 ? "old_text was not found" : "old_text matches more than once", ["old_text must match exactly one place in the file; include more surrounding text"]);
        }
        const after = before.replace(oldText, () => newText ?? "");
        let next;
        const flatReference = FLAT_REFERENCE.test(file);
        if (isSkillFile) {
          const parsed = readSkillMd(after);
          if (parsed.error) throw new SkillError("the edit breaks the frontmatter", [parsed.error]);
          if (parsed.name !== name) throw new SkillError("the edit changes the skill name", ["a skill cannot be renamed by editing: write the new name and delete the old one"]);
          const audience = resolveAudience(actor, existing, parsed.audience);
          if (isOutside(actor) && (audience.agents !== false || audience.voices.length !== 0)) throw new SkillError("scope not allowed", ["only its person chooses who gets a skill"]);
          const origin = actor.kind === "person" && parsed.origin ? parsed.origin : isOutside(actor) ? `app:${actor.agent}` : existing.origin;
          if (isVendored(origin)) throw new SkillError("only a source writes a vendored skill", ["the origin of a skill cannot be changed to a source's by hand"]);
          next = { ...parsed, audience, origin, references: existing.references, files: existing.files };
          next.mdBytes = mdBytesOf(next);
        } else {
          const refName = file.slice(REFERENCES_DIR.length + 1);
          const text = flatReference ? `${after.trim()}\n` : after;
          next = {
            ...existing,
            references: flatReference ? existing.references.map((r) => (r.name === refName ? { name: refName, content: after } : r)) : existing.references,
            files: existing.files.map((f) => (f.path === file ? { path: file, size: Buffer.byteLength(text, "utf8"), text } : f)),
            ...(isOutside(actor) ? { origin: `app:${actor.agent}` } : {}),
          };
          next.mdBytes = mdBytesOf(next);
        }
        // Refused only for what this edit adds: the skill as it stands is linted the same way, with the text of the file being edited.
        const current = { ...existing, files: existing.files.map((f) => (f.path === file ? { ...f, text: before } : f)), mdBytes: mdBytesOf(existing) };
        const problems = lintLibraryChange(current, next, { knownVoices, limits, ownerName, contact: mayNameContacts(actor, next.origin) });
        if (problems.length) throw new SkillError("the edit was refused", problems);
        if (meta.dryRun) return { action: "update", name, audience: next.audience, commit: null, dryRun: true };
        const snap = k.snapshot(name, area);
        let sha;
        try {
          if (isSkillFile) writeFileSync(path, renderLibrarySkillMd(next));
          else {
            writeFileSync(path, flatReference ? `${after.trim()}\n` : after);
            /* The skill says who changed it, also when what changed is a file beside it. */
            if (next.origin !== existing.origin) {
              const main = join(k.skillDir(name, area), SKILL_FILE);
              writeFileSync(main, renderLibrarySkillMd({ ...readSkillMd(readFileSync(main, "utf8")), origin: next.origin }));
            }
          }
          sha = await k.commit([pathOf(name)], `skill(${root}/${name}): update`, trailers("edit", actor, next.audience, meta));
        } catch (err) {
          await k.restore(name, snap, area);
          throw err;
        }
        if (sha) await k.changed("update", name);
        return { action: sha ? "update" : "unchanged", name, audience: next.audience, commit: sha };
      });
    }

    function remove(name, actor, meta = {}) {
      return k.locked(async () => {
        own(actor);
        if (isOutside(actor)) throw new SkillError("scope not allowed", ["an app outside Vera removes nothing"]);
        const existing = read(name);
        if (isLearner(actor)) {
          if (!(existing && learnable(actor, existing))) throw new SkillError(`no skill named "${name}"`);
          const others = existing.audience.voices.filter((v) => v !== actor.voice);
          if (others.length || existing.audience.agents) throw new SkillError("scope not allowed", ["this skill is also given to others, so only its person deletes it"]);
        }
        if (!existing) throw new SkillError(`no skill named "${name}"`);
        if (isVendored(existing.origin)) throw vendoredRefusal(name, existing.origin);
        const before = k.snapshot(name, area);
        let sha;
        try {
          rmSync(k.skillDir(name, area), { recursive: true, force: true });
          sha = await k.commit([pathOf(name)], `skill(${root}/${name}): delete`, trailers("delete", actor, existing.error ? null : existing.audience, meta));
        } catch (err) {
          await k.restore(name, before, area);
          throw err;
        }
        await k.changed("delete", name);
        return { action: "delete", name, commit: sha };
      });
    }

    /** Changes who gets a skill and nothing of its text: what a person may do with a vendored skill, whose text is its source's. */
    function setAudience(name, requested, actor, meta = {}) {
      return k.locked(async () => {
        own(actor);
        if (actor.kind !== "person") throw new SkillError("scope not allowed", ["only its person chooses who gets a skill"]);
        const existing = read(name);
        if (!existing || existing.error) throw new SkillError(`no skill named "${name}"`, existing?.error ? [existing.error] : []);
        const audience = resolveAudience(actor, existing, requested);
        const next = { ...existing, audience };
        const vendored = isVendored(existing.origin);
        const problems = lintLibraryChange(existing, next, { knownVoices, limits: vendored ? { ...limits, ...VENDORED_LIMITS } : limits, ownerName, vendored, contact: mayNameContacts(actor, existing.origin) });
        if (problems.length) throw new SkillError("the audience was refused", problems);
        const before = k.snapshot(name, area);
        let sha;
        try {
          writeFileSync(join(k.skillDir(name, area), SKILL_FILE), renderLibrarySkillMd(next));
          sha = await k.commit([pathOf(name)], `skill(${root}/${name}): audience`, trailers("audience", actor, audience, meta));
        } catch (err) {
          await k.restore(name, before, area);
          throw err;
        }
        if (sha) await k.changed("update", name);
        return { action: sha ? "update" : "unchanged", name, audience, commit: sha };
      });
    }

    /**
     * The commits that touched this library (or one of its skills), newest first; with `machine`, only those that machine's agents wrote (its `Machine`
     * trailer); with `file` (`rules/<file>.md` or `machines/<id>/notes.md`, a proposal's targets), only those that touched that file, an approved
     * proposal's among them (its commit writes the file). Each entry's `target` is the file a rules, notes or proposal commit names in its `Target` trailer.
     */
    async function history({ name, limit = 20, machine, file } = {}) {
      const field = "\u001f";
      const rec = "\u001e";
      if (name) k.skillDir(name, area); // validates the name
      const fileRel = file === undefined ? undefined : targetRel(file);
      const args = ["--no-optional-locks", "log", `-n${machine ? 100 : Math.min(Math.max(limit, 1), 100)}`, `--format=%H${field}%cI${field}%s${field}%(trailers:only,unfold)${rec}`, "--no-renames", "--", fileRel ?? (name ? pathOf(name) : root)];
      let raw = "";
      try {
        raw = await k.git(args);
      } catch {
        return [];
      }
      const entries = raw
        .split(rec)
        .map((r) => r.trim())
        .filter(Boolean)
        .map((r) => {
          const [sha, at, subject, block = ""] = r.split(field);
          const t = Object.fromEntries(block.split("\n").map((l) => l.split(/:\s(.*)/s).slice(0, 2)).filter((p) => p[0] && p[1] !== undefined));
          return { commit: sha, at, subject, actor: t.Actor ?? null, machine: t.Machine ?? null, why: t.Why ?? null, op: t["Skill-Op"] ?? null, target: t.Target ?? null };
        });
      return machine ? entries.filter((entry) => entry.machine === machine).slice(0, Math.min(Math.max(limit, 1), 100)) : entries;
    }

    /** Undoes one commit of this library with a new commit. The person's alone. */
    function revert(sha, actor, meta = {}) {
      return k.locked(async () => {
        own(actor);
        if (actor.kind !== "person") throw new SkillError("scope not allowed", ["only its person undoes a change to a library"]);
        if (!/^[0-9a-f]{7,40}$/.test(String(sha))) throw new SkillError("that is not a commit id");
        let files;
        try {
          files = (await k.git(["show", "--name-only", "--no-renames", "--format=", sha])).split("\n").filter(Boolean);
        } catch {
          throw new SkillError("no such change");
        }
        if (files.length === 0 || files.some((f) => !f.startsWith(`${root}/`))) throw new SkillError("that is not a change to this library", ["only a change that touched this library alone can be undone here"]);
        try {
          await k.git(["revert", "--no-edit", sha]);
        } catch (err) {
          await k.git(["revert", "--abort"]).catch(() => {});
          throw new SkillError("the undo does not apply cleanly", [String(err.stderr || err.message).split("\n")[0]]);
        }
        const body = `Skill-Op: revert\nActor: ${k.actorLabel(actor)}\nArea: ${root}${meta.why ? `\nWhy: ${String(meta.why).replace(/\s+/g, " ").slice(0, 300)}` : ""}`;
        await k.git(["commit", "--amend", "-m", `skill(${root}): revert ${String(sha).slice(0, 8)}`, "-m", body]).catch(() => {});
        await k.changed("revert", null);
        return { action: "revert", commit: (await k.git(["rev-parse", "HEAD"])).trim() };
      });
    }

    // --- always-on text: the rules files, each machine's notes, and proposals to change them ------------------------

    const abs = (rel) => join(k.dir, rel);
    const readText = (rel) => (existsSync(abs(rel)) ? readFileSync(abs(rel), "utf8") : "");
    const RULE_KEY = Object.fromEntries(RULE_FILES.map((f) => [f, f.replace(/\.md$/, "")]));

    function machineIds() {
      const machines = join(k.dir, root, "machines");
      return existsSync(machines) ? readdirSync(machines).filter((m) => isMachineId(m) && existsSync(join(machines, m, "notes.md"))).sort() : [];
    }

    /** What every session of a machine loads: the three rules files plus that machine's notes. Checked against the largest. */
    function alwaysOnTokens(overrides = {}) {
      const textOf = (rel) => (rel in overrides ? overrides[rel] : readText(rel));
      const rules = RULE_FILES.reduce((sum, f) => sum + tokensOf(textOf(rulesRel(key, f))), 0);
      const notes = new Set([...machineIds().map((m) => machineNotesRel(key, m)), ...Object.keys(overrides).filter((rel) => rel.endsWith("/notes.md"))]);
      const largest = Math.max(0, ...[...notes].map((rel) => tokensOf(textOf(rel))));
      return rules + largest;
    }

    function checkAlwaysOn(rel, text, { imported = false, outside = false } = {}) {
      // Against the text as it stands, so what was there before a rule existed (an imported em dash) never refuses a write that leaves it be.
      // The owner's name is not looked for in the text of somebody outside the installation: a refusal would tell them they had guessed it.
      const problems = lintAlwaysOnChange(rel.slice(root.length + 1), readText(rel), text, { ownerName: outside ? undefined : ownerName, style: !imported });
      const tokens = alwaysOnTokens({ [rel]: text });
      if (tokens > limits.rulesTokens) problems.push(`the always-on text would be about ${tokens} tokens (limit ${limits.rulesTokens}), and every session pays for it: shorten it, or move a procedure into a skill`);
      if (problems.length) throw new SkillError("the text was refused", problems);
    }

    /** Writes files (relative path to text, or null to delete) and commits them together; puts them back if the commit fails. */
    async function writeFiles(files, subject, trailerSet, { imported = false } = {}) {
      const before = Object.fromEntries(Object.keys(files).map((rel) => [rel, existsSync(abs(rel)) ? readFileSync(abs(rel)) : null]));
      let sha;
      try {
        for (const [rel, text] of Object.entries(files)) {
          if (text === null) rmSync(abs(rel), { force: true });
          else {
            mkdirSync(dirname(abs(rel)), { recursive: true });
            writeFileSync(abs(rel), text);
          }
        }
        sha = await k.commit(Object.keys(files), subject, trailerSet, { imported });
      } catch (err) {
        for (const [rel, data] of Object.entries(before)) {
          if (data === null) rmSync(abs(rel), { force: true });
          else writeFileSync(abs(rel), data);
        }
        await k.git(["reset", "-q", "--", ...Object.keys(files)]).catch(() => {});
        throw err;
      }
      if (sha) await k.changed("rules", null);
      return sha;
    }

    function personOnly(actor, what) {
      own(actor);
      if (actor.kind !== "person") throw new SkillError("scope not allowed", [`only its person writes ${what}; a coding agent proposes a change instead (propose_rule_change), which its person approves`]);
    }

    /** No always-on text may be longer than the whole always-on budget allows, and this is checked before anything else
     * reads it: the lint's patterns are not linear in the length, and a request body may be a megabyte. */
    function bounded(text, label) {
      if (typeof text !== "string") throw new SkillError(`${label} must be text`);
      const max = limits.rulesTokens * 4;
      if (Buffer.byteLength(text, "utf8") > max) throw new SkillError(`${label} is too long`, [`${label} is ${Buffer.byteLength(text, "utf8")} bytes; all the always-on text together may be at most ${max} bytes (${limits.rulesTokens} tokens)`]);
      return text;
    }

    const normalized = (text) => `${String(text ?? "").replace(/\r\n/g, "\n").trimEnd()}\n`;

    const rules = {
      async get() {
        const files = Object.fromEntries(RULE_FILES.map((f) => [RULE_KEY[f], readText(rulesRel(key, f))]));
        return { files, tokens: alwaysOnTokens(), limit: limits.rulesTokens };
      },
      write(file, text, actor, meta = {}) {
        return k.locked(async () => {
          personOnly(actor, "the always-on rules");
          if (!RULE_FILES.includes(file)) throw new SkillError("no such rules file", [`the rules files are ${RULE_FILES.join(", ")}`]);
          const rel = rulesRel(key, file);
          const next = normalized(bounded(text, "text"));
          checkAlwaysOn(rel, next, { imported: meta.imported === true, outside: actor.outside === true });
          if (meta.dryRun) return { action: readText(rel) === next ? "unchanged" : "update", file, commit: null, dryRun: true };
          const sha = await writeFiles({ [rel]: next }, `rules(${rel}): update`, { "Skill-Op": "rules", Actor: k.actorLabel(actor), Area: root, Target: `rules/${file}`, Why: meta.why }, { imported: meta.imported === true });
          return { action: sha ? "update" : "unchanged", file, commit: sha };
        });
      },
    };

    const notes = {
      async get(machineId) {
        const rel = machineNotesRel(key, machineId);
        return { machine: machineId, text: readText(rel), tokens: alwaysOnTokens(), limit: limits.rulesTokens };
      },
      write(machineId, text, actor, meta = {}) {
        return k.locked(async () => {
          personOnly(actor, "a machine's notes");
          const rel = machineNotesRel(key, machineId);
          const next = normalized(bounded(text, "text"));
          checkAlwaysOn(rel, next, { imported: meta.imported === true });
          if (meta.dryRun) return { action: readText(rel) === next ? "unchanged" : "update", machine: machineId, commit: null, dryRun: true };
          const sha = await writeFiles({ [rel]: next }, `rules(${rel}): update`, { "Skill-Op": "notes", Actor: k.actorLabel(actor), Area: root, Machine: machineId, Target: `machines/${machineId}/notes.md`, Why: meta.why }, { imported: meta.imported === true });
          return { action: sha ? "update" : "unchanged", machine: machineId, commit: sha };
        });
      },
    };

    /** Every piece of the person's always-on text that has any: the three rules files and each machine's notes, as `{ target, text }` (the `target` a proposal names). */
    function alwaysOn() {
      const out = RULE_FILES.map((f) => ({ target: `rules/${f}`, text: readText(rulesRel(key, f)) }));
      for (const m of machineIds()) out.push({ target: `machines/${m}/notes.md`, text: readText(machineNotesRel(key, m)) });
      return out.filter((entry) => entry.text.trim() !== "");
    }

    /** `rules/<file>` or `machines/<id>/notes.md` to its path under the library, or a refusal. */
    function targetRel(target) {
      const t = String(target ?? "");
      const rule = /^rules\/([a-z]+\.md)$/.exec(t);
      if (rule && RULE_FILES.includes(rule[1])) return rulesRel(key, rule[1]);
      const machine = /^machines\/([^/]+)\/notes\.md$/.exec(t);
      if (machine && isMachineId(machine[1])) return machineNotesRel(key, machine[1]);
      throw new SkillError("no such target", [`a proposal's target is one of ${RULE_FILES.map((f) => `rules/${f}`).join(", ")} or machines/<machine id>/notes.md`]);
    }

    /** The text a proposal leaves, or a refusal saying why it no longer applies. */
    function applied(current, before, after) {
      if (before === "") {
        if (current.trim() !== "") throw new SkillError("the proposal no longer applies", ["it was made for an empty file, and the file has text now"]);
        return normalized(after);
      }
      const count = current.split(before).length - 1;
      if (count !== 1) throw new SkillError("the proposal no longer applies", [count === 0 ? "the text it replaces is no longer in the file" : "the text it replaces is in the file more than once"]);
      return normalized(current.replace(before, () => after));
    }

    const proposalRel = (id) => `${proposalsRel(key)}/${id}.json`;
    const readProposal = (id) => (PROPOSAL_ID.test(String(id)) && existsSync(abs(proposalRel(id))) ? JSON.parse(readFileSync(abs(proposalRel(id)), "utf8")) : null);

    const proposals = {
      async list({ state } = {}) {
        const dir = abs(proposalsRel(key));
        if (!existsSync(dir)) return [];
        return readdirSync(dir)
          .filter((f) => PROPOSAL_ID.test(f.replace(/\.json$/, "")))
          .map((f) => readProposal(f.replace(/\.json$/, "")))
          .filter((p) => p && (!state || p.state === state))
          .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      },
      /**
       * Any of the person's writers may propose; the text is linted now and applied only on the person's yes. `evidence`, when given, is what the proposal rests on
       * (the memory cleanup's: the memory and the rule it contradicts, each with its text and date), kept in the proposal for the person to read. `ref` makes the call
       * idempotent: a proposal with the same `ref` that already exists, in any state, is answered instead of a second one being made.
       */
      create({ target, before = "", after, why, evidence, ref }, actor, meta = {}) {
        return k.locked(async () => {
          own(actor, PROPOSERS);
          if (isLearner(actor)) throw new SkillError("scope not allowed", ["the learner writes skills only"]);
          if (ref !== undefined) {
            const same = (await proposals.list()).find((p) => p.ref === ref);
            if (same) return { id: same.id, state: same.state };
          }
          const note = /^machines\/([^/]+)\/notes\.md$/.exec(String(target ?? ""));
          if (isAgent(actor) && note && !(actor.kind === "agent" && note[1] === actor.machine)) {
            throw new SkillError("scope not allowed", ["a coding agent proposes changes only to its own notes (machines/<its machine id>/notes.md) and to the rules files, never to another machine's notes"]);
          }
          const rel = targetRel(target);
          bounded(after, "after");
          bounded(before, "before");
          if (!after.trim()) throw new SkillError("after is required", ["after is the text the change leaves in place of before"]);
          const next = applied(readText(rel), before, after);
          checkAlwaysOn(rel, next);
          const id = randomBytes(6).toString("hex");
          const proposal = { id, target, before, after, why: String(why ?? "").slice(0, 1200), by: k.actorLabel(actor), createdAt: new Date().toISOString(), state: "open", ...(evidence ? { evidence } : {}), ...(ref ? { ref } : {}) };
          await writeFiles({ [proposalRel(id)]: `${JSON.stringify(proposal, null, 2)}\n` }, `rules(${root}): propose ${id}`, { "Skill-Op": "propose", Actor: k.actorLabel(actor), Area: root, Machine: actor.kind === "agent" ? actor.machine : undefined, Target: target, Why: why ?? meta.why });
          return { id, state: "open" };
        });
      },
      /**
       * The learner's proposal to the person to change a tool it cannot change itself: a file of the voice's workspace, or of a skill the person, the team or the product owns.
       * It names the voice, the file, what a run had to patch by hand (`patch`, quoted from the conversation) and the change to make in the file. Nothing is applied by a yes:
       * the file is not in the library, so the person (or their voice, asked) makes the change and the decision only records that it was seen. `ref` makes the call idempotent,
       * as in `create`: a proposal with that `ref` is answered in any state.
       */
      createToolFix({ file, patch, change, why, ref }, actor) {
        return k.locked(async () => {
          own(actor);
          if (!isLearner(actor)) throw new SkillError("scope not allowed", ["only the learner proposes the fix of a tool"]);
          const path = String(file ?? "").trim();
          const problems = [];
          if (path.length > 200 || !TOOL_FILE.test(path) || path.split("/").includes("..")) problems.push("file must be the tool's path as the conversation names it (for example tools/<file>), without a leading slash or ..");
          const text = {};
          for (const [label, max] of Object.entries(TOOL_FIX_FIELDS)) {
            // A quoted patch keeps its lines; the change and the reason are one line each (the reason also goes into a commit trailer).
            const raw = String(({ patch, change, why })[label] ?? "");
            const value = label === "patch" ? raw.trim() : raw.replace(/\s+/g, " ").trim();
            text[label] = value;
            if (!value) problems.push(`${label} is required`);
            else if (value.length > max) problems.push(`${label} is ${value.length} characters; at most ${max}`);
            // The patch is quoted from a run, so it keeps whatever dashes the run's code had; the scans stay.
            else problems.push(...lintAlwaysOn(label, value, { ownerName, style: label !== "patch" }));
          }
          if (problems.length) throw new SkillError("the tool fix was refused", problems);
          const all = await proposals.list();
          if (ref !== undefined) {
            const same = all.find((p) => p.ref === ref);
            if (same) return { id: same.id, state: same.state, file: same.file, created: false };
          }
          if (all.filter((p) => p.kind === "tool" && p.state === "open").length >= MAX_OPEN_TOOL_FIXES) {
            throw new SkillError("too many tool fixes wait for the person", [`${MAX_OPEN_TOOL_FIXES} are open; do not propose another`]);
          }
          const id = randomBytes(6).toString("hex");
          const proposal = { id, kind: "tool", voice: actor.voice, file: path, patch: text.patch, change: text.change, why: text.why, by: k.actorLabel(actor), createdAt: new Date().toISOString(), state: "open", ...(ref ? { ref } : {}) };
          await writeFiles({ [proposalRel(id)]: `${JSON.stringify(proposal, null, 2)}\n` }, `rules(${root}): propose ${id}`, { "Skill-Op": "propose", Actor: k.actorLabel(actor), Area: root, Why: text.why });
          return { id, state: "open", file: path, created: true };
        });
      },
      /** The person's yes applies the change and records the decision in the same commit; their no records only the decision. A tool fix has nothing to apply: its yes records that the person took it up. */
      decide(id, decision, actor, meta = {}) {
        return k.locked(async () => {
          own(actor);
          if (actor.kind !== "person") throw new SkillError("scope not allowed", ["only its person decides a proposal"]);
          if (decision !== "approve" && decision !== "refuse") throw new SkillError("decision must be approve or refuse");
          const proposal = readProposal(id);
          if (!proposal) throw new SkillError("no such proposal");
          if (proposal.state !== "open") throw new SkillError("that proposal is already decided", [`it was ${proposal.state}`]);
          const decided = { ...proposal, state: decision === "approve" ? "approved" : "refused", decidedAt: new Date().toISOString(), decidedBy: k.actorLabel(actor) };
          const files = { [proposalRel(id)]: `${JSON.stringify(decided, null, 2)}\n` };
          if (decision === "approve" && proposal.kind !== "tool") {
            const rel = targetRel(proposal.target);
            const next = applied(readText(rel), proposal.before, proposal.after);
            checkAlwaysOn(rel, next);
            files[rel] = next;
          }
          const sha = await writeFiles(files, `rules(${root}): ${decision} ${id}`, { "Skill-Op": decision, Actor: k.actorLabel(actor), Area: root, Target: proposal.target, Why: meta.why });
          return { id, state: decided.state, commit: sha };
        });
      },
    };

    return { key, root, list, texts, get, view, bundle, write, edit, remove, setAudience, history, revert, limits, rules, notes, alwaysOn, proposals };
  }

  return { of: libraryOf, limits };
}
