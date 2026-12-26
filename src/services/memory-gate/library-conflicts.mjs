// Memories that contradict a person's rules or skills (decided 2026-12-19, docs/develop/decisions.md, "Memory and skills"). A memory can say the opposite of an always-on rule or of a skill, and the
// voice that loads both follows one alone. After the memory-against-memory step (`conflicts.mjs`) the cleanup compares each archive's memories with the text that reaches it:
//
//   - a person's archive with their always-on rules (`rules/*.md` and each machine's notes) and the skills of their library: a contradiction with a rule opens ONE proposal to change that
//     rule through the skills service, the same path as `propose_rule_change`, naming the memory and the rule with the date of each; a contradiction with a library skill is a question
//     on the Maintenance tab (update the skill, the memory is wrong, both hold);
//   - the group archive with the team's skills: a contradiction is a question on the group archive's tab, which only the administrators see and answer. A person's own archive is never
//     compared with the team's skills, since the question would show an administrator a memory the person did not share.
//
// Finding is cheap and bounded. Mechanical first: the rule and the skills are cut into passages (a line of a rule, a paragraph or a bullet of a skill) and each memory is scored against the
// passages that share its rare words (`planLibraryCandidates`, an inverted index: no model call, no pair of unrelated texts). Only the best candidates go to the memory model, at most
// `callsPerRun` calls of `candidatesPerCall` a run, newest overlap first; a pair judged, contradicting or not, is not judged again until the passage's text changes. The model sorts each
// candidate and, when it contradicts, rewrites the passage to say what the memory says; the code keeps a verdict only when the structured facts agree and the passage is an exact,
// single excerpt of its file, so the edit the answer makes is mechanical. A kept verdict then needs a proof (`proveCandidate`, LOR-1428): one more call about that pair alone that
// returns a span of the memory and a span of the passage, word for word, stating different values of one attribute. Without it the pair is judged and nothing is proposed or asked.
//
// The record is a conflict record of kind `rule` or `skill` (`library-answers.mjs` has its shape and its answers). Nothing is invalidated without an answer: a rejected proposal or a
// "the memory is wrong" is what invalidates the memory, with an undo.
import { createHash } from "node:crypto";
import { toolInput, wordsOf } from "./consolidate.mjs";
import { pairKey, proveContradiction, recordedAt } from "./conflicts.mjs";

export const LIBRARY_LIMITS = Object.freeze({
  callsPerRun: 10,
  candidatesPerCall: 6,
  /** A passage shorter than this (a title, a label) says nothing a memory could contradict. */
  minPassageChars: 24,
  maxPassageChars: 600,
  /** A candidate needs this many shared words, and their weights (`ln(1 + passages / passages holding the word)`) must add up to `minScore`. */
  minShared: 2,
  minScore: 6,
  /** A word in more than this share of the passages (and in at least `commonMin` of them) tells nothing: it is left out. */
  commonShare: 0.2,
  commonMin: 8,
  maxTextChars: 2000,
  modelTimeoutMs: 120_000,
});

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s/;
const FENCE = /^\s*(?:```|~~~)/;
const HEADING = /^\s*#{1,6}\s/;

/**
 * The passages of a text: each line of a list, and each run of plain lines between blank ones, never a heading or the inside of a code fence. A passage is an exact excerpt of the text
 * (its lines joined as they are), so replacing it is an exact edit.
 */
export function passagesOf(text, { minChars = LIBRARY_LIMITS.minPassageChars, maxChars = LIBRARY_LIMITS.maxPassageChars } = {}) {
  const out = [];
  let lines = [];
  let fenced = false;
  const flush = () => {
    const passage = lines.join("\n").trim();
    lines = [];
    if (passage.length >= minChars && passage.length <= maxChars) out.push(passage);
  };
  for (const raw of String(text ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (FENCE.test(raw)) {
      flush();
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (raw.trim() === "" || HEADING.test(raw)) {
      flush();
      continue;
    }
    if (BULLET.test(raw)) flush();
    lines.push(raw);
  }
  flush();
  return out;
}

const count = (text, part) => text.split(part).length - 1;
const dayOf = (iso) => (iso ? String(iso).slice(0, 10) : "");
/** The day a memory was recorded (`YYYY-MM-DD`), or an empty text. */
const recordedDay = (fact) => (recordedAt(fact) === null ? "" : new Date(recordedAt(fact)).toISOString().slice(0, 10));

/**
 * The sources of an archive as passages: `{ ref, kind, scope, target|name, text, passage, updatedAt }` each. `ref` names the source (`rule:<target>`, `skill:<name>`, `team:<name>`), `text` is the whole
 * file the passage must occur in exactly once (a passage that occurs twice cannot be replaced exactly, so it is not offered).
 */
export function sourcePassages({ rules = [], skills = [] }, limits = LIBRARY_LIMITS) {
  const out = [];
  const add = (source) => {
    for (const passage of passagesOf(source.text, limits)) if (count(source.text, passage) === 1) out.push({ ...source, passage });
  };
  for (const rule of rules) add({ ref: `rule:${rule.target}`, kind: "rule", scope: "rule", name: rule.target, target: rule.target, text: rule.text, updatedAt: rule.updatedAt ?? null });
  for (const skill of skills) {
    add({ ref: `${skill.scope === "team" ? "team" : "skill"}:${skill.name}`, kind: "skill", scope: skill.scope === "team" ? "team" : "library", name: skill.name, text: skill.body, updatedAt: skill.updatedAt ?? null });
  }
  return out;
}

/**
 * The (memory, passage) pairs worth showing the model, strongest overlap first, at most `limit`. Pure: the tests call it on rows, the run on what Hindsight listed.
 * A memory is paired with its single best passage, so one memory costs one candidate however many sources there are.
 *
 * @param {Array<{ id: string, text: string, fact_type: string }>} facts
 * @param {ReturnType<typeof sourcePassages>} passages
 * @param {object} [options]
 * @param {Set<string>} [options.skip] - `memoryId|ref|passage` keys that need no judgement (a record exists, or the pair was judged with this text).
 * @returns {{ candidates: Array<{ fact: object, source: object, score: number }>, total: number }}
 */
export async function planLibraryCandidates(facts, passages, { skip = () => false, limit = Infinity, limits = LIBRARY_LIMITS } = {}) {
  if (passages.length === 0) return { candidates: [], total: 0 };
  const words = passages.map((p) => wordsOf(p.passage));
  const postings = new Map();
  words.forEach((set, index) => {
    for (const w of set) {
      if (!postings.has(w)) postings.set(w, []);
      postings.get(w).push(index);
    }
  });
  const tooCommon = Math.max(limits.commonMin, Math.ceil(passages.length * limits.commonShare));
  const weight = new Map();
  for (const [w, list] of postings) if (list.length <= tooCommon) weight.set(w, Math.log(1 + passages.length / list.length));

  const found = [];
  const seen = new Set();
  let n = 0;
  for (const fact of facts) {
    if ((fact.fact_type !== "world" && fact.fact_type !== "experience") || seen.has(fact.id)) continue;
    seen.add(fact.id);
    // The loop is CPU the gate's event loop shares: a large archive gives it back now and then.
    if (++n % 2000 === 0) await new Promise((resolve) => setImmediate(resolve));
    const scores = new Map();
    for (const w of wordsOf(fact.text)) {
      const list = postings.get(w);
      const idf = weight.get(w);
      if (!list || idf === undefined) continue;
      for (const index of list) {
        const entry = scores.get(index) ?? { score: 0, shared: 0 };
        entry.score += idf;
        entry.shared += 1;
        scores.set(index, entry);
      }
    }
    let best = null;
    for (const [index, { score, shared }] of scores) {
      if (shared < limits.minShared || score < limits.minScore || skip(fact, passages[index])) continue;
      if (!best || score > best.score || (score === best.score && index < best.index)) best = { index, score };
    }
    if (best) found.push({ fact, source: passages[best.index], score: best.score });
  }
  found.sort((p, q) => q.score - p.score || (recordedAt(q.fact) ?? 0) - (recordedAt(p.fact) ?? 0) || p.fact.id.localeCompare(q.fact.id));
  return { candidates: found.slice(0, limit), total: found.length };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Classify

export const LIBRARY_TOOL = Object.freeze({
  name: "record_library_verdicts",
  description: "One verdict per candidate: whether the memory contradicts the passage, and the passage rewritten to say what the memory says when it does.",
  input_schema: {
    type: "object",
    properties: {
      verdicts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            candidate: { type: "string", description: "The label of the candidate, such as C1." },
            contradicts: { type: "boolean", description: "True only when a reader who follows the passage and one who follows the memory would act differently on the same point." },
            sameSubject: { type: "boolean", description: "True only when the memory and the passage are about the same thing and the same attribute of it, not merely the same topic." },
            bothCanHold: { type: "boolean", description: "True when both can be true at once as written (different periods, items, people or conditions)." },
            reason: { type: "string", description: "In one sentence, what cannot hold at once." },
            replacement: { type: "string", description: "Only when it contradicts and the memory is the newer (not when the candidate says the passage was changed after the memory): the passage rewritten to state what the memory says, in the same style, as short as the original, changing nothing else." },
          },
          required: ["candidate", "contradicts", "sameSubject", "bothCanHold"],
        },
      },
    },
    required: ["verdicts"],
  },
});

const LIBRARY_SYSTEM = [
  "You review candidates, each a memory kept by a personal assistant and one passage of an always-on rule or of a skill the assistant follows. Decide whether the memory contradicts the passage:",
  "a reader who follows the passage and a reader who follows the memory would act differently on the same point (a schedule, a value, a step, a name, a rule).",
  "The default is false. Answer false when both can be true at once (different dates, periods, items, people or conditions), when the memory only repeats, details or applies the passage, when one is an intention and the other a different point,",
  "or when they only share a topic. Also answer sameSubject (the same thing and the same attribute of it) and bothCanHold (both can be true as written), each true or false; answer false when unsure.",
  "Each candidate gives the day the memory was recorded and the day the passage was last changed. When the passage was changed AFTER the memory was recorded (the candidate says so), the passage is likelier to be right and the memory out of date: still answer whether they contradict, but write no replacement.",
  "When a memory contradicts a passage and the memory is the newer, write replacement: the passage rewritten to state what the memory says, keeping its form, its language and its length, changing only what the memory contradicts. Never add commentary to it.",
  `Answer only by calling ${LIBRARY_TOOL.name}, with one verdict for every candidate.`,
].join(" ");

const flat = (text, max) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const sourceLabel = (source) => (source.kind === "rule" ? `rule ${source.target}` : `${source.scope === "team" ? "team skill" : "skill"} ${source.name}`);

/**
 * Whether the passage was last changed after the memory was recorded: then the text is likelier to be right and the memory out of date, so nothing is proposed to weaken it. False when either
 * date is unknown (nothing says which is newer) and when they are the same.
 */
export function sourceIsNewer(fact, source) {
  const memory = recordedAt(fact);
  const changed = Date.parse(source.updatedAt ?? "");
  return memory !== null && !Number.isNaN(changed) && changed > memory;
}

/**
 * The two lines of the contradiction check (`proveContradiction`) for a memory and the passage it is paired with: `memory` is `{ id, day, text }`, `source` is `{ label, day, text }` (`label`
 * is the name of the rule or skill as a person reads it: "rule rules/profile.md", "skill name").
 */
export const libraryProofLines = (memory, source) => ({
  lineA: `A [${memory.id}] (memory${memory.day ? `, recorded ${memory.day}` : ""}) ${flat(memory.text, LIBRARY_LIMITS.maxTextChars)}`,
  lineB: `B (passage of ${source.label}${source.day ? `, last changed ${source.day}` : ""}) ${flat(source.text, LIBRARY_LIMITS.maxTextChars)}`,
  textA: memory.text,
  textB: source.text,
});

/** The proof of one candidate: the memory with the passage of its rule or skill. Throws when the model did not answer. */
export function proveCandidate(callModel, c, limits = LIBRARY_LIMITS) {
  const { lineA, lineB, textA, textB } = libraryProofLines({ id: c.fact.id, day: recordedDay(c.fact), text: c.fact.text }, { label: sourceLabel(c.source), day: dayOf(c.source.updatedAt), text: c.source.passage });
  return proveContradiction({ callModel, lineA, lineB, textA, textB, timeoutMs: limits.modelTimeoutMs });
}

/** The request for one batch: `[{ label, fact, source }]`. */
export function libraryRequest(batch) {
  const body = batch
    .map((c) => `${c.label}\nMEMORY [${c.fact.id}] (${c.fact.fact_type}${recordedDay(c.fact) ? `, recorded ${recordedDay(c.fact)}` : ""}) ${flat(c.fact.text, 800)}\nPASSAGE of ${sourceLabel(c.source)}${c.source.updatedAt ? ` (last changed ${dayOf(c.source.updatedAt)})` : ""}${sourceIsNewer(c.fact, c.source) ? " (this passage was changed AFTER the memory was recorded: write no replacement)" : ""}:\n${c.source.passage}`)
    .join("\n\n");
  return { system: LIBRARY_SYSTEM, messages: [{ role: "user", content: `Candidates:\n\n${body}` }], tools: [LIBRARY_TOOL], toolChoice: LIBRARY_TOOL.name, maxTokens: 4000 };
}

/**
 * The verdicts of an answer that the code keeps, by label: a contradiction the structured facts agree with (`sameSubject` true, `bothCanHold` false) and a replacement that is a different,
 * non-empty text. `null` when the answer is no list of verdicts (prose, a cut answer): then nothing of the batch is judged. `answered` is every label the model gave a verdict for.
 */
export function checkLibraryVerdicts(batch, input) {
  if (!Array.isArray(input?.verdicts)) return null;
  const by = new Map(batch.map((c) => [c.label, c]));
  const kept = new Map();
  const answered = new Set();
  /** What the model said for each label, as it said it: a dry run shows it beside what the code kept. */
  const raw = new Map();
  for (const v of input.verdicts) {
    const label = String(v?.candidate ?? "");
    const candidate = by.get(label);
    if (!candidate || answered.has(label)) continue;
    answered.add(label);
    raw.set(label, { contradicts: v.contradicts === true, sameSubject: v.sameSubject === true, bothCanHold: v.bothCanHold !== false, reason: flat(v.reason, 1000), replacement: typeof v.replacement === "string" ? v.replacement.trim() : "" });
    if (v.contradicts !== true || v.sameSubject !== true || v.bothCanHold !== false) continue;
    // A passage changed after the memory was recorded is asked about with no rewrite: the memory is likelier out of date. Otherwise the rewrite must be a different, non-empty text.
    const sourceNewer = sourceIsNewer(candidate.fact, candidate.source);
    const replacement = typeof v.replacement === "string" ? v.replacement.trim() : "";
    if (!sourceNewer && (!replacement || replacement === candidate.source.passage || replacement.length > LIBRARY_LIMITS.maxPassageChars * 2)) continue;
    kept.set(label, { reason: flat(v.reason, 1000), replacement: sourceNewer ? null : replacement, sourceNewer });
  }
  return { kept, answered, raw };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The run

const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 8);
/** The record of a pair: one per memory and source, whatever the number of runs or the text of the passage. */
const recordIdOf = (fact, source) => pairKey(fact.id, source.ref);
/** What was judged: the pair with this very passage, so a source that changed is looked at again. */
const judgedKeyOf = (fact, source) => pairKey(recordIdOf(fact, source), digest(source.passage));

const snapshot = (fact, limits) => ({ id: fact.id, text: String(fact.text ?? "").slice(0, limits.maxTextChars), type: fact.fact_type, date: recordedAt(fact) === null ? null : new Date(recordedAt(fact)).toISOString(), tags: [...(fact.tags ?? [])] });

const CLASS_OF = { rule: "rule_conflict", library: "skill_conflict", team: "team_skill_conflict" };

/** What the person reads on the proposal: both texts with their dates, in one line. */
const whyOf = (fact, source, reason) => {
  const memoryDay = recordedDay(fact);
  return `A memory${memoryDay ? ` recorded ${memoryDay}` : ""} says: "${flat(fact.text, 260)}". The rule${source.updatedAt ? ` last changed ${dayOf(source.updatedAt)}` : ""} says: "${flat(source.passage, 260)}". ${flat(reason, 300)}`.slice(0, 1200);
};

/**
 * The step over one bank's listed facts: read what reaches the archive, shortlist, judge, and open a proposal (a rule) or record a question (a skill) for each contradiction.
 * Returns the counts it adds to the run's report and the failures.
 *
 * @param {object} args
 * @param {(request: object) => Promise<{ content: object[], stopReason: string|null }>} args.callModel
 * @param {object[]} args.facts - the bank's valid world and experience facts, as listed.
 * @param {ReturnType<import("./conflicts.mjs").createConflictStore>} args.store
 * @param {string} args.bank
 * @param {boolean} args.group - the group archive: compared with the team's skills; a person's archive is compared with their rules and library skills.
 * @param {ReturnType<import("./library-client.mjs").createLibraryClient>} args.library
 * @param {boolean} [args.dryRun] - judge the same candidates the same way and write nothing: no proposal, no record, no judged key, no skill edit, not even the lint's dry run of one (which is a POST).
 *   `candidates` then lists every candidate with its memory, its passage, what the model said and what a real run would do (`proposal`, `question`, `waits` or `nothing`).
 */
export async function findLibraryConflicts({ callModel, facts, store, bank, group = false, library, dryRun = false, now = Date.now, limits = LIBRARY_LIMITS, log = () => {} }) {
  const counts = { libraryCandidates: 0, libraryPairsJudged: 0, libraryModelCalls: 0, libraryProposals: 0, libraryQuestions: 0, libraryPending: 0, libraryNoVerdict: 0, libraryProofCalls: 0, libraryUnproven: 0 };
  const failures = [];
  const candidates = [];
  if (!library || (!group && !library.hasLibrary(bank))) return { counts, failures, candidates, passages: 0 };

  let passages;
  try {
    passages = group ? sourcePassages({ skills: await library.teamSkills() }, limits) : sourcePassages(await library.texts(bank), limits);
  } catch (err) {
    failures.push(`library: ${err.message}`);
    return { counts, failures, candidates, passages: 0 };
  }
  if (passages.length === 0) return { counts, failures, candidates, passages: 0 };

  const judged = store.judged(bank);
  const { records } = store.read(bank);
  const skip = (fact, source) => Boolean(records[recordIdOf(fact, source)]) || judged.has(judgedKeyOf(fact, source));
  const cap = limits.callsPerRun * limits.candidatesPerCall;
  const planned = await planLibraryCandidates(facts, passages, { skip, limit: cap, limits });
  counts.libraryCandidates = planned.candidates.length;
  counts.libraryPending = Math.max(0, planned.total - planned.candidates.length);

  const stamp = () => new Date(now());
  for (let i = 0; i < planned.candidates.length; i += limits.candidatesPerCall) {
    const batch = planned.candidates.slice(i, i + limits.candidatesPerCall).map((c, n) => ({ label: `C${n + 1}`, fact: c.fact, source: c.source, score: c.score }));
    let answer;
    try {
      counts.libraryModelCalls += 1;
      answer = await callModel({ ...libraryRequest(batch), timeoutMs: limits.modelTimeoutMs });
    } catch (err) {
      failures.push(`model: ${err.message}`);
      continue;
    }
    const verdicts = checkLibraryVerdicts(batch, toolInput(answer, LIBRARY_TOOL.name)) ?? (dryRun ? { kept: new Map(), answered: new Set(), raw: new Map() } : null);
    if (!verdicts) continue;
    // The proof, for every contradiction the verdict kept: a single-pair check that returns two verbatim quotes, one from the memory and one from the passage, stating different values of one
    // attribute. Without it the pair is judged and nothing is proposed or asked. A call that failed leaves the pair unjudged: it is asked again next run.
    const proofs = new Map();
    const proofFailed = new Set();
    for (const c of batch) {
      if (!verdicts.kept.has(c.label)) continue;
      try {
        counts.libraryProofCalls += 1;
        proofs.set(c.label, await proveCandidate(callModel, c, limits));
      } catch (err) {
        failures.push(`model: ${err.message}`);
        proofFailed.add(c.label);
        verdicts.kept.delete(c.label);
        continue;
      }
      if (!proofs.get(c.label).ok) {
        counts.libraryUnproven += 1;
        verdicts.kept.delete(c.label);
      }
    }
    const settled = [];
    if (dryRun) {
      for (const c of batch) {
        const said = verdicts.raw.get(c.label) ?? null;
        const kept = verdicts.kept.get(c.label) ?? null;
        const waits = kept && !kept.sourceNewer && c.source.kind === "rule" && Object.values(store.read(bank).records).some((r) => r.kind === "rule" && r.state === "open" && r.rule.proposal && r.rule.target === c.source.target && r.rule.before === c.source.passage);
        candidates.push({
          memory: { id: c.fact.id, date: recordedAt(c.fact) === null ? null : new Date(recordedAt(c.fact)).toISOString(), tags: [...(c.fact.tags ?? [])], text: String(c.fact.text ?? "") },
          source: { ref: c.source.ref, kind: c.source.kind, scope: c.source.scope, name: c.source.name, date: c.source.updatedAt ?? null, passage: c.source.passage },
          score: Math.round(c.score * 100) / 100,
          verdict: said,
          outcome: !said ? "nothing" : !kept ? "nothing" : waits ? "waits" : c.source.kind === "rule" && !kept.sourceNewer ? "proposal" : "question",
          sourceNewer: sourceIsNewer(c.fact, c.source),
          replacement: kept?.replacement ?? null,
          proof: proofs.get(c.label) ?? null,
          proofFailed: proofFailed.has(c.label),
        });
        if (!said) counts.libraryNoVerdict += 1;
        else counts.libraryPairsJudged += 1;
        if (kept && !waits) counts[c.source.kind === "rule" && !kept.sourceNewer ? "libraryProposals" : "libraryQuestions"] += 1;
      }
      continue;
    }
    for (const c of batch) {
      // A candidate the model gave no verdict for is not judged: it is asked again next run, and counted so a model that skips half a batch shows.
      if (!verdicts.answered.has(c.label) || proofFailed.has(c.label)) {
        counts.libraryNoVerdict += 1;
        continue;
      }
      const verdict = verdicts.kept.get(c.label);
      const id = recordIdOf(c.fact, c.source);
      if (!verdict) {
        settled.push(judgedKeyOf(c.fact, c.source));
        continue;
      }
      const at = stamp().toISOString();
      const record = {
        id,
        kind: c.source.kind,
        a: snapshot(c.fact, limits),
        b: { id: c.source.name, text: c.source.passage.slice(0, limits.maxTextChars), type: c.source.kind, date: c.source.updatedAt ?? null, tags: [] },
        class: CLASS_OF[c.source.scope],
        reason: verdict.reason,
        priority: 0,
        state: "open",
        source: c.source.kind,
        eligible: false,
        proof: { ...proofs.get(c.label), at },
        createdAt: at,
        updatedAt: at,
      };
      if (verdict.sourceNewer) {
        // The rule or skill was changed after the memory was recorded: a question with no rewrite, whose first answer is that the memory is out of date.
        record.sourceNewer = true;
        if (c.source.kind === "rule") record.rule = { target: c.source.target, proposal: null, before: c.source.passage, after: null };
        else record.skill = { scope: c.source.scope, name: c.source.name, oldText: c.source.passage, newText: null };
        counts.libraryQuestions += 1;
      } else if (c.source.kind === "rule") {
        // One proposal per passage: while one is open, a second memory that contradicts the same rule waits (its pair is not judged yet, so it is looked at again once the first is decided).
        if (Object.values(store.read(bank).records).some((r) => r.kind === "rule" && r.state === "open" && r.rule.proposal && r.rule.target === c.source.target && r.rule.before === c.source.passage)) continue;
        try {
          const made = await library.propose(bank, {
            target: c.source.target,
            before: c.source.passage,
            after: verdict.replacement,
            why: whyOf(c.fact, c.source, verdict.reason),
            evidence: { memory: { id: c.fact.id, text: flat(c.fact.text, 800), date: record.a.date, tags: record.a.tags }, rule: { target: c.source.target, text: c.source.passage, date: c.source.updatedAt ?? null } },
            ref: id,
          });
          record.rule = { target: c.source.target, proposal: made.id, before: c.source.passage, after: verdict.replacement };
          counts.libraryProposals += 1;
        } catch (err) {
          // The lint refused the rewritten rule, or the file changed since it was read: judged all the same, so the pair is not asked about again until the passage changes. A service that did not answer is tried again next run.
          failures.push(`proposal for ${c.source.target}: ${err.message}`);
          if (err.status < 500) settled.push(judgedKeyOf(c.fact, c.source));
          continue;
        }
      } else {
        record.skill = { scope: c.source.scope, name: c.source.name, oldText: c.source.passage, newText: verdict.replacement };
        try {
          // The edit the answer would make, checked now by the skills service's own lint, so a question never offers a change it would refuse.
          const edit = { oldText: record.skill.oldText, newText: record.skill.newText, why: "check", dryRun: true };
          if (c.source.scope === "team") await library.editTeamSkill(c.source.name, { ...edit, by: "memory cleanup" });
          else await library.editSkill(bank, c.source.name, edit);
        } catch (err) {
          failures.push(`edit of ${c.source.name}: ${err.message}`);
          if (err.status < 500) settled.push(judgedKeyOf(c.fact, c.source));
          continue;
        }
        counts.libraryQuestions += 1;
      }
      store.update(bank, (data) => {
        data.records[id] ??= record;
      }, stamp());
      settled.push(judgedKeyOf(c.fact, c.source));
      log({ level: "info", msg: "memory cleanup found a memory that contradicts a library text", conflict: id, kind: c.source.kind });
    }
    counts.libraryPairsJudged += settled.length;
    store.markJudged(bank, settled);
  }
  return { counts, failures, candidates, passages: passages.length };
}

